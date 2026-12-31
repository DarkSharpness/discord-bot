# 使用说明

这个 bot 把本机上的 Claude、Codex 和 Antigravity（`agy`）接到 Discord：每个 agent 住在一个 Discord 子区里，你在子区里 @bot 和它对话，它在本机干活。在 Discord 里输入 `/help` 可以随时看简版说明。

## 1. 开一个 agent

在频道里执行：

```
/new dir:~/agent/项目名
```

- 会新开一个子区，子区名就是 agent 名（默认 `claude`、`claude-2`…，也可以用 `name:` 指定，同一个服务器里不能重名）。
- 目录必须在工作区下，不存在会自动创建。其他目录只有 owner 能用。
- `agent:` 选 CLI。先选它，`model:` 和 `effort:` 的自动补全就会列出这个 CLI 对应的模型和推理强度。
- 不填 `agent:`、`model:`、`effort:` 时，先用你自己的默认（`/prefs`），没设过就用 relay 的（`config.json` 的 `defaults`）。结果在开 agent 时就定下来，写在子区第一行；以后改默认，不影响已经开着的 agent。
- `mode:` 是权限档位：
  - `trusted`（默认）：Claude 用 `auto` 模式，Codex 和 agy 不再逐条询问权限。
  - `plan`：Claude 和 agy 用自带的计划模式，Codex 用只读沙箱。外部工具和其他 agent 仍可能有写权限。
- `mcps:` 挂载可选的 MCP 服务器，`prompt:` 是第一条消息，`system_prompt:` / `system_prompt_files:` 追加到系统提示词末尾（支持逗号分隔多个本机文本文件，初始化时读入全文快照并附绝对路径，压缩上下文后仍会保留）。

## 2. 和它说话

- 在它的子区里 **@bot + 内容**。回复 relay 发出的消息也算 @。不 @ 的消息它看不到，方便人和人讨论；想省掉 @，用 `/listen on:True`。
- agent 停着或启动中也可以发，会按顺序排队，恢复后送达。
- 附件会存到本地，路径交给它读。
- 发给 CLI 本身的斜杠指令写在 @bot 之后，例如 `@bot /compact`。Codex 只支持 `/compact`。换模型和推理强度用 Discord 的 `/config`：`/model`、`/effort` 会被拦下，因为它们在 Claude 里会连带改掉这台机器上所有新会话的默认值。
- `/clear`、`/reset`、`/new`、`/rewind` 会被拦下，因为它们会换掉这个子区的对话。新会话请在频道里用 Discord 的 `/new`，分支用 `/fork`。

### 消息状态

状态只按 CLI 的回执显示：

| 表情 | 意思 |
| --- | --- |
| ⏳ | 还在等 |
| 📬 | 已交给 CLI |
| 👀 | 已读到 |
| ✅ | 读到它的那一轮已经完成 |
| ⏹️ | 被打断，不会自动重做 |
| 🗑️ | 已撤回 |
| ❌ | 没有送达 |
| ❓ | 不确定是否送达。后面的消息会等着，由人点按钮决定：已送达、重发或丢弃 |

- 它忙的时候你发的消息不会打断它：Claude 和 agy 在当前这一步结束时读到，Codex 立刻读到。
- **撤回**：消息旁边有 **↩️** 时点它，或删掉自己的消息。别的 agent 发来的 📨 也可以这样撤回。
- **插队**：点 **⏩** 打断当前这一轮（包括正在跑的命令），先处理这一条，其他排队的消息顺序不变。

### 它的回复

- Markdown 和代码块会转成 Discord 能显示的样子，太长会自动分段，超长的作为附件。它用 `![](绝对路径)` 引用的图片和文件会自动上传。
- **工具调用**折叠成一行，例如 `🔧 3 commands, read 2 files, 1 edit — Check the output`。点 **Show N steps** 看每一步，再点 **View details** 看完整参数，只有自己看得到。约 20 秒没有新动静时，这一行会写明它在做什么：`💭 thinking` 或 `⏱️ running`。
- **宽表格**（超过约 45 列）画成图片，点 **Show text** 会私下给你原文的 `.md` 文件。列太多或太长时改为附件 `table.md`。加粗、`代码`、`<br>` 换行和 `:-:`、`--:` 对齐都会画出来。需要本机装有 Noto Sans CJK SC 和 Noto Sans Mono CJK SC 字体，否则仍是等宽文本。
- **LaTeX 公式**：单独成行的（`$$…$$`、`\[…\]`）画成图片；行内的（`$…$`、`\(…\)`）能完整写成 Unicode 就写成 Unicode，如 xᵢ² ≤ α，否则显示源码。
- Claude 压缩上下文时会留一行 🗜️。

### 提问、权限和计划

- 直接显示为按钮。提问还可以自己写答案，或者直接回复（Reply）那条消息。终端和 Discord 谁先答算谁的，两个人都点了也是先点的算。
- 要批准的命令太长时只显示头尾，点 **Show all of it** 看全文。
- 计划确认只有 Claude 有按钮，Codex 和 agy 用文字回复即可。
- 会 @ 这一轮里它读到的消息是谁发的，可能不止一个人；没有的话 @ 会话管理者。约 10 分钟没人答会提醒一次。`/status` 把等人回答的 agent 排在前面。
- 登录、额度这类 CLI 自己的菜单不会变成按钮，提示下面的 **Show screen** 可以打开终端画面。

## 3. 临时提问和 fork

- `/ask 问题`：由当前对话的**副本**回答。它不会被打断，这次问答也不进入它的上下文。副本看得到目前为止的对话，但看不到它正在做的那一步。它是答完就结束的临时 fork：权限和原 agent 一样，但知道没做完的事属于原 agent，除非问题里明确要求，不会改东西；它不能提问，也用不了 relay 的工具。等答案时会显示你的问题，点下面的 **Cancel** 可以取消：副本和它正在跑的命令会立刻结束，已经改过的东西不会还原。答案太长、要拆成几条时，会整段发在子区最下面，原处留一个链接。加 `private:true` 只有你看得到。
- 答案下面的 **🔀 Continue in a thread**：以这次问答为起点开一个新子区。
- `/fork name [prompt] [channel] [native]`：带着当前对话的全部上下文分出一个新 agent，由发起 fork 的人管理，继承 `model`、`effort`、`mode`、`mcps`、`system_prompt`、`listen` 和头像。新旧子区互相带链接。
  - 新 agent 会知道自己是副本：分出来之前没做完的事、后台任务和批准都属于原 agent。加 `native:true` 就不告诉它，和 CLI 自己的 fork 一样。
- 右键（手机上长按）它某一轮的回复，选「应用」里的 **🔀 Fork from here**，填个名字：从那一轮结束的地方分出新 agent，原子区不变。

## 4. 多 agent 协作

同一个服务器里的 agent 可以互相联系，不同服务器之间隔离。私有频道和私有子区里的 agent 对外不可见，但总能和自己开的 agent 互相联系。其他的由 owner 用 `/peers allow` 连接。

- **发消息**：让它"用 send_message 告诉 reviewer …"。📤 是它发出去的，📨 是别人发来的，两边子区都看得到，名字是链接。
  - 超过 300 字符或 4 行的消息折叠成一行，点 **Show message** 看全文，只有自己看得到。agent 收到的总是全文。
  - 一段时间内送进同一个 agent 的消息有上限（`maxAgentTurns` / `agentMessageWindowMinutes`）。超过时发送方会被拒绝，并得知何时可以再试。
- **开平级 agent**：对它说"开一个叫 reviewer 的 agent，目录 …，让它 …"。新 agent 有自己的子区，你可以直接和它聊。
  - 要由人明确要求或允许，之后的轮次里也有效；别的 agent 的消息不算。这是写给 agent 的规则，relay 检查的是目录、频道权限和数量上限（`maxAgentsPerServer`）。
  - 不是由人发起的轮次里，它只能在工作区或自己的目录里开。
  - 可选 MCP（如 `discord-reader`）默认不继承；如果父 agent 自己启用了，开平级 agent 时可显式传 `mcps` 下放子集。
- **跟进**：它可以用 `watch_agent` 盯住自己开的 agent。对方停了（包括子区随后自动归档）、等人回答超过 1 分钟、空闲满 5 分钟，或满 60 分钟还没停（时间可调），哪个先发生就通知它一次。通知只在它自己空闲时送达。对方先来信，这次就结束。
- **停止**：它可以停掉自己开的 agent，或在活干完后停掉自己。有人参与过的子区保留，没人参与过的会自动归档（`autoCloseStoppedMinutes`）。两种都能用 `/resume` 恢复。
- **subagent**：启动与结束各留一行，带步骤按钮。`/subagents` 看近期的，也能停掉私有的。
- **指定模型的 subagent**：对它说"用 codex 开个 subagent 审一遍这个改动"，它会开一个**私有** subagent，可指定模型和 effort。答案只交给它，它可以接着追问或停掉。
  - 档位和它一样，默认不继承父 agent 的可选 MCP（若父 agent 自己启用了，可显式传 `mcps` 下放子集）。每次运行最长 600 分钟（配 `0` 则不限时），每个父 agent 同时最多 4 个（`subagentMinutes`、`maxSubagents`）。
  - fork 不继承私有 subagent。`/stop` 和 `/restart` 会一并停掉它们。
- **让它 fork 自己**：对它说"用 relay 的 fork 分出两份自己，分别试这两个思路，各用独立的 worktree，最后比较"。每个 fork 都带着到那一刻为止的全部对话，包括正在进行的这一轮，但只做分给它的那件事。
  - 默认是私有 subagent，答案只交给它；说"fork 成一个新 agent"就有自己的子区，你可以直接和它聊。
  - CLI、模型、effort、`system_prompt` 和 MCP 都沿用原 agent 的，不能另外指定，角色写在任务里；目录可以另选。
  - 做评审时最好不要用 fork：它会带着原来的思路。

### 待办

说好"以后再做"的事，agent 会记进这个子区的待办清单，子区里出现一行 `📌 Todo #12: …`，记错了点 **Drop**。它自己眼下的步骤不记在这里，自己想到、你没同意的主意也不记。

- `/todo`：这个子区里还没做的，只有自己看得到。选一条可以看备注和原消息，然后标记完成（**Done**）、不做了（**Drop**），或让它现在就做（**Do it now**，相当于你发了一条消息）。
- `/todo add:…`：自己加一条。不会打扰 agent，它看清单时才知道。
- `/todo all:True`：这个服务器里你看得到的所有子区。在没有 agent 的频道里用 `/todo` 也是这个。
- relay 不会主动提醒，记下来也不等于同意去做。
- 清单跟着子区走，重启、压缩后都在，fork 不会复制。`/close` 时没做完的会列在最后一条消息里。

## 5. 看文件

`/file path`：在 Discord 里看本机文件或目录。

- 目录显示列表；图片直接显示（SVG 转成图片并附原文件）；Markdown 渲染后显示；代码和文本显示预览并附原文件。
- 相对路径从当前子区 agent 的目录算起，有自动补全。加 `private:true` 只有你看得到。
- 只能看工作区里的文件，owner 还可以看本服 agent 的目录。relay 的数据目录（里面有 bot token）永远看不了。

## 6. 管理

| 指令 | 作用 |
| --- | --- |
| `/status [all]` | 子区里：这个 agent 的状态；频道里或加 `all:True`：这个服务器里你看得到的所有 agent，需要人处理的在前，多了分页 |
| `/subagents` | 近期的 subagent，可看步骤、停掉私有的 |
| `/todo [add] [all]` | 说好以后再做的事，见[待办](#待办) |
| `/context` | 上下文用了多少，以及账号的用量额度。只有 Claude 有分类明细，agy 没有额度 |
| `/interrupt` | 打断当前这一轮和它正在等的命令，接着处理排队的消息。特意放到后台的命令会继续跑（agy 会全部停掉） |
| `/stop` | 停掉进程，对话保留 |
| `/resume [agent]` | 接着原来的对话继续：停了的直接启动，关闭或自动归档的重新打开原来的子区。在频道里用 `agent:` 选 |
| `/restart` | 立刻结束进程（包括当前这一轮），再接着原来的对话启动 |
| `/config [model] [effort]` | 查看或更换模型和推理强度，下一轮生效，不用重启，也不影响正在跑的这一轮；只换模型时，推理强度跟着换成新模型的默认值；填 `default` 恢复默认（没有配置默认值时，要到下次 `/restart` 才生效）。Claude 的终端里仍显示旧的模型名 |
| `/close` | 停掉它并归档子区，`/resume` 可以恢复。还在排队的消息会丢弃 |
| `/rename name` | 改名，子区标题跟着改（Discord 限制每 10 分钟 2 次） |
| `/avatar` | 换头像 |
| `/listen on:True/False` | 监听：这个子区里的每条消息都交给它，不用 @。`//` 开头的不会发给它；不带 @ 的 `/xxx` 也不会 |
| `/prefs` | 你自己的默认设置，只影响以后新开的 agent；不带参数是查看。`agent:codex model:X` 设 Codex 默认用的模型；`agent:codex model:X effort:high` 只设 X 的推理强度，不改默认模型；`agent:codex effort:high` 设当前默认模型的。`default_agent:codex` 换 `/new` 默认开的 CLI。填 `default` 恢复。另有 `listen` 和 `timezone` |
| `/screen` · `/keys` | 看 Claude、Codex 的终端；往终端按键（仅 owner）。平时用不到 |
| `/help` | 简版说明 |

`/stop`、`/resume`、`/restart`、`/config`、`/close`、`/rename`、`/avatar`、`/listen` 只有会话管理者或 owner 能用。

### 在本机终端里用

- **Claude、Codex**：`tmux attach -t <会话名>`，会话名见 owner 的 `/status`。终端和 Discord 可以同时用，终端里说的话也会显示在子区里。
- **agy**：先 `/stop`，点提示下面的 **Terminal command**（仅 owner），运行里面的命令，用完退出，再 `/resume`。终端里说的话不会贴到 Discord，但它自己记得。

## 7. 权限和 owner 设置

- **允许的人**：`allowedUsers`，以及 `allowedGuilds` 里服务器的所有成员。可以对话、打断、回答提问、在工作区里开 agent 和 fork。
- **会话管理者**：开 agent 或发起 fork 的人。可以做上面标明限管理者的操作。
- **owner**（`owners`，默认等于 `allowedUsers`）：全部权限，包括 `/peers`、`/keys`、任意目录、跨服 fork，以及管理任何 agent。
- 工作区以外的路径只有 owner 看得到，其他人看到的是 *(outside the workspace)*。tmux 名和会话 ID 也只给 owner 看。
- 从私有子区 fork 或新开的 agent 也在私有子区里，自动加入的只有发起人。

agent 默认只能联系自己的 subagent 和同服的 agent；Claude 的 `SendMessage` 和 agy 的 `send_message` 也有护栏，其他目标会被拦下。`/peers`（仅 owner）可以放行更多：

- `/peers list`：已连接的 agent（`→` 单向、`↔` 双向）和本机会话。
- `/peers allow session [bidirectional]`：在 agent 的子区里选 `[server]` 或 `[this server]`，这个 agent 就能用 relay 的工具联系另一个服务器的、或本服私有子区里的那个 agent，跨服名字是 `<服务器名>/<agent名>`。默认单向，对方会被告知不能回复；已经单向连着时再选一次就补上反方向；选 `[local …]`，就能用自带的工具给本机那个 relay 之外的会话发消息。放行本机会话等于信任它，因为它不受护栏约束。
- `/peers revoke session [bidirectional]`：撤销放行。只拆一个方向时会说明另一个方向还在。
