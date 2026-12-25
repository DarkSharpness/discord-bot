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
