'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store, DEFAULT_TITLE } = require('../src/store');

const created = [];
const mk = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(d);
  return d;
};
const tmp = () => mk('ccw-store-');
test.after(() => {
  for (const d of created) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* limpeza best-effort */ }
  }
});

test('pastas, tarefas e histórico persistem entre instâncias', () => {
  const dir = tmp();
  const s1 = new Store({ dataDir: dir, debounceMs: 0 });
  const f = s1.addFolder(os.tmpdir());
  assert.equal(s1.addFolder(os.tmpdir()).id, f.id, 'não duplica pasta');
  assert.deepEqual(f.settings, { mode: 'auto', bypass: false });
  const t = s1.createTask(f.id);
  assert.equal(t.title, DEFAULT_TITLE);
  s1.appendEntry(t.id, { kind: 'user', text: 'oi' });
  s1.appendEntry(t.id, { kind: 'notice', text: 'x' });
  s1.updateTask(t.id, { sessionId: 'sess-1', title: 'Renomeada' });
  s1.updateFolderSettings(f.id, { mode: 'plan', bypass: 'sim' });
  s1.flush();

  const s2 = new Store({ dataDir: dir });
  assert.equal(s2.listFolders().length, 1);
  assert.deepEqual(s2.getFolder(f.id).settings, { mode: 'plan', bypass: false });
  const t2 = s2.getTask(t.id);
  assert.equal(t2.title, 'Renomeada');
  assert.equal(t2.sessionId, 'sess-1');
  const entries = s2.getEntries(t.id);
  assert.deepEqual(entries.map((e) => [e.seq, e.kind]), [[1, 'user'], [2, 'notice']]);
  assert.ok(!fs.readdirSync(dir).some((n) => n.endsWith('.tmp')), 'sem arquivos temporários');
});

test('remover pasta apaga tarefas do app, nunca a pasta do projeto', () => {
  const dir = tmp();
  const project = mk('ccw-proj-');
  fs.writeFileSync(path.join(project, 'keep.txt'), 'x');
  const s = new Store({ dataDir: dir, debounceMs: 0 });
  const f = s.addFolder(project);
  const t = s.createTask(f.id, 'A');
  s.appendEntry(t.id, { kind: 'user', text: 'oi' });
  s.flush();
  assert.ok(fs.existsSync(path.join(dir, 'tasks', `${t.id}.json`)));
  assert.equal(s.removeFolder(f.id), true);
  s.flush();
  assert.equal(s.getTask(t.id), null);
  assert.ok(!fs.existsSync(path.join(dir, 'tasks', `${t.id}.json`)));
  assert.ok(fs.existsSync(path.join(project, 'keep.txt')));
  assert.equal(new Store({ dataDir: dir }).listFolders().length, 0);
});

test('arquivo corrompido não derruba o app', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'state.json'), '{ quebrado');
  const s = new Store({ dataDir: dir });
  assert.deepEqual(s.listFolders(), []);
  assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('state.json.corrupt-')));
});

test('ids desconhecidos não viram caminhos de arquivo', () => {
  const s = new Store({ dataDir: tmp() });
  assert.deepEqual(s.getEntries('../../etc/passwd'), []);
  assert.equal(s.getTask('__proto__'), null);
});
