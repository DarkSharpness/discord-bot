import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activityDetails, activityLine, countSteps, stepKind } from '../src/format/activity.ts';

const claudeRun = [
  { summary: 'Bash · cd out && python3 -I -c …', description: 'Render the title screen' },
  { summary: 'Read · scratchpad/join2.jpg', detail: '/tmp/s/scratchpad/join2.jpg' },
  { summary: 'Bash · ls GAL', description: 'Check the output' },
  { summary: 'Edit · src/main.ts' },
];
const codexRun = [
  { summary: 'exec_command · ls GAL', detail: 'text((await tools.exec_command({cmd:"ls GAL"})).output)' },
  { summary: 'exec_command, view_image · a.png' },
  { summary: 'apply_patch · *** Begin Patch' },
  { summary: 'mcp__relay__list_agents' },
];

test('steps are counted by kind, the same way for Claude and Codex', () => {
  assert.equal(countSteps(claudeRun), '2 commands, read 1 file, 1 edit');
  assert.equal(countSteps(codexRun), '2 commands, 1 edit, 1 other tool');
  assert.equal(stepKind({ summary: 'SendMessage · → helper: hi' }), 'message');
  assert.equal(stepKind({ summary: 'WebSearch · webgal docs' }), 'web');
});

test('folded line: latest step while running, counts (+ last description) when done', () => {
  assert.equal(activityLine(claudeRun.slice(0, 1), false), '-# 🔧 Render the title screen');
  assert.equal(activityLine(claudeRun, false), '-# 🔧 Edit `src/main.ts` · 4 steps');
  assert.equal(activityLine(claudeRun, true), '-# 🔧 2 commands, read 1 file, 1 edit — Check the output');
  assert.equal(activityLine(codexRun.slice(0, 2), false), '-# 🔧 exec_command, view_image `a.png` · 2 steps');
  assert.equal(activityLine(codexRun, true), '-# 🔧 2 commands, 1 edit, 1 other tool');
  assert.equal(activityLine([], true), '');
});

test('expanded view: every step with its full detail', () => {
  const [bash, read] = activityDetails(claudeRun);
  assert.equal(bash, '🔧 **Bash** — Render the title screen\n`cd out && python3 -I -c …`');
  assert.equal(read, '🔧 **Read**\n`/tmp/s/scratchpad/join2.jpg`');
  const multi = activityDetails([{ summary: 'exec', detail: 'a\nb' }]);
  assert.equal(multi[0], '🔧 **exec**\n```\na\nb\n```');
});
