import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activityDetails, activityLine, activitySummary, countSteps, paginateActivity, shortenPath, stepKind } from '../src/format/activity.ts';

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
  assert.equal(countSteps(codexRun), '2 commands, 1 edit, `list_agents`');
  const named = ['relay.watch_agent', 'mcp__relay__watch_agent', 'mcp__relay__spawn_subagent', 'ToolSearch', 'github.get_issue', 'mcp__github__list', 'Skill'].map((summary) => ({ summary }));
  assert.equal(countSteps(named), '`watch_agent` ×2, 1 subagent, `ToolSearch`, `github.get_issue`, 2 other tools');
  assert.equal(stepKind({ summary: 'SendMessage · → helper: hi' }), 'message');
  assert.equal(stepKind({ summary: 'WebSearch · webgal docs' }), 'web');
});

test('folded line: latest step while running, counts (+ last description) when done', () => {
  assert.equal(activityLine(claudeRun.slice(0, 1), false), '-# 🔧 Render the title screen');
  assert.equal(activityLine(claudeRun, false), '-# 🔧 Edit `src/main.ts` · 4 steps');
  assert.equal(activityLine(claudeRun, true), '-# 🔧 2 commands, read 1 file, 1 edit — Check the output');
  assert.equal(activityLine(codexRun.slice(0, 2), false), '-# 🔧 exec_command, view_image `a.png` · 2 steps');
  assert.equal(activityLine(codexRun, true), '-# 🔧 2 commands, 1 edit, `list_agents`');
  assert.equal(activityLine([], true), '');
});

test('expanded view: every step with its full detail', () => {
  const [bash, read] = activityDetails(claudeRun);
  assert.equal(bash, '🔧 **Bash** — Render the title screen\n`cd out && python3 -I -c …`');
  assert.equal(read, '🔧 **Read**\n`/tmp/s/scratchpad/join2.jpg`');
  const multi = activityDetails([{ summary: 'exec', detail: 'a\nb' }]);
  assert.equal(multi[0], '🔧 **exec**\n```\na\nb\n```');
});

test('shortenPath makes paths relative to cwd or keeps last 3 segments', () => {
  assert.equal(shortenPath('/root/repo/src/agents/agy.ts', '/root/repo'), 'src/agents/agy.ts');
  assert.equal(shortenPath('/root/.gemini/antigravity-cli/mcp/discord-relay/send.json', '/root/repo'), '…/mcp/discord-relay/send.json');
  assert.equal(shortenPath('npm test', '/root/repo'), 'npm test');
});

test('Level 1 summary and pagination stay within Discord limits', () => {
  const steps = [
    { summary: 'run_command · echo a', detail: 'echo a\necho b', description: 'Run a check' },
    { summary: 'read_file · /root/repo/src/a.ts', detail: '/root/repo/src/a.ts' },
    { summary: 'invoke_subagent · Role: worker\nlong prompt', detail: 'x'.repeat(1200) },
  ];
  assert.deepEqual(activitySummary(steps, '/root/repo'), [
    '1. 💻 **run_command** — Run a check',
    '2. 📖 **read_file** `src/a.ts`',
    '3. 🤖 **invoke_subagent** `Role: worker…`',
  ]);
  const s = paginateActivity(steps, 'summary', 0, '/root/repo', undefined, 'https://discord.com/channels/1/2/3');
  assert.equal(s.totalPages, 1);
  assert.match(s.content, /^\*\*3 steps · Summary\*\* · \[↩ Back to message\]\(https:\/\/discord\.com\/channels\/1\/2\/3\)\n1\. 💻/);

  // Force pagination with a small maxChars limit.
  const d0 = paginateActivity(steps, 'details', 0, '/root/repo', 200);
  assert.ok(d0.totalPages >= 2);
  assert.equal(d0.page, 0);
  assert.match(d0.content, /^\*\*Steps 1–/);
  const dLast = paginateActivity(steps, 'details', 99, '/root/repo', 200);
  assert.equal(dLast.page, dLast.totalPages - 1);
});
