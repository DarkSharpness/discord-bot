# discord-agent-relay

Run coding agents (Claude Code, Codex, Antigravity CLI) on your machine and drive them from Discord.

How to use the bot (Chinese): [docs/guide.md](docs/guide.md), or `/help` in Discord. How it works and why: [docs/design.md](docs/design.md), [docs/ux.md](docs/ux.md).

- `/new dir:~/project` starts an agent and opens a **Discord thread** for it: one thread, one agent.
- Mention the bot in the thread to talk to the agent. Replies, tool activity, images, questions and permission prompts come back to the thread.
- Agents can message each other, start new agents and use private subagents on another CLI. The threads show it.
- Agents run in tmux and survive a restart of the relay. Claude's and Codex's own terminals can be used at the same time as Discord: `tmux attach`.

The relay talks to each CLI through an interface that the CLI offers for that: a mod inside Claude Code, Codex's app-server, and ACP for Antigravity. It does not paste into terminals or read their screens. A message is marked as read only when the CLI says so.

## Setup

Requirements: Linux, Node ≥ 24 (it runs the TypeScript sources directly), tmux, and at least one logged-in CLI on `PATH`: `claude`, `codex` or `agy`. The relay posts a notice when it finds a version of a CLI that it was not tested with. Wide tables and formulas in tables are drawn as images if the fonts Noto Sans CJK SC, Noto Sans Mono CJK SC and Noto Color Emoji are installed.

1. **Create a Discord application** at <https://discord.com/developers/applications>. On its **Bot** page copy the token, and enable **Message Content Intent**.
2. **Invite it** with scopes `bot applications.commands` and the permissions View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Create Private Threads, Read Message History, Add Reactions, Attach Files, Embed Links, and Manage Webhooks (optional: gives each agent its own name and avatar).
3. **Configure** (data lives in `~/.local/share/discord-agent-relay`, or `$RELAY_HOME`):

   ```bash
   npm ci
   dir=~/.local/share/discord-agent-relay && mkdir -p -m 700 $dir
   (umask 077; read -rsp 'Bot token: ' t && printf %s "$t" > $dir/token); echo
   cat > $dir/config.json <<'EOF'
   { "allowedUsers": ["YOUR_DISCORD_USER_ID"], "workspaceRoots": ["/home/you"] }
   EOF
   ```

4. **Run**: `npm start` in the foreground, or `scripts/start.sh` for a detached tmux session that restarts the relay when it ends.

## Configuration

The defaults are in [`config.default.json`](config.default.json). `config.json` in the data directory overrides them key by key. At least one of `allowedUsers` and `allowedGuilds` is required. Keys marked with * apply as soon as the file is saved, the others after a restart.

| Key | Default | Meaning |
| --- | --- | --- |
| `allowedUsers` * | `[]` | Discord user ids that may use the bot. |
| `allowedGuilds` * | `[]` | Server ids whose members may all use it, including people who join later. |
| `owners` * | `allowedUsers` | The relay owners, see below. |
| `guilds` | `[]` (all) | Servers to serve. |
| `requireMention` * | `true` | Agents get only messages that mention the bot or reply to it. |
| `workspaceRoots` * | `["~"]` | Where people who are not owners may start agents and look at files. |
| `defaultAgent` | `"claude"` | CLI of `/new` without `agent`. |
| `agents` | claude, codex, agy | Per CLI: `command`, extra `args`, default `mode` (`trusted` or `plan`) and `avatarURL`. |
| `defaults` * | `{}` | Per CLI: `model` of new agents, `effort`, and `efforts` by model, which come before `effort`. People can set their own with `/prefs`. What is set nowhere is left to the CLI. Example: `{"claude": {"model": "opus", "effort": "high", "efforts": {"sonnet": "medium"}}}` |
| `mcps` * | `discord-reader` | Optional MCP servers for `/new mcps`: `command`, `args`, `env`, `description`, `autoApprove`. |
| `showTools` * | `"compact"` | Tool calls: `"compact"` folds them into one line with their steps behind a button, `"full"` shows a line per call, `"off"` hides them. |
| `agentIdentities` | `true` | Post through a webhook under each agent's name. |
| `maxAgentsPerServer` * | `12` | Running agents per server above which `spawn_agent` is refused. |
| `maxSubagents` * | `4` | Private subagents working at the same time, per parent agent. `0` turns them off. |
| `subagentMinutes` * | `600` | Time limit of one run of such a subagent, in minutes (`0` = no limit). |
| `maxAgentTurns` * | `100` | Messages from agents that one agent accepts per window. Above it, the sender is refused. |
| `agentMessageWindowMinutes` * | `10` | That window, sliding. |
| `maxReplyParts` * | `4` | Longer replies become a preview and a file. |
| `maxUploadBytes` * | 10 MiB | Largest file that is uploaded. |
| `autoCloseStoppedMinutes` * | `unattended: 0`, `human: null` | Minutes after a clean stop before a thread auto-closes (`0` = at once, `null` = never; requires `unattended <= human`). Closed threads stay searchable via `discord-reader`. |
| `terminal` | 120×40 | Size of the tmux windows. |

## Security

- Only `allowedUsers` and members of `allowedGuilds` can use the bot. Anyone who can read a thread sees what its agent says.
- **Agents run as your local user.** The default mode `trusted` means auto mode in Claude Code, and no approvals and no sandbox in Codex and Antigravity. `plan` uses the CLIs' own plan modes and Codex's read-only sandbox. The relay adds no isolation of its own.
- Owners may do everything: agents in any directory, `/keys`, `/peers`, forks to other servers, and managing every agent. Whoever starts an agent manages it: restart, stop, close, rename. Others can talk to it, interrupt it, answer its prompts and fork it within the workspace.
- Paths outside the workspace, tmux names and session ids are shown to owners only.
- Servers are isolated from each other, and agents in private channels and threads are hidden from the others. The CLIs' own tools for messages between sessions are guarded, so they cannot get around this. Owners allow exceptions with `/peers`.
- The token lives in `token` (mode 600) or `$DISCORD_TOKEN`. Nothing in the data directory can be shown with `/file` or uploaded by an agent.
- For Antigravity the relay adds an entry, `discord-relay-agents`, to `~/.gemini/config/hooks.json`, because it reads hooks only from there. In sessions that the relay did not start it ends at once.

## Development

```
src/
  main.ts  config.ts   entry point and configuration
  discord/             connection, commands, threads, buttons
  tools/               MCP tools offered to agents, one file each
  core/                input queue, state of an agent, storage
  backends/            claude/  codex/  agy/  and a fake one for tests
  host/                processes, locks, journals, tmux
  format/              Markdown, tables, formulas and images for Discord
```

Each layer uses only those below it, and only `backends/` knows about a particular CLI; tests check both. To add a CLI, implement `Backend` and `Session` of `core/backend.ts`, name it in `backends/index.ts`, and run the contract suite of `test/backends/contract.ts` against it.

```bash
npm run check                         # types
npm test                              # everything without real CLIs
node --test test/backends/codex.real.ts   # by hand, uses the real CLI; RELAY_ONLY=regex runs a part
```
