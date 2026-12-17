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

### Configuration

`config.json` keys (all optional, but at least one of `allowedUsers` / `allowedGuilds` is required). Access lists, limits, `workspaceRoots`, `showTools` and `requireMention` take effect when the file is saved; the other keys need a restart:

| Key | Default | Meaning |
| --- | --- | --- |
| `allowedUsers` | `[]` | Discord user ids that may talk to agents and press buttons. |
| `allowedGuilds` | `[]` | Server ids whose members are all allowed (including people who join later). Everyone not covered by either list is ignored. |
| `owners` | `allowedUsers` | The relay owner(s): `/peers`, agents in any directory, raw terminal keys (`/keys`, the key buttons of `/screen`), `/kill` and `/close` of any agent. Everyone else allowed starts agents only under `workspaceRoots` (`dir` completion stays there too, symlinks resolved), and may `/kill` or `/close` only agents they started; answering an open terminal menu works for all. They never see local paths outside the workspace: `/file` (and its completion) covers the workspace and the agent directories inside it, with one answer for missing and out-of-bounds paths; `/status` and the thread's start line show such a directory as *(outside the workspace)*, and tmux / session ids are for the owner only. |
| `guilds` | `[]` (all) | Servers to serve. |
| `requireMention` | `true` | Only act on messages that mention the bot or reply to a relay message. |
| `workspaceRoots` | `[$HOME]` | Suggestions for the `dir` option; a missing `dir` inside one of these is created. |
| `defaultAgent` | `"claude"` | Agent kind used when `/new` gets no `agent`. |
| `agents` | claude, codex | Per kind: `command`, extra `args`, default `model` and `mode`. |
| `showTools` | `"compact"` | Tool calls between two pieces of agent text: `"compact"` folds them into one line, as the Claude app does (the latest step while it runs, then counts by kind plus Claude's last Bash `description`), with a **Show N steps** button for the full commands and paths; `"full"` shows a line per call; `"off"` hides them. The same for every agent kind (`true` / `false` from older configs mean compact / off). |
| `agentIdentities` | `true` | Post replies through a webhook under each agent's name. |
| `maxAgentsPerServer` | `12` | Running agents per server above which `spawn_agent` is refused. |
| `maxAgentTurns` | `6` | Agent messages a thread accepts per window; more wait in its inbox (⏳) until the window has room. A human speaking there resets it. |
| `agentMessageWindowMinutes` | `30` | That window, sliding, in minutes. `0`: hold until a human speaks. |
| `maxReplyParts` | `4` | Longer replies become a preview plus `reply.md`. |
| `maxUploadBytes` | 10 MiB | Largest local file an agent can embed. |
| `terminal` | `120×40` | tmux window size. Narrower renders better on phones. |

## Using it

| Command | |
| --- | --- |
| `/new dir [agent] [name] [prompt] [model] [mode]` | New thread with a new agent. `name` is unique per server (default `claude`, `claude-2`, …) and becomes the thread title. `dir` autocompletes paths. There is deliberately no way to resume an arbitrary local session: that would let one server read or take over conversations that are not its own. |
| `/status` | This thread's agent (state, tmux name, session id, queued messages), or every agent of the server. |
| `/screen` | Terminal snapshot with buttons: menu options, ↑ ↓ Enter Esc, refresh. |
| `/keys keys` | Send tmux keys, e.g. `Escape`, `C-c`, `Down Enter`. Owner only. |
| `/interrupt` | Press Escape (stop the current turn). |
| `/kill` · `/restart` | Stop the agent (its conversation is kept), or resume it in a new tmux session. |
| `/help` | Private guide card, one page per topic. |
| Right click a reply → **🔀 Fork from here** / **⏪ Rewind to here** | Every turn's last reply is a point to go back to. Fork from here starts a new agent from that point; Rewind to here rewinds the conversation in place (files untouched) and folds the relay's later messages. Rewind is refused once anything was ever forked from the agent (`everForked`, sticky), so no thread changes another. Claude: forks with `-p --resume --fork-session --resume-session-at` plus one marker turn (`--resume-session-at` is ignored interactively), rewinds by driving its own `/rewind`, checked against the confirmation screen. Codex: a short-lived `codex app-server` does `thread/fork` (lastTurnId, while the TUI keeps running) and `thread/revert` (TUI stopped, then resumed in the new rollout). See docs/research/codex-fork-rewind-findings.md. |
| `/context` | Context usage as a bar and per-category table: Claude's own `/context`, run on a throwaway fork (no model call, the agent is not touched). Ends with the account's usage limits (Claude: from `/usage`, 5-hour / 7-day / per-model week; Codex: from the rollout). |
| `/ask question` · `/fork [name] [prompt]` | Side question answered by a fork, or a new agent forked from this conversation (see below). |
| `/listen on` | Per thread: every message of an allowed user goes to the agent without an @mention. `//…` stays among people, and a bare `/…` is never typed into the agent (`@Bot /…` is how to send it a slash command). Creator or owner only; shown in `/status`. |
| `/rename name` | Rename the agent; the thread title and tmux session follow. |
| `/peers list` · `/peers allow session` · `/peers revoke session` | **Owner only** (`owners`). Which local Claude sessions (outside Discord) the agents of this server may message natively, by exact session id. |
| `/close` | Stop the agent and archive the thread. |
| `/file path [private]` | Show a local file or directory without involving an agent. Images are attached (SVG is rendered to PNG, original attached too), Markdown is rendered (with its local images), code is shown highlighted, and long or binary files are attached. Paths may be relative to the thread's agent directory, and they autocomplete. Only paths under `workspaceRoots` or an agent's directory are allowed; the relay's data directory is always refused. |

**Talking.** In an agent thread, `@Bot fix the failing test`. The message shows ⏳ while it waits in the agent's input queue, 👀 once the agent reads it, and ✅ when that turn ends (see Message status). Mentioning the bot where there is no agent gets a short hint on how to start one. Replying to an agent's message also counts as addressing it. Text starting with `/` goes to the agent as a slash command (`@Bot /compact`), except `/resume`, which would swap the thread's conversation for another and is refused. `/clear` works; the thread gets a 🧹 divider marking where the agent's memory starts. Attachments are saved locally and their paths appended to the prompt, so agents can read images and files you send.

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
- 📨 `claude`: a message it received, with a link to the sender's copy. Reactions track it: ⏳ queued, 👀 typed in, ✅ the turn that handled it ended.

Delivery rules:

- Messages from **humans** are typed in at once, like typing in the terminal: Claude folds them into a running turn.
- Messages from **agents** are typed in right away, like Claude's own SendMessage: a busy recipient takes them in at its next step (Claude's input queue, Codex steering) and is never interrupted. They wait in the relay's inbox only while a dialog is open, the agent is stopped (`/restart` delivers them) or the window limit holds them; the inbox survives relay restarts.
- At most `maxAgentTurns` (6) agent messages are delivered to a thread per `agentMessageWindowMinutes` (30, sliding). More wait in its inbox and go once the window has room; the thread says until when. A human speaking there releases them at once.
- Agents can only reach agents of the **same Discord server**.

### Side questions and forks

- `/ask question` (in an agent's thread) answers in a **fork** of the agent's conversation: the agent is not interrupted, even mid-turn, and neither the question nor the answer enters its context. The fork is read-only: Claude runs it in `dontAsk` mode with only reading tools allowed (Read, Grep, Glob, web, read-only git/ls/cat), Codex in a read-only sandbox. It sees the conversation as written so far (not the step the agent is on right now). `private:true` shows the answer only to you.
- **Continue in a thread** under an answer, or `/fork [name] [prompt]`, starts a new agent in its own thread from a copy of the conversation. It is an ordinary agent: talk to it, `/rename`, `/kill`, `/close`; the original is never affected. Discord threads cannot nest, so it sits next to the original's thread, linked both ways.

Claude Code's own `/btw` only shows its answer in the terminal, so from Discord use `/ask`.

### Message status

Reactions on your message follow it through the agent's input:

- ⏳ waiting: the agent is busy and the message is in its input queue (or, for agent messages, in the relay inbox)
- 👀 read: the agent took it, at the next step of the running turn or as the next turn
- ✅ the turn that read it has ended

**Recall:** a queued message shows ⏳ with a ↩️ next to it (removed once read). Tap ↩️, or delete the message, and the relay takes it back out of the agent's queue (as ↑ does in the terminal). If the agent read it first, it counts as sent and the relay says so. A 📨 from another agent still showing ⏳ can be recalled with ↩️ too (by any allowed user): it leaves the inbox and is marked 🗑️. This uses the Guild Message Reactions intent, which needs no switch in the developer portal.

### Spawning peer agents

`spawn_agent(name, dir, task, model?)` starts a **peer** agent: its own thread next to the caller's, the same as `/new`, with the task as its first message (from the caller, so it answers with `send_message`). It is for agents a person wants to follow and talk to; helpers an agent directs itself stay its own subagents and are not shown.

- It runs only when **a human asked in the current turn** (a message in the thread, or typing in the terminal). In a turn started by another agent's message, the relay refuses it and the agent has to ask.
- Spawned agents are persistent: the relay never archives them; a human does with `/close`. At most `maxAgentsPerServer` (12) agents run per server.
- `stop_agent()` stops the caller when its turn ends; `stop_agent(name)` stops an agent it spawned. Either way the thread stays and `/restart` resumes it.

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
| Claude Code | tested (2.1.x) | `--settings` hooks: SessionStart / UserPromptSubmit / Stop / Notification; transcript `~/.claude/projects/…/<session>.jsonl` |
| Antigravity CLI (`agy`) | tested with 1.5.32 | agy takes no per-session hooks or MCP servers, so on launch the relay registers both once, globally, under the name `discord-relay` (`~/.gemini/config/hooks.json`: SessionStart / PreInvocation / Stop; `~/.gemini/config/mcp_config.json`), leaving every other entry alone. Each agent's files reach them through its tmux environment, which agy passes on; in an agy session the relay did not start, the hook is a shell test that exits before reading anything and the MCP server offers no tools. Turns from PreInvocation (invocationNum 0) / Stop (fullyIdle); transcript `brain/<conversation>/.system_generated/logs/transcript_full.jsonl`; tool lines use agy's own `toolSummary`, and `call_mcp_tool` is shown as the tool it calls. Runs with `--dangerously-skip-permissions` by default (mode `bypass`; `auto`, `accept-edits`, `plan` are agy's own `--mode`); the workspace is trusted for that session only (`--settings`, never saved). Relay instructions go in the first message (agy has no system prompt option). Messages sent while it works wait until its turn ends (agy's `queue`; the alternative interrupts), so no ↩️. `/context`: used tokens from agy's `/usage` over a short-lived `agy acp` (no model call; the TUI keeps running), against the model's auto-compact threshold (as agy's own /context shows it: 512k for Gemini 4, 128k for Flash; read once a day per model from a throwaway TUI with no conversation), split into user messages, agent responses and tool calls estimated from the transcript's text, as agy's own context view does. Not yet: `/ask`, `/fork`, Fork from here / Rewind to here. |
| Codex CLI | tested with 0.178 | rollout discovered under `~/.codex/sessions` by cwd and launch time; turns from `task_started` / `task_complete`; approvals by watching the screen; tool calls inside `exec` shown by the tools they call. `/ask` runs `codex exec fork` in a read-only sandbox; `/fork` starts `codex fork`. `model` offers model and reasoning effort together (`gpt-6.3-astra:high` → `-m gpt-6.3-astra -c model_reasoning_effort="high"`), like Codex's /model. Messages sent while it works are steered into the running turn (⏳ until the current tool call ends, then 👀); they cannot be recalled, so no ↩️. `/context` shows the latest token count against the context window, and the account's usage limits (no per-category breakdown). Native SendMessage guard: not needed (Codex has none) |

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
- Servers are isolated: commands, autocomplete, `/status` and agent messaging only see the server they run in. `workspaceRoots` is shared by all servers.
- Agents run with your user's permissions. The `mode` you choose (e.g. `bypassPermissions`) is the only guard on what they do.
- The token lives in `token` (mode 600) or `$DISCORD_TOKEN`; nothing secret is written to the repo. Neither `/file` nor `![](path)` embeds will upload anything from the relay's data directory.
