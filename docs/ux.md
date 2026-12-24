# Display improvements for the rewritten relay

Improvements on top of the rewrite ([design](design.md)). 1, 3, 4 and 5 are built; 2 is postponed.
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

- The other agent's name is a link to the other copy, in folded and in short messages. At the receiver, who is posted
  as `📨 builder`, the line begins with `from` and that link. The copy that is posted first links to the other
  thread and gets the exact link as soon as the other copy is there (`discord/links.ts`). If that fails, or the
  relay restarts in between, it keeps the link to the thread; nothing waits for it.
- A message that has its 📤 post is left out of the folded tool calls. A refused one, and one to a subagent, stay there.
- The title is the `summary` argument of `send_message`. Without one, the first line of the message is used,
  shortened. The receiving agent does not get the title, only the text, as before.
- The state reactions (⏳ 📬 👀 ✅) and ↩️ stay on the folded message. The notice of a failed delivery is never folded.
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
- Wider: a PNG at the table's place, with a **Show text** button that answers privately with the table as it was
  written, in a file `table.md`. Discord's desktop client renders tables and formulas in such files, the phone shows
  the text. It uses the same files as folded messages, so it works after a restart, and `read_session` returns the
  text.
- A message can hold text and a picture below it. So the text before a table and its image are one message.
- At most six images per reply; further tables stay blocks. The limit on the length of a reply counts only its text.
- A tall table goes on in a second, third and fourth image of the same message, each with the head of the table.
- With too many columns or rows even for that, the images would be unreadable: the table is attached as `table.md`
  instead, with the same button.
- If the font is missing, drawing fails, or Discord refuses the file, the table is a monospace block.
- After a failed post, an image that has no text above it cannot be recognized in the thread and may be posted twice.

Layout (`format/table.ts`, drawn by `format/picture.ts`):

- 26 units tall text in an image up to 800 units wide. It becomes up to 1000 and then up to 1200 units wide if that
  keeps words whole or makes it at least a quarter lower.
- Lines break at spaces, after a slash within a path, and between CJK characters. A slash that begins a word stays
  with it. Closing punctuation never begins a line. Cells up to 12 columns wide are never broken.
- Columns start at their full width. Width is taken away where it costs the fewest lines.
- The font is Noto Sans Mono CJK SC. A terminal's column count is not its width for all characters: → ≤ “ ” … are as
  wide as a CJK character, and Greek letters come from another font. Such characters are measured once.
- Emoji are drawn in color by the text renderer and put into the SVG as data, because the SVG renderer draws the
  font in one color. The SVG refers to nothing outside.

### 5. Formulas (built)

Discord shows LaTeX as it is written. Formulas are recognized by fixed rules (`format/formulas.ts`), without a guess
at what they mean:

- `$$…$$` and `\[…\]` stand alone; `\(…\)` and `$…$` are part of a line.
- `$…$` follows Pandoc's rule: no space inside the dollars, no digit after them. In addition no letter, `_`, `{`, `(`
  or `$` may follow, because `$HOME/$USER` would lose its dollars otherwise. `\$` is a dollar.
- Never in code spans or code blocks, and never across a blank line. The longest formula has 2000 characters.
- What MathJax cannot read stays as it was written.

How they are shown:

- A formula that stands alone becomes an image at its place, neighbouring ones a single image, with **Show text** for
  the LaTeX as `formula.md`. In these files and in `table.md`, `\(…\)` and `\[…\]` are written with dollars, the only
  delimiters that Discord's client is known to read. One that is too wide is made smaller, down to 60 %; beyond that it is shown as a code block.
- A formula in a line is written in Unicode if that says everything (`x_i^2 \le \alpha` → xᵢ² ≤ α), else its LaTeX is
  shown as code. It is never converted in part (`format/plain-math.ts`).
- In a table that is an image, formulas are drawn in its cells. A table with a formula that has no Unicode form is an
  image whatever its width.
- The rules for images of tables apply: six per reply, and text whenever something fails.

MathJax runs in a process of its own (`format/typeset-worker.ts`), started only when a reply has a formula, for at
most 8 seconds: an expensive formula cannot stall the relay. It has only the packages `base` and `ams`, so a formula
cannot load files, make links or define macros, and its output is refused if it contains anything but shapes.

### 6. A silent agent does not look like one that hangs (built)

A model can think for a minute after a tool call, and until then the last line in the thread is the tool.

- After 20 seconds without news during a turn, the line of tool calls also says what the agent is at. If there is no
  such line, one is posted:

      🔧 Check the output · 3 steps · 💭 thinking, since 25 seconds ago
      🔧 Run the tests · ⏱️ running, since 2 minutes ago
      💭 thinking, since 25 seconds ago

- The time is a relative timestamp, which Discord's clients count up themselves. So one edit is enough, however long
  the silence lasts.
- It says "thinking" only if no tool call and none of the CLI's subagents is known to run. For that the backends also
  report when a tool call has ended (`tool-ended`). Claude's mod knows it only for all calls of a step together.
- When something comes, the line becomes the normal one again; one that said nothing else is deleted. It is
  remembered on disk, so a new relay process can put it right.
- While the agent waits for a person or compacts, the thread says so already.
- The folded line names tools that have no category (`list_agents`, `ToolSearch`) instead of counting "other tools".
