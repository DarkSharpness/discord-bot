# Discord relay 接入 Codex 定点分叉与原地回退

调研需求见 `/root/discord-bot/docs/research/codex-fork-rewind.md`。本机验证版本为 `codex-cli 0.178.0`，测试对象为本地持久化的 `paginated` 会话。

**两个菜单都可以用 Codex app-server 实现。** 关键区别是定点分叉可由独立进程执行，原地回退需要由持有该会话写权限的 app-server 执行。真实模型压缩后的行为仍需在线验收。

| Discord 操作 | 接口 | 从 A → B → C 保留到 B |
| --- | --- | --- |
| 🔀 Fork from here | `thread/fork` | `lastTurnId = B.id`，生成新会话，包含 B |
| ⏪ Rewind to here | `thread/revert` | `beforeTurnId = C.id`，原 ID 保留 A、B，文件修改不变 |

## 最小调用

运行 `codex app-server`，通过 stdio 每行发送一个 JSON 对象。替换示例 ID，按请求 ID 等待响应并处理异步通知。每条连接初始化一次。

```jsonl
{"id":1,"method":"initialize","params":{"clientInfo":{"name":"discord-relay","version":"1.0"}}}
{"method":"initialized"}
{"id":2,"method":"thread/turns/list","params":{"threadId":"SESSION_ID","sortDirection":"asc"}}
```

将 Discord 消息 ID 映射到 `(thread_id, turn_id)`。优先取 `turn/completed` 的 `params.turn.id`，也可读取 rollout 的 `turn_context.payload.turn_id`。操作前按 `nextCursor` 翻页核对当前历史，避免回退后旧消息指向已移除的轮次。不要用 item ID、行号或第 N 轮作为持久标识。

### 分叉

```jsonl
{"id":3,"method":"thread/fork","params":{"threadId":"SESSION_ID","lastTurnId":"TURN_B_ID"}}
```

目标轮不能仍在执行。取 `result.thread.id`，让创建分支的临时 app-server 正常退出并释放写权限，然后在新子区的 tmux 中运行 `codex resume NEW_SESSION_ID`。原 TUI 可以继续运行。实验接口也支持 `thread/fork.beforeTurnId`，与 `lastTurnId` 互斥，按轮末分叉不需要它。

### 回退

**以下是独立于分叉示例的另一条操作路径。** 按需求，已被 fork 过的源会话应禁用回退。建议 relay 持久化 `ever_forked`，覆盖菜单、已有 `/fork` 和实际创建分支的 `/ask`。自身的 `forked_from_id` 只能说明其来源。对 relay 外部的分叉或历史记录缺失，不能仅凭该字段认定从未分叉。

确认会话空闲，串行处理该会话的分叉、回退和新消息。若当前服务已加载会话，跳过第一行。否则先确保原 TUI 已释放写权限，再加载并重新核对轮次。

```jsonl
{"id":4,"method":"thread/resume","params":{"threadId":"SESSION_ID"}}
{"id":5,"method":"thread/revert","params":{"threadId":"SESSION_ID","beforeTurnId":"TURN_C_ID"}}
```

传入**目标轮的下一轮**，该轮及其后全部移除。若目标已是末轮，无需调用。若目标已不在当前历史，拒绝操作并刷新菜单。只支持持久化 paginated 历史，legacy 和 ephemeral 不支持。回退后刷新活动 rollout 路径与消息映射。若使用临时服务，退出后再在原 tmux 中运行 `codex resume SESSION_ID`。

## 实测结果

- **并发写入限制。** 两个独立 app-server 中，第一个持有会话时，第二个能列轮次和定点 fork。第二个 resume 报 `already has an active writer`，直接 revert 报 `thread not found`。可让 relay 和 TUI 共用持有会话的服务，或在回退时正常退出原 TUI，确认写权限已释放后再接管。
- **CLI 与 TUI。** 检查了 `codex fork`、`codex exec fork`、`codex queue` 帮助和普通、实验协议 schema。未发现可用的 CLI 定点参数、隐藏开关或 queue 回退命令。测试的 `--last-turn-id`、`--before-turn-id` 及 `-c last_turn_id=...`、`-c forked_from_ordinal_exclusive=...` 均被拒绝。真实 TUI 伪终端测试中，空输入框按 Esc 两次，按 ←/→ 或 h/l 选择提示词，Enter 回退并将所选提示词放回输入框。选 B 后重新 resume 仅剩 A。未发现按 UUID 定位的 tmux 按键接口。
- **存储边界。** 测试父文件中 session_meta 为 ordinal 0，A 为 1–10，B 为 11–16，C 为 17–22。保留 B 的子会话中，`forked_from_ordinal_exclusive` 和 `history_base.end_ordinal_exclusive` 均为 17，表示引用 ordinal 小于 17 的 rollout 记录。子文件仅有两条记录。未发现可直接传入 ordinal 的公开接口。活动文件首条 ordinal 可以非零。
- **父文件 SHA-256。** 在同一父会话上依次执行保留 B 的 fork、排除 C 的 fork、末尾 fork，再回退到仅剩 A。操作前及每一步后，原文件均为 23 行，SHA-256 前 16 位均为 `c42e8d48ad2c8cbe`。回退保留会话 ID，切换到带新后缀的活动 rollout，使用 `history_base` 引用保留的前缀。原文件仍含旧轮次。不要手工截断或清理被引用的文件。
- **子会话恢复。** 为测试隔离性，实验中特意对已有子会话的父会话执行回退。完全退出并重启 app-server 后，逐个 `thread/resume` 和 `thread/read`，父会话读到 A，三个子会话分别读到 AB、AB、ABC。Codex 允许这次回退，产品侧的「从未被 fork」限制需由 relay 执行。

## 压缩与验证边界

沙箱禁止网络连接。使用独立临时 `CODEX_HOME` 创建真实会话，通过 `turn/interrupt` 结束测试轮次。恢复验证覆盖轮次读取，未验证后续模型回复。测试目录和 rollout 已删除，未修改用户配置或已有会话。

分别在测试数据中追加 `type=compacted` 记录、用 `thread/inject_items` 注入 `type=response_item` 且 `payload.type=compaction` 的模拟记录。两组实验均能恢复压缩前创建的子会话、从压缩前的 B 分叉、回退到 A，并重启读取历史。**这只验证了模拟记录下的存储行为。**

上线前建议用正常完成的 A、B、C 创建子会话，执行真实 `/compact` 并等待成功，再测试子会话 resume、跨压缩分叉、回退及实际续聊。若验收前保守禁用旧点，在包含继承前缀的当前逻辑历史中找到最近的上述压缩记录，将结束位置早于它的轮次标为压缩前。仅扫描当前物理文件可能漏掉祖先记录。

## 参考与版本复核

- [OpenAI Codex App Server 官方文档](https://developers.openai.com/codex/app-server)，查阅 `thread/fork` 和 `thread/revert`。
- 升级后可运行 `codex app-server generate-json-schema --out /tmp/codex-schema`，检查 `v2/ThreadForkParams.json` 和 `v2/ThreadRevertParams.json`。另加 `--experimental` 可对照实验字段。文件布局、引用方式和 TUI 按键均可能随版本改变。
