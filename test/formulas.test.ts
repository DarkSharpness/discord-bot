import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findFormulas } from '../src/format/formulas.ts';

/** Formulas as [tex], display ones as [[tex]]; nothing may be lost. */
const found = (text: string) => {
  const parts = findFormulas(text);
  assert.equal(parts.map((p) => (typeof p === 'string' ? p : p.source)).join(''), text);
  return parts.flatMap((p) => (typeof p === 'string' ? [] : [p.display ? [p.tex] : p.tex]));
};

test('the four kinds of delimiters', () => {
  assert.deepEqual(found('a $x_i$ b \\(y\\) c $$z$$ d \\[w\\] e'), ['x_i', 'y', ['z'], ['w']]);
  assert.deepEqual(found('$$\na \\\\[2pt]\nb\n$$'), [['a \\\\[2pt]\nb']]);
  assert.deepEqual(found('其中$x$是输入，$y$。($z$)'), ['x', 'y', 'z']);
  assert.deepEqual(found('$x$ $y$$z$'), ['x']);
});

test('prices are not formulas', () => {
  for (const text of ['花了 $5 到 $10', '花了$5到$10', 'from $5 to $10.', '$5, $ 6 $', 'US$5 and $1,000', '\\$x\\$', 'it costs 5$ or 6$', '$5-$10']) assert.deepEqual(found(text), [], text);
  assert.deepEqual(found('价格 $5，其中 $n$ 是数量'), ['n']);
});

test('shell variables are not formulas', () => {
  for (const text of ['设置 $HOME 和 $PATH', '路径 $HOME/$USER 下面', '$HOME:$PATH', '${A}/${B}', '$(pwd)/$(date)', '$1 $2', 'a $$ b']) assert.deepEqual(found(text), [], text);
});

test('code is left alone', () => {
  for (const text of ['`$x$`', '``a ` $x$``', '```\n$x$\n```', '~~~sh\n$$\nx\n$$\n~~~', '$a `b$` c', '`$x\n$y`']) assert.deepEqual(found(text), [], text);
  assert.deepEqual(found('`a` $x$ ` $y$\n```\n$z$\n```\n$w$'), ['x', 'y', 'w']);
});

test('a formula has an end, and no blank line in it', () => {
  for (const text of ['$$x', '\\[x', '$$\na\n\nb\n$$', '\\(a\nb\\)', '$$$$', '$$ $$', `$$${'x'.repeat(3000)}$$`]) assert.deepEqual(found(text), [], text);
});
