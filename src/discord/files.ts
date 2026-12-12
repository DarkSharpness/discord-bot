// `/file`: show a local file or directory in Discord without involving an agent.
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { isSvg, svgToPng } from '../format/images.ts';
import { renderReply, type OutMessage } from '../format/render.ts';

const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const MARKDOWN = new Set(['.md', '.markdown']);
const LANGUAGE: Record<string, string> = {
  '.ts': 'ts', '.tsx': 'tsx', '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'jsx', '.py': 'py', '.rs': 'rs', '.go': 'go',
  '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp', '.cu': 'cpp', '.cuh': 'cpp', '.java': 'java', '.kt': 'kotlin',
  '.sh': 'sh', '.bash': 'bash', '.zsh': 'sh', '.json': 'json', '.jsonl': 'json', '.yaml': 'yaml', '.yml': 'yaml',
  '.toml': 'toml', '.html': 'html', '.css': 'css', '.sql': 'sql', '.diff': 'diff', '.patch': 'diff', '.log': '', '.txt': '',
};
const INLINE_TEXT_LIMIT = 1800;
const LISTING_LIMIT = 60;

export interface ViewOptions {
  maxUploadBytes: number;
  maxParts: number;
  /** Shown paths are relative to this directory when inside it. */
  base?: string;
  /** Same permission check as the viewed path, applied to images a Markdown file embeds. */
  allowed: (path: string) => Promise<boolean>;
}

/** Is `path` (already resolved through symlinks) inside one of `roots` and outside every `denied` dir? */
export async function withinRoots(path: string, roots: string[], denied: string[]): Promise<boolean> {
  const inside = (dir: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
  const real = async (p: string) => realpath(p).catch(() => p);
  const [allow, deny] = await Promise.all([Promise.all(roots.map(real)), Promise.all(denied.map(real))]);
  return allow.some(inside) && !deny.some(inside);
}

const human = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

async function isText(path: string): Promise<boolean> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return !buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

/** Render a file or directory as Discord messages. `path` must be absolute and already permitted. */
export async function viewPath(path: string, o: ViewOptions): Promise<OutMessage[]> {
  const info = await stat(path);
  const shown = o.base && path.startsWith(o.base + sep) ? relative(o.base, path) : path;

  if (info.isDirectory()) {
    const entries = (await readdir(path, { withFileTypes: true })).filter((e) => !e.name.startsWith('.'));
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const lines = await Promise.all(
      entries.slice(0, LISTING_LIMIT).map(async (e) => {
        if (e.isDirectory()) return `${e.name}/`;
        const size = (await stat(join(path, e.name)).catch(() => null))?.size;
        return `${e.name}${size === undefined ? '' : `  ${human(size)}`}`;
      }),
    );
    const more = entries.length > LISTING_LIMIT ? `\n… and ${entries.length - LISTING_LIMIT} more` : '';
    return [{ content: `📁 \`${shown}/\`\n\`\`\`\n${lines.join('\n') || '(empty)'}${more}\n\`\`\``.slice(0, 2000), files: [] }];
  }

  if (!info.isFile()) throw new Error(`\`${shown}\` is not a regular file.`);
  const ext = extname(path).toLowerCase();
  const header = `📄 \`${shown}\` · ${human(info.size)}`;
  const attach = () => {
    if (info.size > o.maxUploadBytes) throw new Error(`\`${shown}\` is ${human(info.size)}, over the ${human(o.maxUploadBytes)} upload limit.`);
    return [{ attachment: path, name: basename(path) }];
  };

  if (IMAGE.has(ext)) return [{ content: header, files: attach() }];
  if (isSvg(path)) {
    // Preview as PNG and keep the original alongside.
    const png = await svgToPng(path);
    return [{ content: png ? `${header} · rendered as PNG` : header, files: [...(png ? [png] : []), ...attach()] }];
  }

  if (!(await isText(path))) return [{ content: header, files: attach() }];
  const text = await readFile(path, 'utf8');

  if (MARKDOWN.has(ext)) {
    // Relative image links in the document resolve against its own directory.
    return renderReply(text, { cwd: dirname(path), maxParts: o.maxParts, maxUploadBytes: o.maxUploadBytes, header, fullName: basename(path), allowEmbed: o.allowed });
  }

  const lang = LANGUAGE[ext] ?? '';
  const body = text.replaceAll('```', 'ˋˋˋ');
  if (body.length <= INLINE_TEXT_LIMIT) return [{ content: `${header}\n\`\`\`${lang}\n${body}\n\`\`\``, files: [] }];
  // Too long to show inline: preview the head and attach the whole file.
  const head = body.slice(0, INLINE_TEXT_LIMIT - 200).replace(/\n[^\n]*$/, '');
  const lines = text.split('\n').length;
  return [{ content: `${header} · ${lines} lines (full file attached)\n\`\`\`${lang}\n${head}\n\`\`\``, files: attach() }];
}

/** Path completion for files and directories (hidden entries only when typed). */
export async function completePath(typed: string, base: string): Promise<string[]> {
  const path = typed.startsWith('/') ? typed : join(base, typed);
  const parent = typed === '' || typed.endsWith('/') ? path : dirname(path);
  const prefix = typed === '' || typed.endsWith('/') ? '' : basename(path);
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.name.startsWith(prefix) && (prefix.startsWith('.') || !e.name.startsWith('.')))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .map((e) => join(parent, e.name) + (e.isDirectory() ? '/' : ''));
}
