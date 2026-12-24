# Display improvements for the rewritten relay

Improvements on top of the rewrite ([design](design.md)). 1 and 3 are accepted and to be built; 2 is postponed;
4 is open.
Numbers are starting points and should be settings or constants that are easy to change.

Two rules apply to all of them: folding hides text only in Discord, never from an agent, and whatever is
folded can be opened in place, without a file download.

### 1. Messages between agents are folded (accepted)

Today a message is shown in full in both threads, as up to four Discord messages each time: 📤 at the sender
and 📨 at the receiver. Long handovers push the conversation with people off the screen.

- Up to about 300 characters and 4 lines: shown as it is.
- Longer: one message with the direction, a one-line title and the length, and a **Show message** button that
  opens the full text for the person who pressed it, in pages.

      📤 to **reviewer** · Fixes reviewed; two small things left · 1,240 characters   [Show message]

- The title is the `summary` argument of `send_message`. The tool already offers it, but the new code ignores
  it. Without one, the first line of the message is used, shortened.
- The state reactions (⏳ 👀 ✅) and ↩️ stay on the folded message. A failed delivery is never folded.
- The full text is kept in a file of the agent, like the steps of tool calls, so the button works after a restart.
- What a person writes and what an agent answers to people is not folded.

### 2. A mention when a long turn is over (postponed: how to configure it is not settled)

Only questions, permission prompts and plans mention a person now. Whoever gave an agent work and left has to
come back and look. If a turn took longer than about 3 minutes, end it with one line that mentions the person
whose message it handled:

    ✅ done · 14 steps · 6m 20s · @person

Short turns stay as they are. A setting in `/prefs` turns it off.

### 3. Open questions do not get lost (accepted)

The message with the buttons scrolls away when people go on talking, while the agent waits. After about 10
minutes, post one short reminder with a link to it, once per question. `/status` for the whole server lists the
agents that wait for a person first, with the same link.

### 4. Tables that fit a phone (open)

Tables become monospace blocks, which wrap and become unreadable on a phone when they are wide. If a table is
wider than about 45 columns, show each row as a short list ("**first cell**", then "header: value") instead.
