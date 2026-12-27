import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { clearRunning, readBuild, writeRunning } from '../../src/host/build.ts';
import { temporary } from '../support/agent.ts';

describe('build identity and running.json', () => {
  it('reads the current git revision in a repository and degrades outside git', async () => {
    const info = readBuild();
    assert.equal(info.pid, process.pid);
    assert.match(info.rev, /^(dirty@)?[0-9a-f]{7,}$/);
    assert.match(info.full ?? '', /^[0-9a-f]{40}$/);

    await using tmp = await temporary();
    const outside = readBuild(tmp.dir);
    assert.equal(outside.rev, 'unknown');
    assert.equal(outside.dirty, false);
    assert.equal(outside.full, undefined);
  });

  it('writes running.json atomically and only clears it when the pid matches', async () => {
    await using tmp = await temporary();
    const file = join(tmp.dir, 'running.json');
    const build = { pid: 12345, rev: 'fe5209e', full: '0'.repeat(40), dirty: false, startedAt: 1_700_000_000_000 };
    await writeRunning(tmp.dir, build);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), build);

    // Another exiting process must not delete the newer process's file.
    await clearRunning(tmp.dir, 99999);
    assert.equal(existsSync(file), true);

    await clearRunning(tmp.dir, 12345);
    assert.equal(existsSync(file), false);
  });
});
