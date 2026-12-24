# Display improvements for the rewritten relay

Improvements on top of the rewrite ([design](design.md)). 1, 3 and 4 are built; 2 is postponed.
Numbers are starting points and should be settings or constants that are easy to change.

Two rules apply to all of them: folding hides text only in Discord, never from an agent, and whatever is
folded can be opened in place, without a file download.

### 1. Messages between agents are folded (built)

A message used to be shown in full in both threads, as up to four Discord messages each time: 📤 at the sender
and 📨 at the receiver. Long handovers pushed the conversation with people off the screen.

- Up to 300 characters and 4 lines: shown as it is.
- Longer: one message with the direction, a one-line title and the length, and a **Show message** button that
  opens the full text for the person who pressed it, in pages.

      📤 to **reviewer** · Fixes reviewed; two small things left · 1,240 characters   [Show message]

  At the receiver the direction is the name the message is posted under (`📨 builder`), as before.
- The title is the `summary` argument of `send_message`. Without one, the first line of the message is used,
  shortened. The receiving agent does not get the title, only the text, as before.
- The state reactions (⏳ 👀 ✅) and ↩️ stay on the folded message. The notice of a failed delivery is never folded.
- The full text is kept in a file of the agent (`messages/`), like the steps of tool calls, so the button works
  after a restart. Like them, it is gone once the agent is closed.
- Messages through a CLI's own tool (📨 "a native message") and the task of `spawn_agent` are folded, too.
- An agent that reads the thread with `read_session` gets the whole text.
- What a person writes and what an agent answers to people is not folded.

### 2. A mention when a long turn is over (postponed: how to configure it is not settled)

Only questions, permission prompts and plans mention a person now. Whoever gave an agent work and left has to
come back and look. If a turn took longer than about 3 minutes, end it with one line that mentions the person
whose message it handled:

    ✅ done · 14 steps · 6m 20s · @person

Short turns stay as they are. A setting in `/prefs` turns it off.

### 3. Open questions do not get lost (built)

The message with the buttons scrolls away when people go on talking, while the agent waits.

- After 10 minutes without an answer, one short reminder with a link to it, once per question, permission prompt or
  plan. It mentions the person whom the question mentioned; otherwise nobody would notice it.
- `/status` for the whole server lists the agents that wait for an answer first, with the same link. While the old
  code exists, it answers `/status` in a channel and puts its own agents before those of the new relay.

### 4. Wide tables become images (built)

Tables become monospace blocks, which wrap and become unreadable on a phone when they are wide.

- Up to 45 columns wide: a monospace block, as before.
- Wider: a PNG at the table's place, with a **Show text** button that opens the table as it was written, privately
  and in pages. It uses the same files as folded messages, so it works after a restart, and `read_session` returns
  the text.
- A message can hold text and a picture below it. So the text before a table and its image are one message.
- At most six images per reply; further tables stay blocks. The limit on the length of a reply counts only its text.
- With too many columns, or more than 3200 units tall, the image would be unreadable: the table is attached as
  `table.md` instead, with the same button.
- If the font is missing, drawing fails, or Discord refuses the file, the table is a monospace block.
- After a failed post, an image that has no text above it cannot be recognized in the thread and may be posted twice.

Layout (`format/table.ts`, drawn by `format/picture.ts`):

- 26 units tall text in an image up to 800 units wide, and up to 1000 only if a word would be cut otherwise.
- Lines break at spaces, after a slash within a path, and between CJK characters. A slash that begins a word stays
  with it. Closing punctuation never begins a line. Cells up to 12 columns wide are never broken.
- Columns start at their full width. Width is taken away where it costs the fewest lines.
- The font is Noto Sans Mono CJK SC. A terminal's column count is not its width for all characters: → ≤ “ ” … are as
  wide as a CJK character, and Greek letters come from another font. Such characters are measured once.
- Emoji are drawn in color by the text renderer and put into the SVG as data, because the SVG renderer draws the
  font in one color. The SVG refers to nothing outside.
