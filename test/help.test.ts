import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HELP_TOPICS, helpCard } from '../src/discord/help.ts';

const ctx = { status: '-# here', root: '/root/agent', channelId: '123', isOwner: false };

test('every help page fits a Discord message, keeps the status line, and uses a single button row', () => {
  for (const topic of HELP_TOPICS) {
    const card = helpCard(topic, { ...ctx, isOwner: true });
    assert.ok(card.content.length <= 2000, topic);
    assert.ok(card.content.startsWith('-# here'));
    assert.equal(card.components.length, 1);
    assert.equal(card.components[0]!.components.length, 3);
  }
});

test('the owner page is only offered to owners', () => {
  const ids = (owner: boolean) => helpCard('start', { ...ctx, isOwner: owner }).components.flatMap((r) => r.components.map((b) => (b.data as { custom_id: string }).custom_id));
  assert.ok(!ids(false).some((id) => id.endsWith(':owner')));
  assert.ok(ids(true).includes('relay:help:123:-:owner'));
  assert.ok(ids(true).every((id) => id.length <= 100));
});
