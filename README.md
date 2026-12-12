# discord-agent-relay

Run coding agents (Claude Code, Codex) on your machine and drive them from Discord.

- `/new dir:~/project` starts an agent **in a tmux session** and opens a **Discord thread** for it.
- Mention the bot in the thread to talk to the agent. Its replies, tool activity, images and permission prompts come back to the thread.
- Several agents can share a thread and hand work to each other.
- Every agent is an ordinary tmux session: `tmux attach -t relay-claude-…` to watch or take over locally.

The relay launches the agent itself, so it knows exactly which process and session it is talking to. For Claude Code it injects lifecycle hooks through `--settings`, so session changes (`/clear`, `/resume`), turn start/end and permission prompts are *reported* by Claude rather than guessed from the screen.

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

`config.json` keys (all optional, but at least one of `allowedUsers` / `allowedGuilds` is required):

| Key | Default | Meaning |
| --- | --- | --- |
| `allowedUsers` | `[]` | Discord user ids that may talk to agents and press buttons. |
| `allowedGuilds` | `[]` | Server ids whose members are all allowed (including people who join later). Everyone not covered by either list is ignored. |
| `guilds` | `[]` (all) | Servers to serve. |
| `requireMention` | `true` | Only act on messages that mention the bot or reply to a relay message. |
| `workspaceRoots` | `[$HOME]` | Suggestions for the `dir` option; a missing `dir` inside one of these is created. |
| `defaultAgent` | `"claude"` | Agent kind used when `/new` gets no `agent`. |
| `agents` | claude, codex | Per kind: `command`, extra `args`, default `model` and `mode`. |
| `showTools` | `true` | Show tool calls as a compact activity message. |
| `agentIdentities` | `true` | Post replies through a webhook under each agent's name. |
| `maxAgentTurns` | `6` | Agent→agent hand-offs allowed before a human must speak again. |
| `maxReplyParts` | `4` | Longer replies become a preview plus `reply.md`. |
| `maxUploadBytes` | 10 MiB | Largest local file an agent can embed. |
| `terminal` | `120×40` | tmux window size. Narrower renders better on phones. |

## Using it

| Command | |
| --- | --- |
| `/new dir [agent] [name] [prompt] [model] [mode] [resume]` | New thread with a new agent. `dir` autocompletes paths; `resume` lists previous sessions in that directory. |
| `/add [agent] [dir] [name] …` | Add another agent to the current thread. |
| `/status` | Agents in this thread (or all threads), with their tmux names and session ids. |
| `/screen [to]` | Terminal snapshot with buttons: menu options, ↑ ↓ Enter Esc, refresh. |
| `/keys keys [to]` | Send tmux keys, e.g. `Escape`, `C-c`, `Down Enter`. |
| `/interrupt [to]` | Press Escape (stop the current turn). |
| `/kill [to]` · `/restart [to]` | Stop an agent, or resume its session in a new tmux session. |
| `/default to` | Which agent gets messages that do not name one. |
| `/close` | Stop every agent in the thread and archive it. |
| `/file path [private]` | Show a local file or directory without involving an agent. Images are attached (SVG is rendered to PNG, original attached too), Markdown is rendered (with its local images), code is shown highlighted, and long or binary files are attached. Paths may be relative to the thread's agent directory, and they autocomplete. Only paths under `workspaceRoots` or an agent's directory are allowed; the relay's data directory is always refused. |

**Talking.** In an agent thread, `@Bot fix the failing test`. The message gets 👀 once it is typed into the agent, and ✅ when the agent finishes that turn. A message sent while the agent is still working joins the current turn (Claude reads it at its next step), so its ✅ comes with that turn's end. Mentioning the bot where there is no agent gets a short hint on how to start one. Replying to an agent's message also counts as addressing it. Text starting with `/` goes to the agent as a slash command (`@Bot /compact`). Attachments are saved locally and their paths appended to the prompt, so agents can read images and files you send.

**Output.**
- Replies are converted for Discord. Long text is split without breaking code blocks (a split block is closed and reopened with its language), and pipe tables become aligned monospace blocks. Very long replies are sent as a preview plus the full text as `reply.md`.
- An agent can send you a file or image by writing `![caption](/abs/path.png)`. The relay uploads it (SVG as a rendered PNG, since Discord cannot preview SVG), and the agents are told about this convention.
- Tool calls appear as one small, continuously edited activity message instead of a message per call.
- While an agent works, the thread shows "typing…".
- Prompts you type directly in the terminal are echoed too.

**Permission prompts and questions.** When an agent stops on a dialog, the relay posts the terminal excerpt with one button per option and pings you. Buttons re-check that the menu is still open before pressing anything. While a menu is open, chat messages are refused rather than typed into it. Otherwise text such as "1 more thing" would select option 1.

## Collaboration

A thread is a *room*. It can hold several agents, each with a handle (`claude`, `codex`, `reviewer`, …):

- `@Bot codex: review the diff` or `@Bot @codex …` addresses one agent; `all: …` addresses every running agent. Otherwise the message goes to the agent you replied to, or to the room default.
- An agent hands work to another by **starting its reply with `@handle`**. The relay posts the reply as usual and also delivers it to that agent as `[from @claude] …`. Long hand-offs are written to a file and the agent is pointed at it.
- Hand-offs are capped at `maxAgentTurns` in a row; any human message resets the count.
- Each agent is told its handle and these conventions in its system prompt. Codex has no system-prompt flag, so it gets them with its first message.

Separate threads are independent rooms, so you can run any number of agents in parallel.

## Agents

| Agent | Status | How the relay follows it |
| --- | --- | --- |
| Claude Code | tested (2.1.x) | `--settings` hooks: SessionStart / UserPromptSubmit / Stop / Notification; transcript `~/.claude/projects/…/<session>.jsonl` |
| Codex CLI | **untested** | rollout discovered under `~/.codex/sessions` by cwd and launch time; turns from `task_started` / `task_complete`; approvals by watching the screen |

### Adding an agent

Implement `AgentAdapter` (`src/agents/types.ts`) and register it in `src/agents/index.ts`:

- `launch()`: argv, plus any generated files (e.g. a hooks settings file). It receives a ready-made `hookCommand` that appends the hook payload to the agent's event log.
- `parseHook()`: maps native hook payloads to `session | turn-start | turn-end | attention`.
- `parseTranscript()`: maps native transcript records to `text | tool | prompt | error | question | turn-*`.
- Optional: `discover()` (find the transcript without hooks) and `listSessions()` (for `resume` autocomplete).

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
  format/              Markdown → Discord (splitting, tables, file links, uploads)
  discord/             bot (commands, messages, buttons), rooms, routing, webhooks, panels
test/                  unit tests (node:test)
scripts/smoke.ts       end-to-end run against a real agent in tmux, no Discord
```

```bash
npm run check   # typecheck
npm test        # unit tests
npm run smoke   # real Claude (haiku) in tmux: reply, permission prompt, /clear, exit
```

## Security notes

- Only `allowedUsers` can drive agents, but anyone who can read the thread sees the output. Use a private server or channel.
- Agents run with your user's permissions. The `mode` you choose (e.g. `bypassPermissions`) is the only guard on what they do.
- The token lives in `token` (mode 600) or `$DISCORD_TOKEN`; nothing secret is written to the repo. Neither `/file` nor `![](path)` embeds will upload anything from the relay's data directory.
