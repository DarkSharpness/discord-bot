# 调研需求：Codex 的「从某个位置 fork」与「原地回退」

## 背景

discord-agent-relay（本仓库）把 Codex CLI 跑在 tmux 里，用 Discord 子区和它对话。relay 已经支持：

- `/fork`：`codex fork <session_id>`，从**最新位置**分叉出新会话，开一个新子区。
- `/ask`：`codex exec --json -s read-only fork <session_id> -`，在副本上回答一个问题。

现在要给每一轮对话加回退点，在 Discord 的消息右键菜单里提供两个入口：

- **🔀 Fork from here**：从某一轮结束的位置分叉出新会话，开新子区。原会话不能有任何改动。
- **⏪ Rewind to here**：只在这个会话**从没被 fork 过**时可用。在原会话里回退到那一轮，只回退对话，不回退文件。

Claude 那边用 `--resume <id> --fork-session --resume-session-at <message uuid>` 和原生 `/rewind` 实现。需要知道 Codex 能做到哪些。

## 要回答的问题

1. **从指定位置 fork**
   - CLI（交互式 `codex fork` 或 `codex exec fork`）能否指定从第 N 轮 / 某条消息之后分叉？是否有参数、配置项（`-c`）或隐藏选项？
   - rollout 的 `session_meta` 里有 `forked_from_id`、`forked_from_ordinal_exclusive`、`history_base`、`history_mode`。`forked_from_ordinal_exclusive` 的含义是什么（按什么计数：轮、item、行）？有没有办法通过 CLI 或 app-server 指定它？
   - 如果 CLI 做不到，`codex app-server`（JSON-RPC）里是否有对应的方法（例如 thread fork 带位置）？给出最小调用示例。
   - relay 需要把「某一轮」对应到一个稳定的标识：应该用 rollout 里的什么字段（turn_id、item id、行号）？

2. **原地回退**
   - TUI 里双击 Esc 回到之前的消息重新编辑：它在 rollout 里记录成什么？会话 ID 变不变？旧的轮次还在不在文件里？
   - 能否从外部（tmux 发按键）可靠地选中**指定的**某一轮，而不是数方向键？
   - 是否有非交互方式（CLI、app-server、`codex queue` 之类）做回退？

3. **对其他会话的影响（最重要）**
   - Codex 的 fork 是引用父会话（`forked_from_id` / `history_base`），不复制历史。父会话**原地回退**或**压缩（compaction）**之后，已经 fork 出去的子会话还能不能正常 resume？请实际验证，而不是只看代码。
   - 回退或从中间 fork 时，父会话的 rollout 文件是否被修改？验证方法：操作前后比较父文件的 sha256。

4. **压缩之后**
   - 会话经历过 compaction（rollout 里有 `compacted` / `response_item.compaction`）后，还能不能从压缩**之前**的位置 fork 或回退？
   - 如果不能，如何判断一个位置是否在最近一次压缩之前（relay 需要在菜单里提前禁用这些点）？

## 交付

一份简短的结论（Markdown），每个问题给出：

- 结论：能 / 不能 / 部分能。
- 具体做法：命令、参数、按键序列或 JSON-RPC 调用，可以直接照抄。
- 验证过程：怎么测的、用的 codex-cli 版本（当前本机为 0.178）。
- 风险：依赖未公开的行为、版本变化可能失效的地方。

## 约束

- 在临时目录里用新建的测试会话做实验，不要动 `~/.codex/sessions` 里已有的会话。测试结束后删除测试产生的 rollout。
- 不要修改 `~/.codex/config.toml`。需要的配置一律用 `-c` 临时覆盖。
- 不需要改本仓库的代码，只要结论。
