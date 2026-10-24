'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { diffLines, withContext } = require('../public/diff');

test('diff de linhas', () => {
  const d = diffLines('a\nb\nc', 'a\nB\nc');
  assert.deepEqual(d.map((l) => l.type + l.text), [' a', '-b', '+B', ' c']);
  assert.deepEqual(diffLines('', 'x\ny').map((l) => l.type), ['+', '+']);
});

test('contexto com marcador de omissão', () => {
  const old = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
  const neu = old.replace('l10', 'L10');
  const out = withContext(diffLines(old, neu), 2);
  assert.equal(out[0].type, '…');
  assert.ok(out.some((l) => l.type === '+' && l.text === 'L10'));
  assert.equal(out.length, 1 + 2 + 2 + 2 + 1);
});
