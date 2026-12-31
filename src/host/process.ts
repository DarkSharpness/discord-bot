import { spawn } from 'node:child_process';
/** Run a command to completion with `input` on stdin; killed after `timeoutMs` or by `signal`. */
export function runToEnd(binary: string, argv: string[], o: { cwd: string; input: string; timeoutMs: number; signal?: AbortSignal }): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, argv, { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], signal: o.signal });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`no answer within ${Math.round(o.timeoutMs / 60000)} min`));
    }, o.timeoutMs);
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
    child.stdin.end(o.input);
  });
}

/** The version `binary --version` reports, unless it is one of `tested`. */
export async function untestedVersion(binary: string, tested: readonly string[]): Promise<string | undefined> {
  const { stdout } = await runToEnd(binary, ['--version'], { cwd: '/', input: '', timeoutMs: 30_000 });
  const version = stdout.match(/\d+(?:\.\d+)+/)?.[0];
  return version && !tested.includes(version) ? version : undefined;
}
