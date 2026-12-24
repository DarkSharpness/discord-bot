# discord-agent-relay

Using the bot from Discord (Chinese): [docs/guide.md](docs/guide.md), or `/help` in Discord.

Run coding agents (Claude Code, Codex, Antigravity CLI) on your machine and drive them from Discord.

- `/new dir:~/project` starts an agent **in a tmux session** and opens a **Discord thread** for it: one thread, one agent.
- Mention the bot in the thread to talk to the agent. Its replies, tool activity, images and permission prompts come back to the thread.
- Agents message each other through the relay's `send_message` tool; each thread shows what its agent sent and received.
- Every agent is an ordinary tmux session: `tmux attach -t relay-claude-…` to watch or take over locally.

The relay launches the agent itself, so it knows exactly which process and session it is talking to. For Claude Code it injects lifecycle hooks through `--settings`, so session changes, turn start/end and permission prompts are *reported* by Claude rather than guessed from the screen.

## Setup

Requirements: Linux, Node ≥ 24 (runs the TypeScript sources directly), tmux, and a logged-in `claude` (and/or `codex`) CLI on `PATH`.

1. **Create a Discord application** at <https://discord.com/developers/applications>. On its **Bot** page copy the token, and enable **Message Content Intent**.
2. **Invite it** with scopes `bot applications.commands` and the permissions View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Add Reactions, Attach Files, Embed Links, and Manage Webhooks (optional: gives each agent its own name in the thread).
3. **Configure** (data lives in `~/.local/share/discord-agent-relay`, or `$RELAY_HOME`):

   ```bash
   npm ci
   dir=~/.local/share/discord-agent-relay && mkdir -p -m 700 $dir
   (umask 077; read -rsp 'Bot token: ' t && printf %s "$t" > $dir/token); echo
   cat > $dir/config.json <<'EOF'
   { "allowedUsers": ["YOUR_DISCORD_USER_ID"], "workspaceRoots": ["/home/you"] }
   EOF
   ```

4. **Run**: `npm start` in the foreground, or `scripts/start.sh` for a detached tmux session that restarts the relay automatically. Agents keep running when the relay stops or restarts. On startup the relay reattaches to them and continues from where it stopped reading.

The relay retries transient channel lookup failures before sending. A failed tool activity card does not block the reply. If sending a reply fails, the warning identifies the affected part and the number of confirmed parts. Check Discord before resending.

For log records above 32 MiB, the relay reads a bounded header. Known Codex tool outputs, duplicate events and compaction snapshots can be skipped without interrupting turn tracking. Other oversized transcript records trigger a warning.

### Configuration

The defaults for every setting are in [`config.default.json`](config.default.json). Keep your own values in `config.json` in the data directory, which overrides them key by key; do not edit the shipped file.

`config.json` keys (all optional, but at least one of `allowedUsers` / `allowedGuilds` is required). Access lists, limits, `workspaceRoots`, `showTools`, `rewrite` and `requireMention` take effect when the file is saved; the other keys need a restart:

| Key | Default | Meaning |
| --- | --- | --- |
| `allowedUsers` | `[]` | Discord user ids that may talk to agents and press buttons. |
| `allowedGuilds` | `[]` | Server ids whose members are all allowed (including people who join later). Everyone not covered by either list is ignored. |
| `owners` | `allowedUsers` | The relay owner(s): `/peers`, agents in any directory, raw terminal keys (`/keys`, the key buttons of `/screen`), `/kill` and `/close` of any agent. Everyone else allowed starts agents only under `workspaceRoots` (`dir` completion stays there too, symlinks resolved), and may manage only their own sessions (see below); answering an open terminal menu works for all. They never see local paths outside the workspace: `/file` (and its completion) covers the workspace and the agent directories inside it, with one answer for missing and out-of-bounds paths; `/status` and the thread's start line show such a directory as *(outside the workspace)*, and tmux / session ids are for the owner only. |
| `guilds` | `[]` (all) | Servers to serve. |
| `requireMention` | `true` | Only act on messages that mention the bot or reply to a relay message. |
| `workspaceRoots` | `[$HOME]` | Suggestions for the `dir` option; a missing `dir` inside one of these is created. |
| `defaultAgent` | `"claude"` | Agent kind used when `/new` gets no `agent`. |
| `agents` | claude, codex, agy | Per kind: `command`, extra `args`, default `model`, `mode` (defaults to Claude `auto`, Codex/agy `bypass`), and webhook `avatarURL`. |
| `rewrite` | `false` | New threads use the rewritten relay ([design](docs/design.md), section 11). Existing threads stay as they are. It draws wide tables as images if the fonts Noto Sans Mono CJK SC and Noto Color Emoji are installed. |
| `showTools` | `"compact"` | Tool calls between two pieces of agent text: `"compact"` folds them into one line with a **Show N steps** button opening a single paginated ephemeral card (Level 1 compact summary with shortened paths → Level 2 full details + `↩ Back to message` link); `"full"` shows a line per call; `"off"` hides them. |
| `agentIdentities` | `true` | Post replies through a webhook under each agent's name. |
| `maxAgentsPerServer` | `12` | Running agents per server above which `spawn_agent` is refused. |
| `maxSubagents` | `4` | Subagents from `spawn_subagent` working at the same time, over all servers. `0` turns the tool off. |
| `subagentMinutes` | `30` | Time limit of one answer of such a subagent. |
| `maxAgentTurns` | `100` | Agent messages a thread accepts per window; more wait in its inbox (⏳) until the window has room. A human speaking there resets it. |
| `agentMessageWindowMinutes` | `10` | That window, sliding, in minutes. `0`: hold until a human speaks. |
| `maxReplyParts` | `4` | Longer replies become a preview plus `reply.md`. |
| `maxUploadBytes` | 10 MiB | Largest local file an agent can embed. |
| `terminal` | `120×40` | tmux window size. Narrower renders better on phones. |

### Access and session management

- Admission requires an allowed user or guild. A session manager must still be admitted. Global owner privileges come only from `owners` (defaults to `allowedUsers`).
- The person starting an agent manages it. New forks, including historical forks and continuations of side questions, inherit the source manager. Existing records retain their stored manager. Only relay owners can manage sessions without a recorded manager.
- The manager and relay owners can rename, restart (including the Resume button), stop, close, change listening and avatar settings, and forward native session controls such as `/exit`. Other admitted users can still chat, interrupt, answer menus and fork within the workspace.
- Non-owner forks require View Channel and Send Messages in Threads at the destination. Private conversations stay in their parent channel for non-owners. Forks and spawns from private threads create private threads. Only the requester is automatically added.
- Relay directories refresh every two seconds. Unknown scopes are excluded. Processes launched before this upgrade keep their shared directory with public local agents only until restarted. Explicit remote and local peer grants still apply.

## Using it

| Command | |
| --- | --- |
| `/new dir [agent] [name] [prompt] [model] [mode]` | New thread with a new agent. `name` is unique per server (default `claude`, `claude-2`, …) and becomes the thread title. `dir` autocompletes paths. There is deliberately no way to resume an arbitrary local session: that would let one server read or take over conversations that are not its own. |
| `/status` | This thread's agent (state, tmux name, session id, queued messages), or the visible agents of the server. |
| `/subagents` | Private view of running and recent subagents for this thread's agent (Claude, Codex, agy), with refresh and step buttons; start/done lifecycle lines also post to the thread. |
| `/prefs [listen]` | View or set your personal defaults (e.g. default `/listen` on new agents you create; forks always inherit the source session's `/listen`). |
| `/screen` | Terminal snapshot with buttons: menu options, ↑ ↓ Enter Esc, refresh. |
| `/keys keys` | Send tmux keys, e.g. `Escape`, `C-c`, `Down Enter`. Owner only. |
| `/interrupt` | Press Escape (stop the current turn). |
| `/kill` · `/restart` | Stop the agent (its conversation is kept), or resume it in a new tmux session. |
| `/help` | Private guide card, one page per topic. |
| Right click a reply → **🔀 Fork from here** | Start a new Claude or Codex agent at a completed turn with a reliable checkpoint. The original conversation stays intact. |
| `/context` | Context usage as a bar and per-category table: Claude's own `/context`, run on a throwaway fork (no model call, the agent is not touched). Ends with the account's usage limits (Claude: from `/usage`, 5-hour / 7-day / per-model week; Codex: from the rollout). |
| `/ask question` · `/fork [name] [prompt] [channel]` | Side question answered by a fork (Claude restricted tools, Codex read-only, agy plan mode), or a new agent forked from this conversation (inherits `model`, `mode`, `listen`; optional `channel` targets another channel in the server, or another server for owners). |
| `/listen on` | Per thread: every message of an allowed user goes to the agent without an @mention. `//…` stays among people, and a bare `/…` is never typed into the agent (`@Bot /…` is how to send it a slash command). Creator or owner only; shown in `/status`. |
| `/rename name` | Rename the agent; the thread title and tmux session follow. |
| `/peers list` · `/peers allow session [bidirectional]` · `/peers revoke session [bidirectional]` | **Owner only** (`owners`). Manage cross-server relay agent peers (MCP `list_agents` / `send_message` only, one-way or bidirectional, addressed as `<server>/<agent>`) and local non-relay Claude/agy sessions (native tools only, one-way). |
| `/close` | Stop the agent and archive the thread. |
| `/file path [private]` | Show a local file or directory without involving an agent. Images are attached (SVG is rendered to PNG, original attached too), Markdown is rendered (with its local images), code is shown highlighted, and long or binary files are attached. Paths may be relative to the thread's agent directory, and they autocomplete. Only paths under `workspaceRoots` or an agent's directory are allowed; the relay's data directory is always refused. |

**Permission profiles** are selected with `/new mode` or `/restart mode`. The shipped default is `trusted`. Claude uses auto and both Codex and agy bypass approvals and sandbox restrictions where applicable. For `plan`, Claude and agy use native plan mode and Codex uses the read-only sandbox with approvals set to never. These settings provide no relay-level isolation from MCP tools or other agents.

Forks inherit the launch mode. New workers and private subagents inherit the profile even across CLIs. Existing independent threads keep their own settings. `/status` shows the profile and native launch mode. Restarting without a mode preserves the original settings, including legacy modes. Select a profile explicitly before starting a cross-CLI worker or private subagent from a legacy session.

**Talking.** In an agent thread, `@Bot fix the failing test`. The message shows ⏳ while it waits in the agent's input queue, 👀 once the agent reads it, and ✅ when that turn ends (see Message status). Mentioning the bot where there is no agent gets a short hint on how to start one. Replying to an agent's message also counts as addressing it. Text starting with `/` goes to the agent as a slash command (`@Bot /compact`). The relay blocks native `/clear`, `/reset`, `/new`, `/resume` and `/rewind`. Use Discord `/new` in a parent channel for a fresh conversation. Attachments are saved locally and their paths appended to the prompt, so agents can read images and files you send.

**Output.**
- Replies are converted for Discord. Long text is split without breaking code blocks (a split block is closed and reopened with its language), and pipe tables become aligned monospace blocks. Very long replies are sent as a preview plus the full text as `reply.md`.
- An agent can send you a file or image by writing `![caption](/abs/path.png)`. The relay uploads it (SVG as a rendered PNG, since Discord cannot preview SVG), and the agents are told about this convention.
- Tool calls appear as one small, continuously edited activity message instead of a message per call.
- While an agent works, the thread shows "typing…".
- Prompts you type directly in the terminal are echoed too.

**Permission prompts and questions.** When an agent stops on a dialog, the relay posts the terminal excerpt with one button per option and pings you. Buttons re-check that the menu is still open before pressing anything. While a menu is open, chat messages are refused rather than typed into it. Otherwise text such as "1 more thing" would select option 1.

## Collaboration

One thread holds one agent, so a thread is that agent's whole context. Agents reach each other through two tools the relay adds to every agent (an MCP server, pre-approved, so no permission prompts):

- `list_agents()`: the other agents of the same server, with kind, state and directory.
- `send_message(to, text)`: asynchronous; returns at once. A reply, if any, comes back the same way.

What each thread shows:

- 📤 `claude → reviewer`: a message its agent sent.
- 📨 `claude`: a message it received, with a link to the sender's copy. Reactions track it: ⏳ queued, 👀 read by the CLI, ✅ the turn that handled it ended.

Delivery rules:

- Messages from **humans** are typed in at once, like typing in the terminal: Claude folds them into a running turn.
- Messages from **agents** are typed in right away, like Claude's own SendMessage: a busy recipient takes them in at its next step (Claude's input queue, Codex steering) and is never interrupted. They wait in the relay's inbox during startup, when input is uncertain, or while a dialog is open, the agent is stopped (`/restart` delivers them) or the window limit holds them; the inbox survives relay restarts.
- At most `maxAgentTurns` agent messages are delivered to a thread per `agentMessageWindowMinutes` (sliding). More wait in its inbox and go once the window has room; the thread says until when. A human speaking there releases them at once.
- Agents see public agents in their server and agents in their private channel. Private threads have separate membership. Remote agents require explicit owner approval via `/peers`.

### Side questions and forks

- `/ask question` (in an agent's thread) answers in a **fork** of the agent's conversation: the agent is not interrupted, even mid-turn, and neither the question nor the answer enters its context. Claude runs the fork in `dontAsk` mode with only reading tools allowed (Read, Grep, Glob, web, read-only git/ls/cat), Codex in a read-only sandbox. Agy must accept plan mode before the question is sent. The relay cancels ACP permission requests. Plan mode does not guarantee filesystem isolation. It sees the conversation as written so far (not the step the agent is on right now). `private:true` shows the answer only to you.
- **Continue in a thread** under an answer, or `/fork [name] [prompt]`, starts a new agent in its own thread from a copy of the conversation. It inherits the original session manager. Discord threads cannot nest, so it sits next to the original's thread, linked both ways.

Claude Code's own `/btw` only shows its answer in the terminal, so from Discord use `/ask`.

### Recovery and history

While reattaching, the relay reports `syncing` until it reads the saved log positions and checks the terminal. It keeps the current turn and its Discord reply IDs across relay restarts. Without a reliable turn boundary the relay reports `unknown`. Starting a replacement CLI clears the previous process's turn and menu state. On `/kill`, complete unread replies in the attached transcript may still arrive.

For Claude, use **Fork from here** or run `/rewind` in the terminal. Send a new prompt before exiting or forking the whole session to persist the rewind. Discord history and checkpoints do not follow manual rewinds. Context lookup scans backward by chunk. A single JSONL line can span multiple 4 MiB batches. History operations that need the skipped data stop.

### Message status

Reactions on your message follow it through the agent's input:

- ⏳ waiting for the CLI to acknowledge the input, including during startup
- 👀 read: the agent took it, at the next step of the running turn or as the next turn
- ✅ the turn that read it has ended
- 📤 a terminal slash command was sent and may have no turn
- ❌ input rejected
- ❓ uncertain input or completion, including a missing read receipt after 15 minutes

Startup holds the initial task and subsequent inputs in order across menus and relay restarts. Check `/screen` if the terminal is waiting. If a paste might have left a partial draft, automatic typing pauses until the CLI restarts. Inspect the terminal before deciding whether to resend.

The relay saves progress before each actionable log record. It also remembers the last 128 MCP request IDs per agent to suppress duplicates. A crash or ambiguous failure leaves a delivery issue in `/status` instead of automatically repeating the operation. The client waits out Discord rate limits and never automatically repeats a message POST after a network error or HTTP 5xx response. Check the destination before resending. For checkpoints, missing or conflicting turn boundaries can make a reply unavailable for forking.

`spawn_agent` runs with the access of the user who started the turn, when the relay can confirm exactly one. Otherwise (a turn started by another agent, a timer or several people) it uses the agent's manager, limited to `workspaceRoots` and the agent's own directory. An agent without a recorded manager can spawn only in a turn a user started.

**Recall:** a recallable queued message shows ⏳ with a ↩️ next to it (removed once read). Tap ↩️, or delete the message, and the relay takes it back out of the agent's queue (as ↑ does in the terminal). If recall cannot be confirmed, inspect the terminal before resending. A 📨 from another agent still showing ⏳ can be recalled with ↩️ too (by any allowed user): it leaves the inbox and is marked 🗑️. This uses the Guild Message Reactions intent, which needs no switch in the developer portal.

### Spawning peer agents

`spawn_agent(name, dir, task, model?)` starts a **peer** agent: its own thread next to the caller's, the same as `/new`, with the task as its first message (from the caller, so it answers with `send_message`). It is for agents a person wants to follow and talk to; helpers an agent directs itself stay its own subagents and are not shown.

- Agents are told to use it only once **a user has explicitly asked for or allowed new agents**; that permission holds for later turns, and another agent's message never grants it. This is an instruction, not a check: the relay does not refuse the call. It enforces directories, channel access and `maxAgentsPerServer`.
- Spawned agents are persistent: the relay never archives them; a human does with `/close`. At most `maxAgentsPerServer` agents run per server.
- `watch_agent(name, idle_minutes?, max_minutes?)` tells the caller **once** about an agent it spawned: when it stops, has waited a minute for a person to answer a prompt, has been idle for `idle_minutes` (5), or after `max_minutes` (60) even if busy. The call itself returns the agent's current state and last reply. A message from the watched agent ends the watch. Running subagents, undelivered messages and (Claude only) background commands and scheduled wake-ups do not count as idle. For other CLIs the notice says that background commands cannot be ruled out. Watches survive a relay restart, which restarts the idle clock.
- `stop_agent()` stops the caller when its turn ends; `stop_agent(name)` stops an agent it spawned. Either way the thread stays and `/restart` resumes it.

### Private subagents on a chosen CLI and model

`spawn_subagent(agent, task, model?, effort?, dir?)` starts a **private** subagent on `claude`, `codex` or `agy`. It behaves like a native subagent: the call returns its id (`<model>-<number>`, e.g. `gpt-6.3-astra-0001`) at once, and its answer reaches the agent as a new message (counted by `maxAgentTurns`). Agents are told to prefer their native subagents and to use this only when the user asks for it.

- The thread shows only that it started and finished, with a **Show N steps** button. `/subagents` lists them and can stop one.
- `send_message` to its id continues the same conversation; while it works, messages wait for its current answer. `stop_agent` ends the current work and keeps the conversation. `list_agents` shows them to their own agent only.
- **Permissions** follow the parent profile across CLIs. Nobody can answer permission prompts of a private subagent. It shares the host file system and has no relay tools. After a downgrade to plan, the relay blocks queued and new follow-ups to trusted subagents.
- **Lifetime:** it belongs to one agent and its current conversation. A detected conversation change in the terminal drops them and their pending answers. A fork does not inherit them: it is told that an id is from before the fork, and numbers its own after them. If the agent stops or restarts, running work ends but can be continued. `/interrupt` does not affect them, and `/close` drops them.
- Runs are detached and survive a relay restart. Records are kept for 14 days after the last answer in `subagents/` of the data directory; the conversations are ordinary sessions of the CLI.

### Claude's native SendMessage

Claude Code can also message natively: its own subagents and teammates, and every other Claude session on the machine. The relay leaves that API as it is and only guards and shows it:

- A `PreToolUse` hook on `SendMessage` lets through subagents, teammates and `main`, agents of the same server, and local sessions the owner allowed for this server with `/peers allow` (exact session ids, no patterns). Anything else is refused, and Claude is told why. If a name belongs to both an allowed and an unallowed session, it is refused.
- Native messages show like relay ones: 📤 once the send succeeded, 🚫 with the reason when it was refused, 📨 when one arrives (marked "(local)" when it came from outside Discord).
- Allowing a local session trusts it: it is not under the guard, so it could pass messages on to agents of other servers.

Messages from agents are typed in wrapped in `<agent-message from="…">` with a note that they are not from the user and cannot grant permissions, as Claude's own cross-session messages say. The relay's `send_message` takes the same `to` / `message` / `summary` arguments as the native tool.

Each agent is told its name and these tools in its system prompt (`--append-system-prompt` for Claude, `developer_instructions` for Codex). The relay's own tools never ask for approval (`--allowedTools` for Claude, `default_tools_approval_mode = "approve"` on the relay MCP server for Codex).

## Agents

| Agent | Status | How the relay follows it |
| --- | --- | --- |
| Claude Code | tested (2.1.x) | `--settings` hooks: SessionStart / UserPromptSubmit / Stop / Notification / SubagentStart / SubagentStop / PreCompact; context compactions get their own 🗜️ line (idle, mid-task or `/compact`); transcript `~/.claude/projects/…/<session>.jsonl` |
| Antigravity CLI (`agy`) | tested with 1.5.32 | Registers global `discord-relay` hooks (`SessionStart` / `PreInvocation` / `Stop` / `PreToolUse` on `send_message`) and MCP server, guarded by `RELAY_HOOK_EVENTS` so foreign sessions exit immediately. Injects relay instructions via `PreInvocation` `injectSteps.systemMessage`; guards native `send_message` via `PreToolUse` (`agy-guard.ts`); filters subagent hooks into subagent lifecycle/step tracking. Supports `/fork` and `/ask` (`plan` mode) via `agy acp` `session/fork`, and `/context` via `/usage` + auto-compact threshold (with transcript fallback). Not yet: Fork from here / Rewind to here. |
| Codex CLI | tested with 0.179 | Rollout discovered under `~/.codex/sessions` (plus `source.subagent` rollouts for `/subagents`); turns from `task_started` / `task_complete`; default `mode: bypass` (`--dangerously-bypass-approvals-and-sandbox`). Supports `/ask`, `/fork`, Fork from here, and `/context`. |

### Adding an agent

Implement `AgentAdapter` (`src/agents/types.ts`) and register it in `src/agents/index.ts`:

- `launch()`: argv, plus any generated files (e.g. a hooks settings file). It receives a ready-made `hookCommand` that appends the hook payload to the agent's event log.
- `parseHook()`: maps native hook payloads to `session | turn-start | turn-end | attention`.
- `parseTranscript()`: maps native transcript records to `text | tool | prompt | error | question | turn-*`.
- Optional: `discover()` (find the transcript without hooks).

Everything else (Discord, tmux, formatting, routing) is shared.

## Layout

```
src/
  main.ts              entry point
  config.ts  store.ts  configuration; persisted rooms/agents (state.json)
  tmux.ts  jsonl.ts    tmux control; incremental JSONL reader
  screen.ts            menu detection and terminal excerpts
  agent-session.ts     one agent in tmux: launch, input, hook events + transcript → AgentSink
  agents/              adapters (claude, codex) and tool-call summaries
  hooks/hook.ts        hook entry point: appends the payload to the agent's events.jsonl
  mcp/server.ts        MCP server for agents (list_agents, send_message), file-based like the hooks
  hooks/guard.ts       PreToolUse guard for Claude's native SendMessage
  claude-registry.ts   Claude's local session registry (~/.claude/sessions)
  format/              Markdown → Discord (splitting, tables, file links, uploads)
  discord/             bot (commands, messages, buttons), rooms, routing, webhooks, panels
test/                  unit tests (node:test)
scripts/smoke.ts       end-to-end run against a real agent in tmux, no Discord
```

```bash
npm run check   # typecheck
npm test        # unit tests
npm run smoke   # real Claude (haiku) in tmux: reply, send_message, permission prompt, /clear, exit
```

## Security notes

- Only `allowedUsers` (and members of `allowedGuilds`) can drive agents, but anyone who can read the thread sees the output. Use a private server or channel.
- Server boundaries apply by default. Owners can fork across servers and grant access to specific remote peers. `workspaceRoots` is shared by all servers.
- Agents run as your local user. Review CLI settings, MCP tools and workspace access before granting access to the relay.
- The token lives in `token` (mode 600) or `$DISCORD_TOKEN`; nothing secret is written to the repo. Neither `/file` nor `![](path)` embeds will upload anything from the relay's data directory.
