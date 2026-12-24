// Formulas as shapes and as plain text, made by typeset-worker.ts.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Formula } from './formulas.ts';

/** A typeset formula. Lengths are in thousandths of the font size. */
export interface Typeset {
  /** SVG elements in the box below, drawn in `currentColor`. */
  shapes: string;
  left: number;
  /** Above the line on which letters stand, as a negative number. */
  top: number;
  width: number;
  height: number;
  /** The same in Unicode characters, if that says everything. */
  plain?: string;
}

export type Typesetter = (formulas: readonly Formula[]) => Promise<(Typeset | null)[]>;

const WORKER = fileURLToPath(new URL('./typeset-worker.ts', import.meta.url));
const TIMEOUT_MS = 8000;
const MAX_OUTPUT = 16 << 20;

/** One entry per formula; null if it is not valid. Rejects if it takes too long. */
export const typeset: Typesetter = (formulas) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [WORKER], { stdio: ['pipe', 'pipe', 'ignore'], env: {}, timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
  let output = '';
  child.on('error', reject);
  child.stdin.on('error', () => {}); // told by 'close'
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output += chunk;
    if (output.length > MAX_OUTPUT) child.kill('SIGKILL');
  });
  child.on('close', (code, signal) => {
    if (code !== 0) return reject(new Error(`the typesetter ended (${signal ?? code})`));
    resolve(JSON.parse(output) as (Typeset | null)[]);
  });
  child.stdin.end(JSON.stringify(formulas));
});
