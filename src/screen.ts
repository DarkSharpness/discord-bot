// Reading TUI screens. The relay only scrapes the screen for two things: to
// show it to the user, and to notice an open numbered menu (permission dialog,
// question) so that a chat message is not typed into it.

export interface MenuOption {
  key: string;
  label: string;
}

const OPTION = /^\s*([❯›>▶]\s*)?(\d{1,2})[.)]\s+(\S.*?)\s*$/;

/** The question and surrounding context matter even when the options are identical. */
export function menuSignature(screen: string): string {
  return screen.split('\n').map(line => {
    const m = line.match(OPTION);
    return m ? m[2] + '. ' + m[3] : line.trimEnd();
  }).join('\n');
}

/** Find a numbered menu with a cursor in the bottom part of the screen. */
export function findMenu(screen: string, scan = 30): MenuOption[] | null {
  return scanMenu(screen, scan)?.options ?? null;
}

/** Return the option key currently highlighted by the cursor in an open menu, if any. */
export function findMenuCursor(screen: string, scan = 30): string | null {
  return scanMenu(screen, scan)?.cursorKey ?? null;
}

function scanMenu(screen: string, scan: number): { options: MenuOption[]; cursorKey: string } | null {
  const lines = screen.split('\n').slice(-scan);
  const options = new Map<string, string>();
  let cursorKey: string | null = null;
  for (const line of lines) {
    const m = line.match(OPTION);
    if (!m) continue;
    const key = m[2]!;
    if (key === '1') {
      options.clear(); // a new list starts; keep the last one on screen
      cursorKey = null;
    }
    if (!options.has(key) && key === String(options.size + 1)) {
      options.set(key, m[3]!.replace(/\s{2,}.*$/, ''));
      if (m[1]) cursorKey = key;
    }
  }
  if (options.size < 2 || !cursorKey) return null;
  return { options: [...options].map(([key, label]) => ({ key, label })), cursorKey };
}

/** Last `rows` lines of a screen, safe to put inside a Discord code block. */
export function screenExcerpt(screen: string, rows = 30, maxChars = 1800): string {
  let lines = screen
    .split('\n')
    .map((l) => l.replace(/\s+$/, '').replace(/```/g, 'ˋˋˋ'))
    .slice(-rows);
  // Collapse runs of blank lines.
  lines = lines.filter((l, i) => l || lines[i - 1]);
  let text = lines.join('\n');
  while (text.length > maxChars) text = text.slice(text.indexOf('\n') + 1);
  return text;
}
