// Which directories people may start agents in and look at.
import { mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Config } from '../config.ts';
import { UserError } from '../core/errors.ts';
import { MAX_SYSTEM_PROMPT, type SystemPromptFile } from '../core/record.ts';
import { completePath, withinRoots } from './files.ts';

export const expandHome = (path: string): string => path.replace(/^~(?=\/|$)/, homedir());

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** Symbolic links resolved as far as the path exists. */
async function real(path: string): Promise<string> {
  for (let [there, rest] = [path, '']; ; [there, rest] = [dirname(there), join(basename(there), rest)]) {
    const found = await realpath(there).catch(() => undefined);
    if (found) return resolve(found, rest);
    if (there === dirname(there)) return path;
  }
}

export class Folders {
  private readonly config: Config;
  private readonly isOwner: (user: string) => boolean;

  constructor(config: Config, isOwner: (user: string) => boolean) {
    this.config = config;
    this.isOwner = isOwner;
  }

  get roots(): string[] {
    return this.config.workspaceRoots.map((root) => resolve(expandHome(root)));
  }

  async within(path: string, dirs: readonly string[]): Promise<boolean> {
    const [target, ...allowed] = await Promise.all([path, ...dirs].map(real));
    return allowed.some((dir) => inside(target!, dir));
  }

  inWorkspace(path: string): Promise<boolean> {
    return this.within(path, this.roots);
  }

  /** The directory for a new agent. Only the owner may leave the workspace, and only there is one created. */
  async forAgent(typed: string, user: string | undefined): Promise<string> {
    const path = resolve(expandHome(typed));
    if (!isAbsolute(expandHome(typed))) throw new UserError('The directory must be an absolute path (or start with ~).');
    const roots = this.roots.map((root) => `\`${root}\``).join(', ');
    const own = await this.inWorkspace(path);
    if (!own && !(user && this.isOwner(user))) throw new UserError(`Agents start only under ${roots} (other directories are for the relay owner).`);
    const info = await stat(path).catch(() => undefined);
    if (info && !info.isDirectory()) throw new UserError(`\`${path}\` is not a directory.`);
    if (!info && !own) throw new UserError(`\`${path}\` does not exist. Directories are created automatically only under ${roots}.`);
    if (!info) await mkdir(path, { recursive: true });
    return path;
  }

  /** How a directory is shown to `user`, or to everybody. */
  async shown(path: string, user?: string): Promise<string> {
    return (user && this.isOwner(user)) || (await this.inWorkspace(path)) ? `\`${path}\`` : '*(outside the workspace)*';
  }

  /** What /file may show: never the relay's own data. `agents`: directories of agents, shown to the owner only. */
  viewer(user: string, agents: readonly string[]): { roots: string[]; allows(path: string): Promise<boolean> } {
    const roots = [...this.roots, ...(this.isOwner(user) ? agents : [])];
    return { roots, allows: (path) => withinRoots(path, roots, [this.config.dataDir]) };
  }

  async completeFile(typed: string, base: string, user: string, agents: readonly string[]): Promise<string[]> {
    const { allows } = this.viewer(user, agents);
    const found = await completePath(typed, base);
    const allowed = await Promise.all(found.map(allows));
    return found.filter((_, n) => allowed[n]);
  }

  /** `recent`: directories offered before anything is typed. */
  async completeDirectory(typed: string, user: string, recent: readonly string[]): Promise<string[]> {
    const everywhere = this.isOwner(user);
    const mine = async (paths: string[]) => {
      const allowed = await Promise.all(paths.map((path) => everywhere || this.inWorkspace(path)));
      return paths.filter((_, n) => allowed[n]);
    };
    if (!typed.includes('/')) {
      return (await mine([...new Set([...recent, ...this.roots])])).filter((path) => path.toLowerCase().includes(typed.toLowerCase()));
    }
    const path = expandHome(typed);
    const [parent, prefix] = path.endsWith('/') ? [path, ''] : [dirname(path), basename(path)];
    const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
    const dirs = entries
      .filter((e) => e.isDirectory() && e.name.startsWith(prefix) && (prefix.startsWith('.') || !e.name.startsWith('.')))
      .map((e) => join(parent, e.name)).sort();
    // What was typed comes first: it may be a directory to create.
    return mine([...new Set([resolve(path), ...dirs])]);
  }

  /** Read text files to snapshot into a system prompt. Never reads `dataDir`, directories, or binary files. */
  async readPromptFiles(
    typedPaths: readonly string[],
    base: string,
    user: string | undefined,
    extraRoots: readonly string[] = [],
  ): Promise<SystemPromptFile[]> {
    const owner = !!(user && this.isOwner(user));
    const maxChars = this.config.maxSystemPromptChars ?? MAX_SYSTEM_PROMPT;
    const maxFileBytes = maxChars > 0 ? maxChars * 4 : 10 * 1024 * 1024;
    const allowedRoots = [...this.roots, ...extraRoots];
    const results: SystemPromptFile[] = [];
    const seen = new Set<string>();
    let totalChars = 0;
    for (const raw of typedPaths) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const expanded = expandHome(trimmed);
      const candidate = isAbsolute(expanded) ? expanded : join(base, expanded);
      const target = await realpath(candidate).catch(() => undefined);
      const allowed = target
        ? owner
          ? !(await this.within(target, [this.config.dataDir]))
          : await withinRoots(target, allowedRoots, [this.config.dataDir])
        : false;
      if (!target || !allowed) throw new UserError(`Prompt file \`${trimmed}\` was not found or is not allowed.`);
      if (seen.has(target)) continue;
      seen.add(target);
      const info = await stat(target).catch(() => undefined);
      if (!info?.isFile()) throw new UserError(`Prompt file \`${trimmed}\` is not a regular file.`);
      if (info.size > maxFileBytes) {
        throw new UserError(`Prompt file \`${trimmed}\` is too large (${info.size} bytes${maxChars > 0 ? `; max ${maxChars} characters total` : ''}).`);
      }
      const buf = await readFile(target);
      if (buf.includes(0)) throw new UserError(`Prompt file \`${trimmed}\` appears to be binary; only text files are supported.`);
      const text = buf.toString('utf8').replace(/\r\n/g, '\n').trim();
      if (!text) throw new UserError(`Prompt file \`${trimmed}\` is empty.`);
      totalChars += text.length;
      if (maxChars > 0 && totalChars > maxChars) {
        throw new UserError(`system_prompt_files total length must be at most ${maxChars} characters.`);
      }
      results.push({ path: target, text });
    }
    return results;
  }
}
