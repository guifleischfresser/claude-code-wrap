'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { NdjsonParser } = require('../src/ndjson');

function collect() {
  const objs = [];
  const bad = [];
  const p = new NdjsonParser({ onObject: (o) => objs.push(o), onInvalid: (l) => bad.push(l) });
  return { p, objs, bad };
}

test('parseia linhas completas e partidas', () => {
  const { p, objs } = collect();
  p.push('{"a":1}\n{"b"');
  assert.deepEqual(objs, [{ a: 1 }]);
  p.push(':2}\n');
  assert.deepEqual(objs, [{ a: 1 }, { b: 2 }]);
});

test('aceita CRLF, linhas vazias e última linha sem \\n', () => {
  const { p, objs } = collect();
  p.push('{"a":1}\r\n\r\n   \n{"c":3}');
  assert.equal(objs.length, 1);
  p.end();
  assert.deepEqual(objs, [{ a: 1 }, { c: 3 }]);
});

test('ignora linhas que não são JSON ou não são objetos', () => {
  const { p, objs, bad } = collect();
  p.push('isto não é json\n42\n"str"\n{"ok":true}\n');
  assert.deepEqual(objs, [{ ok: true }]);
  assert.equal(bad.length, 3);
});

test('caractere UTF-8 dividido entre chunks', () => {
  const { p, objs } = collect();
  const buf = Buffer.from('{"t":"ação"}\n', 'utf8');
  const cut = buf.indexOf(Buffer.from('ç')) + 1; // meio do ç
  p.push(buf.subarray(0, cut));
  p.push(buf.subarray(cut));
  assert.deepEqual(objs, [{ t: 'ação' }]);
});
