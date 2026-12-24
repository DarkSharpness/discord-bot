import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import { isSvg, svgToPng } from './images.ts';
import { blocks, convertFileLinks, convertTables, decodeLocalPath, splitMessage, tableWidth } from './markdown.ts';

export interface OutFile {
  /** Local path or in-memory content. */
  attachment: string | Buffer;
  name: string;
}

export interface OutMessage {
  content: string;
  files: OutFile[];
  /** What the picture in this message stands for, as its author wrote it. */
  source?: string;
}

export interface RenderOptions {
  cwd: string;
  maxParts: number;
  maxUploadBytes: number;
  /** Prepended to the first message (e.g. an agent name when webhooks are unavailable). */
  header?: string;
  /** Name of the attachment holding the full text when a reply is collapsed. */
  fullName?: string;
  /** Decides whether a local file may be uploaded from a `![](path)` embed. */
  allowEmbed?: (path: string) => Promise<boolean>;
  /** Makes a file of a table that is too wide for a monospace block. Undefined: use the block all the same. */
  picture?: (rows: string[][], source: string) => Promise<OutFile | undefined>;
}

/** Wider tables wrap on a phone. */
const WIDE_TABLE = 45;
/** More of them would flood the thread. */
const MAX_PICTURES = 6;

const EMBED = /!\[([^\]\n]*)\]\(<?([^)\s>]+)>?\)/g;
const MAX_FILES_PER_MESSAGE = 10;

/**
 * Turn `![alt](/local/path)` embeds into uploads. Embeds outside code blocks
 * that point at an existing, small-enough local file are replaced by a 📎 marker.
 */
export async function extractEmbeds(
  text: string,
  cwd: string,
  maxBytes: number,
  allow: (path: string) => Promise<boolean> = async () => true,
): Promise<{ text: string; files: OutFile[] }> {
  const files: OutFile[] = [];
  const parts = text.split(/(```[\s\S]*?(?:```|$))/);
  for (let i = 0; i < parts.length; i += 2) {
    const matches = [...parts[i]!.matchAll(EMBED)];
    for (const [match, alt, target] of matches) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target!) && !target!.startsWith('file://')) continue; // http(s) images render on their own
      const local = decodeLocalPath(target!.replace(/^file:\/\//, ''));
      if (local === null) continue;
      const path = await realpath(isAbsolute(local) ? local : resolve(cwd, local)).catch(() => null);
      const info = path ? await stat(path).catch(() => null) : null;
      if (!path || !info?.isFile() || info.size > maxBytes || !(await allow(path))) continue;
      files.push((isSvg(path) && (await svgToPng(path))) || { attachment: path, name: basename(path) });
      parts[i] = parts[i]!.replace(match, `📎 ${alt?.trim() || basename(path)}`);
    }
  }
  return { text: parts.join(''), files };
}

/** Text, and the picture that comes after it. */
interface Section {
  text: string;
  picture?: { file: OutFile; source: string };
}

async function sections(text: string, picture: RenderOptions['picture']): Promise<Section[]> {
  if (!picture) return [{ text }];
  const out: Section[] = [];
  let before: string[] = [];
  for (const { source, rows } of blocks(text)) {
    const file = rows && out.length < MAX_PICTURES && tableWidth(rows) > WIDE_TABLE ? await picture(rows, source) : undefined;
    if (file) out.push({ text: before.splice(0).join('\n'), picture: { file, source } });
    else before.push(source);
  }
  return [...out, { text: before.join('\n') }];
}

/** Render an agent reply into Discord messages, attaching the full text when it is long. */
export async function renderReply(text: string, o: RenderOptions): Promise<OutMessage[]> {
  const embedded = await extractEmbeds(text, o.cwd, o.maxUploadBytes, o.allowEmbed);
  const discord = (text: string) => convertFileLinks(convertTables(text), o.cwd);
  const headed = (body: string) => (o.header ? `${o.header}\n${body}` : body);
  const parts = await sections(embedded.text, o.picture);

  let messages: OutMessage[] = parts.flatMap(({ text, picture }, n) => {
    const messages: OutMessage[] = splitMessage(n ? discord(text) : headed(discord(text))).map((content) => ({ content, files: [] }));
    if (!picture) return messages;
    // Discord shows a file below the text of its message.
    if (!messages.length) messages.push({ content: '', files: [] });
    Object.assign(messages.at(-1)!, { files: [picture.file], source: picture.source });
    return messages;
  });
  if (splitMessage(headed(discord(parts.map((p) => p.text).join('\n')))).length > o.maxParts) {
    const full = headed(discord(embedded.text));
    const [preview = ''] = splitMessage(full, 1500);
    messages = [
      {
        content: `${preview}\n-# … ${full.length.toLocaleString()} characters in total; full reply attached.`,
        files: [{ attachment: Buffer.from(text), name: o.fullName ?? 'reply.md' }],
      },
    ];
  }
  if (messages.length === 0) messages.push({ content: '', files: [] });

  // Uploads go on the last message, overflowing into file-only messages.
  const files = [...embedded.files];
  const last = messages.at(-1)!;
  last.files.push(...files.splice(0, MAX_FILES_PER_MESSAGE - last.files.length));
  while (files.length) messages.push({ content: '', files: files.splice(0, MAX_FILES_PER_MESSAGE) });
  return messages.filter((m) => m.content.trim() || m.files.length);
}
