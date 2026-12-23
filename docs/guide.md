# 使用说明

这个 bot 把本机上的 Claude、Codex 和 Antigravity (`agy`) 接到 Discord：每个 agent 住在一个 Discord 子区里（带各自类型头像），你在子区里 @bot（或开启 `/listen`）和它对话，它在本机的 tmux 里干活。在 Discord 里输入 `/help` 可以随时看简版说明。

## 1. 开一个 agent

在频道里执行：

```
/new dir:/root/agent/项目名
```

- 会新开一个子区，子区名就是 agent 名（默认 `claude`、`claude-2`…，也可以用 `name:` 指定，同一个服务器里不能重名）。
- 目录不存在会自动创建，但只限 `/root/agent` 下。
- 可选参数：`model`（自动补全会列出可用模型）、`mode`（默认 auto）、`prompt`（第一条消息）。
- 🚀 消息里有本机 tmux 会话名，想在本机看现场就 `tmux attach -t <会话名>`。

## 2. 和它说话

- 在它的子区里 **@bot + 内容**。回复 relay 发出的消息也算 @。不 @ 的消息它看不到，方便人和人在子区里讨论。
- 在没有 agent 的地方 @bot，会提示你怎么新建。
- 附件（图片、文件）会存到本地，路径交给它读。
- 它回复里的 Markdown、表格、代码块会转成 Discord 能显示的样子；它用 `![](绝对路径)` 引用的图片和文件会自动上传；太长的回复会自动分段，超长的会作为附件。

### 消息状态

| 表情 | 意思 |
| --- | --- |
| ⏳ | 启动期间排队，或等待 CLI 确认读取 |
| 👀 | 已经读到：在当前这一轮的中途读进去，或作为下一轮开始 |
| ✅ | 读到它的那一轮已经回复完 |
| 📤 | 已发送终端斜杠命令，可能没有对应回合 |
| ❌ | 输入被拒绝 |
| ❓ | 投递或完成情况不确定，包括 15 分钟后仍无法确认读取 |

Relay 重启时，`/status` 会先显示 `syncing`，核对日志和终端后恢复当前回合。无法确定状态时显示 `unknown`，暂停原地回退。重启 CLI 会清理旧回合和旧菜单。`/kill` 后仍可能收到已经写入日志但尚未转发的完整回复。

单条日志超过 32 MiB 时会提示并跳过该条。

启动时先处理初始任务，遇到菜单会暂停，终端就绪后按顺序继续。投递结果不明时查 `/status` 和 `/screen`，确认对方是否收到再决定是否重发。粘贴结果不明时会暂停自动输入，检查终端并重启该 CLI 后才能继续。无法可靠定位回合时，该条回复可能没有分叉或回退入口。

它忙的时候你发的消息不会打断它，和在 Claude Code 里边看边打字一样：它会在下一个步骤间隙读到。

### 工具调用
两段回复之间连续的工具调用合并成一行，和 Claude app 一样：进行中显示最新一步（Claude / agy 写了说明就显示说明）和步数，结束后显示汇总，例如 `🔧 3 commands, read 2 files, 1 edit — Check the output`。点 **Show N steps** 会在单条仅你可见的消息里打开两级可翻页视图（第一级为带路径缩短的一行摘要目录，点 **🔍 View details** 切换到第二级完整命令与参数，顶部附 **↩ Back to message** 跳回原消息）。配置里的 `showTools` 也可以改成 `full`（每次调用一行）或 `off`（不显示）。

### 撤回

可撤回的排队消息旁边会同时出现 ⏳ 和 ↩️。**点一下 ↩️**（或者删掉消息）就是撤回，和终端里按 ↑ 一样；它被读到后 ↩️ 会消失。如果它已经读到了，就当作已发送，子区里会说明。点 ↩️ 撤回的消息会保留，并标上 🗑️。

别的 agent 发来的 📨 消息会立即送进去（对方在忙就在下一步读到，不会打断它），和 Claude 原生的 SendMessage 一样。只有被限流暂停、或者 agent 停着的时候，它才留在收件箱里；这时任何能用 bot 的人都可以点 ↩️ 撤回：这个 agent 永远收不到它，消息标上 🗑️。

### 发给 Claude 本身的指令

Discord 的指令是直接输 `/` 选；发给 Claude 的斜杠指令写在 @bot 之后，例如 `@bot /compact`。

- `@bot /clear` 清空它的上下文。子区里会画一条 🧹 分隔线：线以上的内容它已经不记得了。旧对话仍保存在本机。
- `/resume` 会被拦截：它会把子区换成另一段不相关的对话。为了不让一个服务器看到或接管本机的其他会话，Discord 里没有接旧会话的入口；想分支请用 `/fork` 或右键 Fork from here。

### 权限确认

它需要你确认某个操作时，子区里会贴出终端画面和选项按钮，并 @ 最近说话的人。点按钮就是在终端里选那一项。

## 3. 临时提问和 fork

- `/ask 问题`：由一个 **fork**（当前对话的副本）回答。它**不会被打断**，这次问答也**不会进入它的上下文**，所以它正在干活时也可以问。Claude 限制工具，Codex 使用只读沙箱。agy 需要成功进入 plan 模式，relay 会取消额外授权请求，但无法保证文件系统只读。加 `private:true` 只有你看得到。
  - fork 看得到到目前为止写下的对话，但看不到它此刻正在做的那一步。
- 答案下面的 **🔀 Continue in a thread**：以这次问答为起点开一个新子区，继续追问。
- `/fork [name] [prompt] [channel]`：带着当前对话的全部上下文分出一个新 agent，自动继承源会话的 `model`、`mode` 和 `/listen` 状态。可选指定 `channel` 将新子区开在本服其他文字频道（仅 owner 可跨服 fork 到其他服务器的频道）；新旧子区互相带跳转链接。

Claude、Codex 和 agy agent 均支持 `/ask` 和 `/fork`。

### 从某一轮分叉或回退（Claude 和 Codex）

右键（手机上长按）agent 某一轮结束时的回复，选「应用」：

- **🔀 Fork from here**：从那一轮结束的地方分出一个新 agent（新子区）。原子区和原会话都不变。
- **⏪ Rewind to here**（仅 Codex）：会话管理者或 owner 可以在原子区里回退到那一轮，之后的对话它不再记得。只回退对话，**磁盘上的文件不变**。之后 relay 发的消息会折叠成一行（原文保存在本机），并画一条带跳转链接的分隔线。
  - 只有这个 agent **从没被 fork 过**时才能原地回退（`/fork`、`/ask` 后点了 Continue、Fork from here 都算；fork 出去的子区关掉了也算）。否则请用 Fork from here，保证一个子区的操作不会影响其他子区。
  - Codex agent 回退时会自动停下再接着原会话启动（几秒钟），会话不变。
  - agent 正在干活时不能回退，先等它做完或 `/interrupt`。`/clear` 之前的点、以及压缩（compact）之前回不去的点，只能用 Fork from here。
- Claude 暂停 Discord 原地回退，包括通过 @bot 发送 `/rewind`。建议使用 Fork from here，即使选中最新回复也会按消息 ID 分叉。若在终端手动 `/rewind`，请先发一条新提示让回退落盘，再退出或使用 `/fork`。Discord 历史和回退点不会自动同步。
- 只有这个功能上线之后的回复才是可选的点。

### Codex agent

- 新建：`/new dir:… agent:codex`。先选 `agent:codex`，`model` 的自动补全就会列出 Codex 的“模型 · 推理强度”组合（例如 `gpt-6.3-astra · high`，和 Codex 自己的 /model 一样），输入几个字可以筛选；只写模型名就用配置里的默认强度。默认带 `--dangerously-bypass-approvals-and-sandbox`（`mode:bypass`），也可以显式指定其他审批模式。
- 它忙的时候你发的消息，会在当前这次工具调用结束后并入这一轮（Codex 的 steer），显示 ⏳ → 👀 → ✅。Codex 没法收回已经发出的消息，所以没有 ↩️，删掉消息也不会撤回。
- `/context` 只有总量（Codex 不提供分类明细），另外附上 Codex 账号 5 小时和 7 天的用量额度。

### Antigravity（agy）agent

- 新建：`/new dir:… agent:agy`。`model` 的自动补全列出 agy 的模型（例如 `gemini-4-neon-high`）。默认带 `--dangerously-skip-permissions` 运行（`mode:bypass`），因为 relay 不转发 agy 的权限确认；也可以选 agy 自己的 `auto`、`accept-edits`、`plan`。
- 它忙的时候你发的消息会排队，等这一轮做完再处理（agy 的另一种模式会直接打断它，所以不用）。不能撤回。
- 第一次开 agy agent 时，relay 会在 agy 的全局配置里登记一个名为 `discord-relay` 的 hook（含 `PreInvocation` 系统消息注入与 `PreToolUse` 原生 `send_message` 护栏）和 MCP 服务器；你自己开的 agy 不受影响（hook 立刻退出，MCP 不提供工具）。
- `/context` 和 Claude 一样有进度条：已用量来自 agy 自己的 `/usage`（失败时退回 transcript 最新步数），分母是该模型的自动压缩阈值（如 Gemini 4 为 512k），各分类占比按字数估算。
- 支持 `/ask`（`plan` 模式 fork）和 `/fork`（通过 `agy acp` `session/fork`，原会话运行中也可安全 fork）；暂不支持右键的 Fork from here / Rewind to here。

## 4. 多 agent 协作

每个子区一个 agent，子区就是它完整的上下文。同一个服务器里的 agent 可以互相联系，**不同服务器之间完全隔离**。

- **发消息**：让它"用 send_message 告诉 reviewer …"。它用 `list_agents` 看有谁。
  - 📤 是它发出去的，📨 是别人发来的，两边子区都看得到，带原消息链接。
  - 发来的消息会等对方这一轮做完才送进去（⏳ → 👀 → ✅），不会打断对方。
  - 限流：每个子区 30 分钟内最多送进 6 条 agent 消息（滑动窗口，可配置）。超出的在收件箱里排队，子区会提示几点恢复，到时自动继续；你在子区里说一句话会立刻放行。
- **开平级 agent**：对它说"开一个叫 reviewer 的 agent，目录 …，让它 …"。新 agent 有自己的子区，你可以直接进去和它聊；它做完会用 send_message 回报。
  - 只有人在这一轮里明确要求时它才能这么做；由别的 agent 的消息触发的那一轮会被拒绝。
  - relay 不会自动归档它，只有人 `/close` 才会。每个服务器同时最多 12 个运行中的 agent。
- **停止**：它可以停掉自己开的 agent，或在活干完后停掉自己。子区保留，`/restart` 可以恢复。
- **subagent**：Claude、Codex 和 agy 派出的 subagent 启动与结束都会在子区留一行提示（结束行带 **Show N steps** 按钮）；随时执行 `/subagents` 可私密查看所有运行中与近期完成的 subagent 状态、耗时和步数并实时刷新。

## 5. 看文件

`/file path`：在 Discord 里看本机文件或目录。

- 目录显示列表；图片直接显示（SVG 会转成图片，同时附上原文件）；Markdown 渲染后显示；代码和文本显示预览并附上原文件。
- 相对路径从当前子区 agent 的目录算起，输入时有自动补全。
- 加 `private:true` 只有你看得到。
- 只能看工作区里的文件；relay 的数据目录（里面有 bot token）永远看不了。

## 6. 管理

| 指令 | 作用 |
| --- | --- |
| `/status` | 这个服务器里所有 agent 的状态 |
| `/subagents` | 私密查看运行中、等待后台工作及近期完成的子任务。agy 后台唤醒时静默恢复，只有首次启动才提示 started。支持刷新和查看步骤 |
| `/prefs [listen]` | 查看或设置个人默认偏好（如你新建 agent 时默认开启 `/listen`；fork 始终继承源会话设置） |
| `/context` | 它的上下文用了多少：一条进度条（🟦 系统 🟩 对话 🟧 自动压缩预留 ⬜ 空闲）加分类明细。和 Claude 的 `/context` 相同，在副本上算，不打断它。末尾附上**账号**的用量额度（5 小时、7 天、按模型的周额度，所有 agent 共用） |
| `/screen` | 看它的终端画面（只有你看得到）。终端弹出菜单时有选项按钮，所有人都能点；方向键、回车、Esc 按钮仅 owner |
| `/keys` | 往终端里发按键，例如 `Down Enter`。仅 owner |
| `/interrupt` | 打断它当前这一轮 |
| `/kill` | 停掉进程，对话保留。只有会话管理者或 owner 能用 |
| `/restart` | 仅会话管理者或 owner 可以接着原来的对话重新启动 |
| `/listen on:True/False` | 监听模式：这个子区里有权限的人发的每条消息都交给 agent，不用 @。以 `//` 开头的话不会发给它（人之间聊天用）；不带 @ 的 `/xxx` 也不会，给 agent 发指令请用 `@bot /xxx`，或者先关掉监听。只有会话管理者或 owner 能开关，`/status` 会显示 👂 |
| `/rename name` | 仅会话管理者或 owner 可改名，子区标题跟着改（Discord 限制每 10 分钟 2 次） |
| `/close` | 停掉它并归档子区。只有会话管理者或 owner 能用 |
| `/help` | 简版说明 |

## 7. owner 设置

先检查用户或服务器是否在允许列表中，再判断全局 owner 和会话管理权。未获准的用户不能操作 relay。

- **会话管理者**默认为启动人。新 fork（包括历史分叉和继续旁问）继承源会话管理者。已有记录保留原归属，缺少管理者时仅全局 owner 可管理。
- 管理操作包括改名、回退、重启、停止、关闭、监听、头像和转发 `/clear` 等原生命令。普通用户仍可对话、打断当前轮和回答菜单。
- 非 owner 只能在工作区内 fork，目标频道须可见且允许在子区发言。私有会话只能在原频道内分叉。私有子区的 fork 和 spawn 保持私有，自动加入的用户只有发起人。
- **owner**（配置里的 `owners`）：全部权限，包括 `/peers`、在任意目录开 agent、`/keys` 和终端按键按钮，以及停掉、关闭任何 agent。
- **其他允许的人**（`allowedUsers`，以及 `allowedGuilds` 里服务器的所有成员）：日常使用。开 agent 只能在工作区（workspaceRoots）下面，`dir` 补全也只列那里；只能管理归自己负责的会话。已有 agent 不论在哪个目录，都可以和它对话。
- 工作区以外的本地路径只有 owner 看得到：`/file` 和它的补全只覆盖工作区（以及工作区里的 agent 目录），`/status` 和子区里的启动提示把工作区外的目录显示成 *(outside the workspace)*，tmux 名和会话 ID 也只给 owner 看。

只有 owner 能用 `/peers`，清晰区分**跨服 relay agent（仅走 Relay MCP）**与**本机非 relay 会话（仅走原生工具）**：

- **原生消息护栏**：relay 同时给 Claude 的原生 `SendMessage` 和 agy 的原生 `send_message` 装了 `PreToolUse` 守卫，默认只放行自己的 subagent、同服务器 agent，以及白名单里的本机非 relay 会话。
- `/peers list`：分别列出本服已放行的跨服 relay agent（标明单向 `→` / 双向 `↔`）与本机非 relay 会话（Claude / agy）。
- `/peers allow session [bidirectional]`：
  - 选择 `[server]` 跨服 relay agent：仅放行 Relay MCP 的 `list_agents` / `send_message`（以 `<服务器名>/<agent名>` 标识，原生工具绝不放行）；默认单向 `→`，`bidirectional:true` 开启双向 `↔`；
  - 选择 `[local claude]` / `[local agy]`（或直接贴本机 agy UUID）：单向放行对应原生工具。
- `/peers revoke session [bidirectional]`：撤销放行。
