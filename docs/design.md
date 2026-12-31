# Design

This document follows the code: where building it showed something to be different, the text says what is true now.

Interfaces are written in Rust-like notation because `enum` and `trait` say what is meant most
directly. The code stays TypeScript.

Evidence marks: **[T]** tested in a throwaway session (mostly one run each), **[D]** documented by
the vendor. Versions tested: Claude Code
2.1.358, Codex 0.180.0, Agy 1.6.4.

## 1. Goals

In this order:

1. **Reliable conversation.** A message is delivered once, or the relay says that it does not know.
2. **Correct features.**
3. **Display.**

Rules that follow from them:

- Messages enter and events leave through interfaces the vendor offers for that. No pasting, no
  reading the screen, no fixed sleeps, no matching a message by its text.
- Everything specific to one CLI lives in that CLI's backend.
- A person in Discord and a person at the terminal are equals. There is no ranking among allowed
  Discord users either.

Not goals: our own terminal UI, a shared terminal for Agy, exactly-once delivery across a crash.

## 2. How each CLI runs

| | Process kept in tmux | How the relay talks to it | A person at the terminal |
|---|---|---|---|
| Claude | the native TUI | a small mod (plugin) inside the TUI | any time, shares the session |
| Codex | a small host process running `codex app-server`, plus the native TUI attached to it | the host's journal; the host uses the app-server's Unix socket | any time, shares the session |
| Agy | a small host process running `agy acp` | the host's journal | borrowed: stop, use, give back (section 7) |

tmux only keeps processes alive and lets a person attach. The relay's logic never types into it or
reads it.

Why this shape:

- **Claude.** `$.prompt.submit` puts a prompt into a running TUI and resolves when it enters the
  session. A half-typed draft is left alone, and a message written before the CLI started was still
  delivered. [T]
- **Codex.** The TUI attaches with `codex --remote unix://… resume <thread>`. Messages and approvals
  reach both sides, and killing the TUI does not disturb the turn. [T]
- **Agy.** There is no official way into a running TUI, so ACP owns the session.

## 3. Layers

```
discord/    threads, buttons, reactions, commands
tools/      MCP tools offered to agents, one file each
core/       input queue, session state, permissions, store
backends/   claude/  codex/  agy/  fake/
host/       processes, locks, journals
```

- A layer uses only the layers below it. `core/` knows nothing about Discord or any vendor.
- Outside `backends/`, no code asks which CLI it is dealing with. Differences are declared as
  capabilities. A test searches for vendor names and fails when one leaks.
- An agent started by `spawn_subagent` is a normal session without a thread. It uses the same
  backend code; there is no second implementation.

## 4. The backend interface

```rust
trait Backend {
    fn caps(&self) -> Caps;
    fn launch(&self, spec: LaunchSpec) -> Result<Session>;   // spec.start says how
    fn reattach(&self, run: RunRef) -> Result<Session>;      // after a relay restart
    fn ask(&self, spec: AskSpec, question: &str) -> Result<Answer>;   // side question, to a copy
    fn models(&self) -> Vec<Model>;
    fn untested_version(&self) -> Option<String>;
}

trait Session {
    fn submit(&self, input: &Input, when: When) -> Result<()>;   // Err: certainly not handed over
    fn recall(&self, input: InputId) -> Result<bool>;            // only where the CLI's side can hold a steered input
    fn interrupt(&self, turn: TurnId, first: Option<InputId>) -> Result<()>;   // first: go on with this held input
    fn answer(&self, request: RequestId, answer: Answer) -> Result<()>;
    fn lookup(&self, input: InputId) -> Lookup;
    fn set_effort(&self, effort: &str) -> Result<()>;       // live, without restarting
    fn context(&self) -> Result<ContextReport>;
    fn stop(&self) -> Result<()>;                            // returns once the process is gone
    fn events(&self, after: Cursor) -> Stream<(Cursor, Event)>;
}

enum Start  { New, Resume(SessionId), Fork(SessionId, Option<Point>) }
enum When   { NewTurn, Steer }          // Steer: during the running turn, interrupts nothing
enum Lookup { Read(TurnId), Absent, Pending, Unknown }   // Pending: an event will tell

struct Caps {
    remote_approval: bool,   // Discord can answer permission prompts
    terminal: Shared | Borrowed,
}
```

| Capability | Claude | Codex | Agy |
|---|---|---|---|
| `remote_approval` | yes, through the settings-file hook (8.1) | yes | yes |
| `terminal` | shared | shared | borrowed |

A `RunRef` names one process: its directory (journals, settings, sockets), the agent's lock and the tmux
session. It is stored before the process is started, so a relay that dies in between finds the process again.

**Forks.** A copied conversation reads as if the agent were the original: its unfinished work, its background tasks,
the approvals it got. So a fork is told what it is (`forkNote`), in the CLI's own channels for instructions and never
as a message that somebody could have typed: in its system prompt, which is what survives compactions, and, where a CLI
keeps the original's until then, once more at the end of the copy (`LaunchSpec.note`). A message would not
survive, and a change at the head alone would come too late. `/fork native:true` tells it nothing.

An agent can fork itself, too: `fork: true` in `spawn_agent` and `spawn_subagent`. The copy is made in the middle of the
turn that calls the tool and contains that turn up to the call. [T] The call returns only once the copy is made, so what
the original says afterwards is never in it. As the copy also contains the request to start forks, its note says that it
has one task and that all else is up to the original. CLI, model, effort, system prompt and MCP servers are taken over
and cannot be chosen: a role belongs in the task. The directory can be chosen. [T] The cached conversation:

- Claude reuses it, also with another directory or tool list: the system prompt is sent as recorded. [T]
- Codex reuses it only sometimes, whatever the parameters are: the copy has a cache key of its own. [T: 4 of 13] Only
  `ephemeral` forks reuse it every time, and those cannot be resumed.
- Agy does not reuse it, not even with the same parameters: the first request of a fork is read anew. [T: of 27 forks, 4
  had a part of it, none all] Resuming a session in a new process reuses it, so it is the new conversation that costs it.

Model and effort of a new agent are settled when it is created (`discord/defaults.ts`): what was typed, else the default of
the person (`/prefs`), else that of the relay (`defaults` in `config.json`). They are kept on its record, so everybody sees
what it runs with and a later default changes no agent. A default effort belongs to a model; where the model does not have
that level, it is the next lower one. An agent that another one starts takes over the model of its parent on the same CLI,
and its effort on the same model; for the rest it gets the defaults of the person behind the parent.

The mode is chosen at `/new`. Model and effort can be changed with `/config` at any time; the running turn is not
affected, and no process is restarted. Codex takes them with `turn/start`, Agy as options of the session. Claude's own
`/model` and `/effort` would also change the default of every new session on the machine, so the mod names them in each
request instead (`turn.step`), and only where the session's own setting would have been used: a later choice at the
terminal and a fallback of the engine stay as they are. [T] A process that was started by an older relay may not know
how; then the change waits for its next start. All changes are kept on the record for later processes and forks.

### Events

One ordered stream per session. The relay stores the cursor of the last event it handled, in the same write
as the effects of that event. What has to be shown goes into a stored outbox in that write, too, and leaves
it once it was shown. So Discord being slow or down never delays an agent, and nothing is lost.

```rust
enum Event {
    Ready { session: SessionId },
    InputTaken { input: InputId },                   // from now on it cannot be taken back
    InputRead { input: InputId, turn: TurnId },
    InputRecalled { input: InputId },
    InputReturned { input: InputId },                // proven not delivered: back to the queue
    InputRejected { input: InputId, reason: String },
    TerminalInput { text: String, from: Option<String> },   // typed in the TUI, or sent by another session
    TurnStart { turn: TurnId },
    TurnEnd { turn: TurnId, outcome: Answered | Interrupted | Error, background: Option<u32> },
    StillRunning { command: String },  // left behind by an interrupted turn
    Text { .. }, Tool { id: Option<Id>, .. }, ToolEnded { id: Option<Id> },   // without an id: all calls have ended
    Request { id: RequestId, kind: Question | Approval | Plan, .. },
    RequestClosed { id: RequestId, by: Terminal | Relay | Gone },
    Subagent { .. }, Compacting, Compacted { .. }, Warning { text: String },
    Menu { what: Option<String> },     // the CLI waits at a menu of its own (section 6)
    Detached { reason: String },       // the process lives, but our link into it is lost
    Exited { code: Option<i32> },
}
```

A backend sends only what the vendor reports. When a fact is missing, the event is missing or says
"unknown". A backend never fills the gap with a guess.

## 5. Input: from Discord to the agent

### 5.1 One queue per session

Everything the relay sends goes through one stored FIFO queue: messages from people and agents, the
first task, subagent answers and watch notices. The first task is simply the first item.

```rust
struct Input { id: InputId, origin: Origin, text: String, files: Vec<Path>, state: State }

enum Origin { Person(UserId), Agent(AgentId), Owner(AgentId), Subagent(Id), Watch(AgentId) }

enum State {
    Queued,
    Sending { held: bool },         // held: at the CLI's side, but not handed over yet
    Read { turn: TurnId },
    Done,
    Interrupted { turn: TurnId },   // read, but its turn was cut short; never sent again
    Recalled,
    Failed { reason: String },      // certainly not delivered
    Unknown,                        // may or may not have been delivered
}
```

```
Queued ──> Sending ──> Read ──> Done
  │           │          └────> Interrupted
  │           ├──> Queued      proven not delivered
  │           ├──> Failed      refused by the CLI
  │           └──> Unknown     cannot be proven either way
  ├──> Recalled            also from Sending, while held
  └──> Failed                  e.g. the sender is no longer allowed
```

### 5.2 Rules

1. **Store, then send.** `Sending` is on disk before the backend is called.
2. **In order.** Nothing overtakes an input that is being handed over or whose fate is unknown. Inputs that the
   CLI's side holds are not handed over yet, so there may be several; it hands them all over at the same step.
3. **Only the vendor's receipt means read.** Not a timeout, not similar text, not a busy screen.
4. **All origins are treated alike.** An input sent during a turn is read in it: by Claude and Agy after the
   running tools, by Codex at once, while its command goes on. [T] Nothing cuts a tool short. Only a private
   subagent gets one message per turn, so that each has an answer.
5. **An unknown input stops the queue.** The thread shows it with three buttons: *It arrived*,
   *Send again*, *Drop*. If an agent sent it, that agent is told once.
6. **A stopped or starting agent still accepts messages.** They wait in the queue.
7. **Recall** works while an input is `Queued`, and with Claude and Agy also while it is held for the running
   step (sections 8.1 and 8.3), so until the agent reads it.
8. **Hurry** (⏩) ends the running turn as `/interrupt` does and goes on with the chosen input; the others keep
   their order. It is possible while the input could be recalled and a turn is running. The command names the turn
   and the input: if that turn has ended meanwhile, the next one is not interrupted, and if the input was read or
   recalled meanwhile, nothing happens.
9. Permission to post is checked when a message arrives and again just before it is sent.

What the thread shows: ⏳ with ↩️ as long as it can be recalled, and ⏩ during a turn, 📬 handed over, 👀 read, ✅ done, ⏹️ interrupted, 🗑️ recalled, ❌ failed,
❓ unknown.

Discord takes one request for each emoji and lets only a few through, so a change is visible while it happens
(`discord/reactions.ts`):

- What an idle agent should read at once has no emoji until it is read, or until 3 s have passed. The same goes for 📬.
- Buttons that do nothing any more go first, then the new state comes, then the old one goes.
- Nothing waits for emojis. The state is looked at before every request, so what is out of date is skipped, and the
  messages whose emojis are still being changed are stored for the time after a restart.

### 5.3 Receipts

| | Our ID travels as | Read when | Lookup after a crash |
|---|---|---|---|
| Claude | the mod's call for that input | `$.prompt.submit` resolves [T] | the mod's journal, then a prompt of plugin origin in the history that is newer than the hand-over [T] |
| Codex | `clientUserMessageId` | the `userMessage` item carries our ID; the RPC reply alone is not proof [T] | the thread history has the ID [T] |
| Agy | a prompt is open one at a time; a message for the running turn by its text | a prompt: the first thought, text or tool call after it; a message for the turn: Agy repeats it (`user_message_chunk`) [T] | `Unknown` if it was taken and no receipt came |

After a crash several inputs can be in doubt, those that were handed over together. One that was only held is not:
nothing in the journal says that it was taken, so it goes back to the queue. For Claude the prompts of ours in the
history are matched with the inputs by their order: it writes one row for each, in the order of the hand-over. [T]

### 5.4 Who is speaking

| Origin | Claude | Codex, Agy |
|---|---|---|
| Person | `asUser: true`, the plain text | the plain text |
| Agent, owner, subagent, watch | not `asUser`, in the `<agent-message>` envelope | in the envelope |

In Claude's auto mode this decides what counts as the user's permission. Tested with a rule that
forbids a deletion unless the user asks for it: [T]

| Message | Counts as the user's permission |
|---|---|
| typed at the terminal, idle or busy | yes |
| from Discord, idle | yes |
| from Discord, during a turn | **no** |
| from another agent | no |

The third row is a vendor limit (`wait: false` "speaks for no person") and we do not work around it.
The agent reads the message, but a dangerous action may still be blocked. It then asks at the end of
its turn, and the reply counts.

## 6. Interrupt, answers and the terminal

`/interrupt`, answers, stop and restart are control actions. They never wait in the queue.

**Interrupt** ends the running turn and the command it waits for. The queue then goes on with its next input;
if it is empty, the agent waits. An input that was read is marked `Interrupted` and not sent again. One
that was `Sending` is looked up first. To cancel later messages too, recall them or use `/stop`.

What the CLIs do with a running command by themselves differs, so each backend adds what is missing: [T]

| | An interrupt by itself | What the relay does |
|---|---|---|
| Claude | Esc ends the command; `$.turn.abort`, the call for mods, moves it to the background | stops exactly the commands that this abort has moved (`TaskStop`) |
| Codex | leaves every command running, also with Esc in the TUI | ends the one the agent waits for (`thread/backgroundTerminals/terminate`) |
| Agy | ends it, and also everything the agent has in the background | nothing; Agy offers no finer call |

Commands that the agent put in the background on purpose go on in Claude and Codex. The thread names a command that
is still running after the interrupt, if it could not be ended or if Codex runs it in the background.

**Questions** appear in the TUI and in Discord together, and the first answer wins. The other side's
prompt closes, and a late answer is ignored. [T on Claude, both directions] Requests die with the
process, so their buttons expire then.

Not every menu is a request. What can be answered where:

| Menu | Claude | Codex | Agy |
|---|---|---|---|
| Question from the agent (1/2/3, free text) | both [T] | an ordinary message; in Plan mode both [T] | Discord [T] |
| Permission prompt | both [T] | both [T] | Discord [T] |
| Plan approval | both [T] | does not exist; reply in words | reply in words [T] |
| The CLI's own menus: login, folder trust, usage limit, `/model` | terminal or `/keys` | terminal or `/keys` | terminal |

The last row never reaches the relay as a request. The relay must still not leave a person guessing:
when the CLI reports that it waits for a person, or an input stays `Sending` for 60 s with no turn
running, the thread says so once and points to `/screen`. The input keeps its state; nothing is sent
again.

**Terminal input** does not go through the queue. The backend reports it and the thread shows it as
"🖥️ from the terminal". Because there is only one session, nothing has to be merged: whichever input
arrives first is handled first.

`/screen` and `/keys` stay as manual tools for a person, for example to answer a dialog from a phone.
No relay logic depends on them. They do not apply to Agy.

What everybody in a thread can see names no paths, tmux sessions or session ids of the machine, apart from what the
agent itself says and does. Errors and warnings from programs are cleaned of them (`discreet`), the log has them in
full, and the command that opens a stopped Agy agent in a terminal is shown to the owner only, behind a button.

## 7. Agy's borrowed terminal

1. `/stop` stops ACP. The thread shows a command to copy.
2. The command opens the native `agy` on the same session.
3. The person quits it and uses `/resume`. ACP loads the session again, and the relay sets model,
   effort and mode again because loading resets them. [T]

Discord messages wait meanwhile, by the ordinary rule for a stopped agent.

Two writers on one session lose messages [T], so whatever opens a session, for all three CLIs, holds an
exclusive kernel lock (`flock`). An agent has exactly one session, so there is one lock per agent.

The lock belongs to a small **keeper** process that runs the CLI as its child: [T]

- The CLI does not inherit the lock, so commands it leaves running cannot keep it.
- If the keeper is killed, the kernel kills the CLI (parent-death signal). The lock is therefore never free
  while the CLI still writes.
- The keeper writes the CLI's exit code to the run's journal. If even the keeper was killed, the free lock
  tells the relay that the run is over.

The command in step 2 runs `agy` under the same keeper. While it is open, `/resume` refuses and says so. The
relay sees who holds the lock in `/proc/locks`; it never takes the lock to test it. That table is read in pieces
and can miss a held lock while others on the machine come and go [T], so whether a run still lives is told by its
keeper having the lock file open (`/proc/<pid>/fd`).

What was said at the terminal is not copied to Discord. Agy itself remembers it.

## 8. Backends

### 8.1 Claude

- `claude` runs in tmux with `--plugin-dir` pointing at the relay's mod.
- The mod starts one bridge child. Two append-only files per launch connect it to the relay:
  `commands` (relay writes) and `events` (mod writes). There is no socket and no daemon, so a relay
  restart loses nothing: it reads on from its stored cursor.
- The mod writes `taken <id>` before it submits and `read <id>` when the submission resolves. After a
  reload it skips every taken input. Taken but not read means: look it up.
- **Messages during a turn.** `$.prompt.submit` with `wait: false` puts a message into Claude's own queue, where
  nobody can take it back, and resolves when Claude reads it, which may be minutes later. So the mod holds the
  message until all tool calls of the running step have ended (`tool.call`), and hands it over while the results
  still wait: it is read at the same step as without the delay. [T: 21 of 21, the results waited 2 to 220 ms] The
  engine refuses a submission inside such a hook, so a loop beside it submits. If the turn ends first, the message
  starts a new one; several start one together, in order. [T] Nothing is handed over to a turn that is being
  interrupted. The guard hides calls that need a person's approval; when one waits, the message is handed over
  at once. A mod that hears a tool's calls turns off some extras of that tool, such as moving a slow web search to
  the background.
- If the mod stops while Claude lives, the bridge writes `Detached`. The queue stops and the thread is
  told. Claude Code unloads mods that crash three times. [D]
- The mod is copied into the run's directory at launch, so an update of the relay does not change a mod that
  is loaded.
- **Questions, permission prompts and plans** come through the `PermissionRequest` hook in the settings file
  that the relay passes with `--settings`. [T] The hook waits for the relay's answer while the terminal shows
  its own dialog; the first answer wins. Claude Code does not end the hook when the terminal answers, so it
  watches the session state in the journal and ends itself.
- The mod does not take part in that. The built-in guard on our Team account skips a mod's hooks on
  permission requests, on `session.append` and on `classic.Stop`, and tells the model so; and it does not let a
  mod pass on a tool call that is not allowed yet. [T] The mod registers none of these hooks. A `Stop` hook in
  the settings file counts what still runs in the background when a turn ends.
- The guard also refuses whatever a mod sends to a process if the text names Claude's settings files, even when the agent
  only talks about them. [T] The `Stop` hook gets the final answer from Claude Code itself and adds it to the journal
  if it is missing there. For other texts the mod reports that something could not be shown.
- **Compactions** come through `PreCompact` and `PostCompact` in the settings file. The same guard passes over the
  mod's `session.compact` hook, for `/compact` as well as for automatic ones. [T] A cancelled compaction has no
  `PostCompact` [T]; its line is closed when the turn or the process ends.
- Tool calls are reported from the finished model step (`turn.step`). `tool.call` fires for every tool [T], but the
  guard hides it from the mod as long as a person has to approve the call. It also refuses to pass on the report of
  a call that is not allowed yet, such as the second of two side by side. [T] The mod offers such a report again
  when a call has ended, so the thread shows that step late, but shows it.
- **Slash commands** run through `$.command.run`. [T] They have no turn, so the mod reports one for them.
  Only what a command returns as text reaches the thread; `/context`, for example, draws only in the terminal,
  and the relay has its own context report.
- The interactive CLI ignores `--resume-session-at`, so a fork at a point is made by one short turn in print
  mode. [T] It leaves a marker message in the fork.
- **Instructions.** The system prompt is recorded with the first request and sent as recorded until the conversation
  is compacted; `--append-system-prompt-file` at a later launch, or for a fork, has no effect before that. [T] What a fork
  or a side question has to know at once is added to its first prompt by a `UserPromptSubmit` hook. The cached
  conversation before it stays valid. [T]
- A fork is saved with its first message. If it is stopped before that, it is made again from the original. [T]

### 8.2 Codex

- One app-server per agent on its own socket, never the machine's shared daemon. The keeper of section 7 is
  also its client: this **host** carries out the relay's commands and writes what happens to the journal, with
  the same two files as Claude. A relay restart therefore needs no comparison with the thread's history.
  Its tmux session has one window for the host and one for the TUI. Quitting the TUI does not stop the agent;
  the window offers to open it again.
- The host uses `turn/steer` during a turn and `turn/start` otherwise. `turn/start` during a turn silently
  steers [T], which does no harm: the receipt names the turn.
- An accepted input can still be lost when its turn is interrupted. [T] If a turn ends and our input was not
  seen in the conversation, the host reports `InputReturned`, or `InputRejected` if the turn failed.
- A fork keeps the instructions of its original until it is compacted. [T] So the host adds what a fork has to know
  with `thread/inject_items`, as a developer message at the end, which starts no turn; `/ask` does the same. [T]
- After a crash, the history of the thread is read through a short-lived app-server of its own. [T]
- A thread is saved with its first message, or when it is named. The host names it at once, so that an unused
  agent can be resumed. [T]
- **Questions.** Outside Plan mode Codex asks with an ordinary message and does not wait; the answer is an
  ordinary message, too. [T] The feature that would change this is marked as under development and did not
  change it in a test. Blocking questions, which Plan mode has, get buttons.
- `plan` is the read-only sandbox, and `trusted` runs without a sandbox. Neither asks for approval,
  and there is no plan to approve: the person replies in words. Approvals can still arise if a person changes
  the mode in the TUI, and are then answered on either side.
- **Slash commands:** only `/compact` works from Discord; every other slash command works only in the TUI, because the
  app-server has no general call for them. Legacy `model:effort` names are
  split automatically when opening or asking a thread.
- `app-server` is labelled experimental. We use only calls that its stable schema has, with one exception: ending
  the command of an interrupted turn. It has a connection of its own (`endCommands`), and if it fails, the thread is
  told that the command still runs. Codex does not say which command the agent waits for; `codex/commands.ts` works
  it out from the order of what Codex reports.

### 8.3 Agy

- The keeper is also the host, as for Codex: it runs `agy acp --process-per-session` and uses the same two
  journal files, so a relay restart does not touch it.
- **The end of a turn.** Agy answers a prompt when the whole turn is over, and it keeps the turn open for
  background commands and subagents. [T] So a message is posted when Agy reports the usage after it, not when
  the turn ends. Only a daemon outlives it; what the agent says when a daemon wakes it
  up is posted, too.
- **Messages during a turn.** ACP's own steering gives no receipt and cannot be undone. Instead the host offers
  them in a file (`agy/offer.ts`), and a `PreInvocation` hook, which Agy runs before every call of the model, takes
  them from there and returns them as `userMessage` steps. Agy puts them into the conversation as the user's words
  and repeats them on ACP, which is the receipt. [T: 24 of 24 in order and once, also in the history] Whoever renames
  the file first has got it, the hook or the host, so a message is either recalled or read.
  - If the turn is interrupted while the hook runs, Agy drops the messages and does not repeat them. [T: in 74
    interrupts the repetition and the history agreed, and it always came before the end of the turn] So what was
    taken but not repeated when the turn ends begins the next one.
  - If Agy dies in these milliseconds, the message may be in the history or not. [T: 2 of 15 were, unreported]
    The hook writes `taken` before it answers, so such an input is `Unknown`.
  - The file names the session. Subagents, and an `agy` that the agent itself starts, run the same hook and get
    nothing. As long as nothing is offered, the hook is one test in the shell.
  - While the root loop has stopped to wait for background commands or subagents (`Stop` hook with
    `fullyIdle: false`), `PreInvocation` will not run until that background work finishes. The `Stop` hook
    notifies the host (`paused.<session>.json`), which hands the next non-slash message straight to ACP via
    `session/prompt`. Agy closes the previous prompt cleanly (`end_turn`), answers at once, and keeps the
    background work running. [T]
  - Agy knows slash commands only as prompts, and concurrent slash commands wait for the open prompt to finish,
    so one still waits for a turn of its own, and later messages behind it. [T]
- It advertises form elicitation, which turns `ask_question` into a request that can be answered. [T]
- **Plans.** There is no request to approve a plan. Agy writes it to a file and asks for a reply in words; the
  relay posts the text of that file. [T]
- Model, effort and mode are set after every start. The relay's instructions are accepted for existing sessions
  as well. [T]
- **Hooks** also fire under ACP. [T] They report the start and end of subagents, which ACP does not, they
  guard Agy's native `send_message`, and they hand over messages during a turn. Agy reads hooks only from the workspace or from a file that all its sessions
  share, so the relay adds an entry of its own to `~/.gemini/config/hooks.json`. It ends
  at once in sessions that the relay did not start. What a subagent does in between is not shown.
- `/context` shows the tokens in use and the size of the window. The automatic compaction limit is not
  shown: only the TUI's screen has it.

## 9. MCP tools

Every call has an ID and travels through two append-only files in the run's directory: calls and replies.
After a restart the relay carries out the calls that have no reply yet. That repeats nothing, because every
effect carries the ID of its call: the message, the new agent, the watch. An error means that nothing
happened. If the relay does not answer in time, the tool says that the outcome is unknown and what to check.

| Tool | Success means | Afterwards |
|---|---|---|
| `list_agents` | a snapshot: name, ID, CLI, state, queue length, directory | nothing |
| `send_message` | stored in the target's queue; **not** that it was read | one notice if it becomes `Failed` or `Unknown` |
| `spawn_agent` | the process started and the task is queued (a fork: its copy is made) | one notice if the task fails or is unknown |
| `watch_agent` | the watch is stored; returns the current state | at most one notice; survives a relay restart |
| `spawn_subagent` | created (a fork: its copy is made); returns its ID | exactly one answer per message sent to it |
| `stop_agent` | the target's process is gone; for oneself, it stops after this turn | its queue is kept |
| `todo_add`, `todo_update` | stored in the agent's own list; the thread shows one line | nothing; the relay never reminds |
| `todo_list` | a snapshot: one line each, or one entry with its note | nothing |

- `send_message` to a stopped agent succeeds and says that the message waits for a restart.
- A watch notice gives way to everything else. It is posted only while the watcher is idle and nothing waits for it.
  Until then the watch stays, so what it would say is worked out anew: if the watched agent works again, the watch
  goes on; if it has written to the watcher or a person closed its thread, the watch ends without a word. If its thread
  closes by itself, the watcher is told at once: there is nothing left to look at later. `watch_agent`
  starts nothing if a message from that agent is still unread.
- An agent may stop or watch only what it spawned. Its permission profile (`plan` or `trusted`) is the
  upper limit for what it starts. `spawn_agent` stays tied to an explicit request by a person.
- **Rate limit.** At the limit, `send_message` is refused and says when to retry. If the messages waited in the
  recipient's queue instead, they would hold up people behind them. Subagent answers and watch notices are exempt; they are bounded already.
- A subagent is an agent with an owner and without a thread. It has a process only while it has something to
  do; the next message resumes it. Its messages are never steered into a running turn, so that each gets an
  answer of its own: the last words of its turn, once nothing it started is still running.
- Its questions are answered automatically: nobody is there, decide and say so. For the same reason an input
  that would be `Unknown` becomes `Failed` there, and the owner is told.
- The todo list (`core/todo.ts`) holds what a person put off, not the steps of the running task; CLIs have their own
  lists for those. An agent sees only its own. `todo_list` leaves the notes out, so that a long list does not fill the
  context. An entry keeps the message that the agent was working on when it added it. Entries are never deleted, only
  set to `done` or `dropped`; the latest 100 of those are kept. A fork starts with an empty list.
- A subagent has no relay tools, the profile of its owner and a time limit per run. `spawn_subagent` therefore
  needs no permission prompt of its own.

## 10. Failures

| What fails | What happens |
|---|---|
| Relay restarts | processes keep running; events are read on from the stored cursor |
| Relay dies while `Sending` | the receipt is in the journal or history, or the input is looked up |
| Relay dies while posting to Discord | parts that are in the thread already are skipped, the rest is posted; if unclear, post again. For display, a repeat is better than a gap |
| CLI dies | `Exited`; running inputs become `Interrupted`; a `Sending` one is looked up once the lock is free |
| The connection to Codex is lost | no refusal of the input that was being sent; the host ends the app-server, and it goes on as above |
| The event stream cannot be read | the agent counts as out of reach and gets nothing new; `/restart` and `/stop` open the run again, end it, read what it still reported and settle its inputs. A subagent is stopped at once |
| CLI is slow to start | inputs stay queued; one notice after 60 s; nothing is sent again |
| CLI updates itself | a notice when the version is not one we tested |
| Dialog open at the terminal | the input stays `Sending`, with one notice (section 6); the receipt comes once it is closed |

State is one JSON file per agent, replaced atomically, with one writer. A database can come later if
this proves too slow.

## 11. Files

`discord/relay.ts` is the connection to Discord: it registers the commands, watches `config.json` and passes events
on. `discord/service.ts` owns everything about the agents.

`state.json` holds what is not about an agent: allowed peers and personal defaults. Each agent has a directory,
`fleet/<id>/`:

| File | Written by |
|---|---|
| `agent.json` | `core/`: queue, session, process, todos, what is still to be shown |
| `thread.json` | `discord/`: thread, manager, avatar, recent messages, fork points |
| `directory.json` | `discord/`: whom native messages may reach |
| `lock`, `runs/<id>/` | `host/` and the backend |
| `steps/`, `messages/` | `discord/`: what the buttons under folded tool calls, folded messages and pictures open |

The files of an earlier run are deleted when the next one starts, the whole directory when the agent is closed. What
`/resume` needs to open it again is kept in `archive.jsonl`: its thread, settings, todos and the id of its conversation.
Received attachments go to `inbox/<thread id>/`. Conversations mention their paths, so they stay.

## 12. Tests

- One contract suite runs against every backend: idle, busy, interrupt, question, kill at each state
  change, relay restart, resume, second writer refused. For Claude, Codex and Agy it runs against stand-ins of the
  binaries, and by hand against the real CLIs.
- A `fake` backend with scripted delays and crashes tests `core/`, `tools/` and `discord/` without any CLI.
- The files `*.real.ts` use the real CLIs with their cheapest models. We run them by hand before accepting a new
  CLI version (`TESTED` in each backend).
