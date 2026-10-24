'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createApp } = require('../src/server');

const FIXTURES = path.join(__dirname, 'fixtures');
// Windows: exercita o caminho .cmd (shell: true). posix: script sh executado direto.
const FAKE_BIN = process.platform === 'win32' ? path.join(FIXTURES, 'fake-claude.cmd') : path.join(FIXTURES, 'fake-claude');

function request(app, method, url, { body, headers = {}, token = app.token } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const h = { ...headers };
    if (token) h['x-ccw-token'] = token;
    if (data) {
      h['content-type'] = 'application/json';
      h['content-length'] = data.length;
    }
    const req = http.request({ host: '127.0.0.1', port: app.port, method, path: url, headers: h }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* não-JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** Abre o SSE da tarefa e coleta mensagens. */
function openStream(app, taskId) {
  const messages = [];
  const waiters = [];
  const req = http.get({ host: '127.0.0.1', port: app.port, path: `/api/tasks/${taskId}/stream?token=${app.token}` }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const line = block.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const msg = JSON.parse(line.slice(6));
        messages.push(msg);
        for (const w of [...waiters]) w();
      }
    });
  });
  req.on('error', () => {});
  const waitFor = (pred, ms = 15000) => new Promise((resolve, reject) => {
    const check = () => {
      const found = messages.find(pred);
      if (found) {
        waiters.splice(waiters.indexOf(check), 1);
        clearTimeout(timer);
        resolve(found);
        return true;
      }
      return false;
    };
    const timer = setTimeout(() => {
      waiters.splice(waiters.indexOf(check), 1);
      reject(new Error(`timeout esperando SSE; recebido: ${messages.map((m) => m.kind).join(',')}`));
    }, ms);
    waiters.push(check);
    check();
  });
  return { messages, waitFor, close: () => req.destroy() };
}

function readLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccw-data-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ccw proj '));
  const logFile = path.join(dataDir, 'fake.log');
  const env = { ...process.env, CLAUDE_BIN: FAKE_BIN, FAKE_CLAUDE_LOG: logFile };
  const app = createApp({ dataDir, env });
  await app.listen(0);
  t.after(async () => {
    await app.close();
    for (const d of [dataDir, project]) {
      try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* limpeza best-effort */ }
    }
  });
  const folder = (await request(app, 'POST', '/api/folders', { body: { path: project } })).json;
  const task = (await request(app, 'POST', `/api/folders/${folder.id}/tasks`, { body: {} })).json;
  return { app, dataDir, project, logFile, folder, task };
}

test('serve a página com CSP, token e só em 127.0.0.1', async (t) => {
  const { app } = await setup(t);
  assert.equal(app.server.address().address, '127.0.0.1');
  const res = await request(app, 'GET', '/', { token: null });
  assert.equal(res.status, 200);
  assert.match(res.headers['content-security-policy'], /default-src 'self'/);
  const m = /name="ccw-token" content="([0-9a-f]+)"/.exec(res.text);
  assert.equal(m[1], app.token);
  assert.equal((await request(app, 'GET', '/vendor/marked.umd.js', { token: null })).status, 200);
  assert.equal((await request(app, 'GET', '/..%2f..%2fpackage.json', { token: null })).status, 404);
});

test('segurança: Host, Origin e token', async (t) => {
  const { app } = await setup(t);
  assert.equal((await request(app, 'GET', '/', { token: null, headers: { host: 'evil.example:80' } })).status, 421);
  assert.equal((await request(app, 'GET', '/api/state', { token: null })).status, 401);
  assert.equal((await request(app, 'GET', '/api/state', { token: 'errado' })).status, 401);
  assert.equal((await request(app, 'GET', '/api/state')).status, 200);
  const evil = await request(app, 'POST', '/api/folders', { body: { path: os.tmpdir() }, headers: { origin: 'http://evil.example' } });
  assert.equal(evil.status, 403);
  const ok = await request(app, 'GET', '/api/state', { headers: { origin: `http://localhost:${app.port}`, host: `localhost:${app.port}` } });
  assert.equal(ok.status, 200);
  const internal = await request(app, 'POST', '/api/internal/permission', { body: { runId: 'x' }, token: null, headers: { 'x-ccw-run-token': 'y' } });
  assert.equal(internal.status, 403);
});

test('validação de pasta', async (t) => {
  const { app, project } = await setup(t);
  assert.equal((await request(app, 'POST', '/api/folders', { body: { path: 'relativo/x' } })).status, 400);
  assert.equal((await request(app, 'POST', '/api/folders', { body: { path: path.join(project, 'nao-existe') } })).status, 400);
  const file = path.join(project, 'arquivo.txt');
  fs.writeFileSync(file, 'x');
  assert.equal((await request(app, 'POST', '/api/folders', { body: { path: file } })).status, 400);
  const quoted = await request(app, 'POST', '/api/folders', { body: { path: `"${project}"` } });
  assert.equal(quoted.status, 200);
});

test('mensagem → SSE até result, session_id salvo e --resume na segunda', async (t) => {
  const { app, logFile, task, project } = await setup(t);
  const s = openStream(app, task.id);
  t.after(() => s.close());
  await s.waitFor((m) => m.kind === 'snapshot');

  const r1 = await request(app, 'POST', `/api/tasks/${task.id}/messages`, { body: { text: 'primeira mensagem' } });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.started, true);
  const result = await s.waitFor((m) => m.kind === 'event' && m.ev.type === 'result');
  assert.equal(result.ev.total_cost_usd, 0.0123);
  assert.equal(result.ev.duration_ms, 1234);
  const end1 = await s.waitFor((m) => m.kind === 'run_end');
  assert.ok(s.messages.some((m) => m.kind === 'partial'), 'recebe deltas parciais');
  assert.ok(s.messages.some((m) => m.kind === 'event' && m.ev.type === 'assistant' && m.ev.message.content[0].type === 'tool_use'));
  const toolResult = s.messages.find((m) => m.kind === 'event' && m.ev.type === 'user');
  assert.equal(toolResult.ev.tool_use_result, undefined, 'tool_use_result é compactado');

  const state = (await request(app, 'GET', '/api/state')).json;
  const t1 = state.folders[0].tasks[0];
  assert.equal(t1.title, 'primeira mensagem', 'título automático');
  const stored = app.store.getTask(task.id);
  assert.match(stored.sessionId, /^[0-9a-f-]{36}$/);

  const first = readLog(logFile)[0];
  assert.equal(first.prompt, 'primeira mensagem', 'prompt vai por stdin');
  assert.ok(!first.args.includes('primeira mensagem'), 'prompt não vai no argv');
  assert.ok(!first.args.includes('--resume'));
  assert.equal(first.args[first.args.indexOf('--permission-mode') + 1], 'auto');
  assert.ok(first.args.includes('--permission-prompt-tool'));
  const mcpPath = first.args[first.args.indexOf('--mcp-config') + 1];
  assert.ok(!fs.existsSync(mcpPath), 'mcp-config temporário removido');

  await request(app, 'POST', `/api/tasks/${task.id}/messages`, { body: { text: 'segunda' } });
  await s.waitFor((m) => m.kind === 'run_end' && m.seq > end1.seq);
  const second = readLog(logFile)[1];
  assert.equal(second.args[second.args.indexOf('--resume') + 1], stored.sessionId);

  // Histórico persistido e restaurado (como num reload da página).
  app.store.flush();
  const snap = (await request(app, 'GET', `/api/tasks/${task.id}`)).json;
  assert.equal(snap.running, false);
  assert.deepEqual(snap.entries.filter((e) => e.kind === 'user').map((e) => e.text), ['primeira mensagem', 'segunda']);
  const fileData = JSON.parse(fs.readFileSync(path.join(app.store.tasksDir, `${task.id}.json`), 'utf8'));
  assert.ok(fileData.entries.length >= 10);
  assert.ok(!fileData.entries.some((e) => e.kind === 'partial'), 'deltas não são persistidos');
  assert.ok(fs.existsSync(project));
});

test('bypass passa --dangerously-skip-permissions', async (t) => {
  const { app, logFile, task, folder } = await setup(t);
  const r = await request(app, 'PUT', `/api/folders/${folder.id}/settings`, { body: { bypass: true } });
  assert.equal(r.json.settings.bypass, true);
  assert.equal((await request(app, 'PUT', `/api/folders/${folder.id}/settings`, { body: { mode: 'yolo' } })).status, 400);
  const s = openStream(app, task.id);
  t.after(() => s.close());
  await request(app, 'POST', `/api/tasks/${task.id}/messages`, { body: { text: 'oi' } });
  await s.waitFor((m) => m.kind === 'run_end');
  const args = readLog(logFile)[0].args;
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(!args.includes('--permission-mode'));
});

test('Parar mata uma execução longa', async (t) => {
  const { app, logFile, task } = await setup(t);
  const s = openStream(app, task.id);
  t.after(() => s.close());
  await request(app, 'POST', `/api/tasks/${task.id}/messages`, { body: { text: '__slow__' } });
  await s.waitFor((m) => m.kind === 'partial');
  assert.equal((await request(app, 'POST', `/api/tasks/${task.id}/messages`, { body: { text: 'outra' } })).status, 409);
  const snap = (await request(app, 'GET', `/api/tasks/${task.id}`)).json;
  assert.equal(snap.running, true);
  assert.equal(snap.partial, 'Trabalhando…', 'reload reanexa com texto parcial');
  const { pid } = readLog(logFile)[0];
  assert.ok(isAlive(pid));

  const stop = await request(app, 'POST', `/api/tasks/${task.id}/stop`, { body: {} });
  assert.equal(stop.json.stopped, true);
  const end = await s.waitFor((m) => m.kind === 'run_end');
  assert.equal(end.stopped, true);
  assert.ok(s.messages.some((m) => m.kind === 'notice'));
  await s.waitFor((m) => m.kind === 'status' && m.running === false);
  for (let i = 0; i < 50 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(isAlive(pid), false, 'processo do fake-claude morreu');
});

test('erro de saída mostra stderr; CLI inexistente mostra erro', async (t) => {
  const { app, task } = await setup(t);
  const s = openStream(app, task.id);
  t.after(() => s.close());
  await request(app, 'POST', `/api/tasks/${task.id}/messages`, { body: { text: '__fail__' } });
  const err = await s.waitFor((m) => m.kind === 'error');
  assert.match(err.message, /código 2/);
  assert.match(err.detail, /falha simulada/);
  await s.waitFor((m) => m.kind === 'run_end');

  await request(app, 'PUT', '/api/settings', { body: { claudeBin: path.join(os.tmpdir(), 'nao-existe-claude') } });
  await request(app, 'POST', `/api/tasks/${task.id}/messages`, { body: { text: 'oi' } });
  const err2 = await s.waitFor((m) => m.kind === 'error' && m.seq > err.seq);
  assert.match(err2.message, /não encontrado/);
});

test('permissão no chat: Sim, Não com texto e pergunta', async (t) => {
  const { app, task } = await setup(t);
  const s = openStream(app, task.id);
  t.after(() => s.close());

  // Sim
  await request(app, 'POST', `/api/tasks/${task.id}/messages`, { body: { text: '__ask__' } });
  const p1 = await s.waitFor((m) => m.kind === 'permission');
  assert.equal(p1.toolName, 'Bash');
  assert.deepEqual(p1.input, { command: 'echo oi' });
  assert.equal(p1.status, 'pending');
  assert.equal((await request(app, 'POST', `/api/permissions/${p1.permId}`, { body: { behavior: 'allow' } })).status, 200);
  assert.equal((await request(app, 'POST', `/api/permissions/${p1.permId}`, { body: { behavior: 'allow' } })).status, 409);
  const done1 = await s.waitFor((m) => m.kind === 'event' && m.ev.type === 'assistant' && /permission:allow/.test(JSON.stringify(m.ev)));
  assert.ok(done1);
  await s.waitFor((m) => m.kind === 'run_end');
  const upd = s.messages.find((m) => m.kind === 'permission_update');
  assert.equal(upd.status, 'allowed');

  // Não, com texto livre
  const before = s.messages.length;
  await request(app, 'POST', `/api/tasks/${task.id}/messages`, { body: { text: '__ask__ de novo' } });
  const p2 = await s.waitFor((m) => m.kind === 'permission' && m.permId !== p1.permId);
  await request(app, 'POST', `/api/permissions/${p2.permId}`, { body: { behavior: 'deny', message: 'use outro comando' } });
  await s.waitFor((m) => m.kind === 'event' && /permission:deny:use outro comando/.test(JSON.stringify(m.ev)));
  await s.waitFor((m) => m.kind === 'run_end' && s.messages.indexOf(m) > before);

  // Pergunta (AskUserQuestion)
  const before2 = s.messages.length;
  await request(app, 'POST', `/api/tasks/${task.id}/messages`, { body: { text: '__question__' } });
  const p3 = await s.waitFor((m) => m.kind === 'permission' && m.toolName === 'AskUserQuestion');
  await request(app, 'POST', `/api/permissions/${p3.permId}`, { body: { behavior: 'allow', answers: { 'Qual cor?': 'Verde' } } });
  await s.waitFor((m) => m.kind === 'event' && /answer:Verde/.test(JSON.stringify(m.ev)));
  await s.waitFor((m) => m.kind === 'run_end' && s.messages.indexOf(m) > before2);

  // Estado persistido da permissão
  const entries = app.store.getEntries(task.id).filter((e) => e.kind === 'permission');
  assert.deepEqual(entries.map((e) => e.status), ['allowed', 'denied', 'allowed']);
});

test('Parar durante pedido de permissão nega e encerra', async (t) => {
  const { app, task } = await setup(t);
  const s = openStream(app, task.id);
  t.after(() => s.close());
  await request(app, 'POST', `/api/tasks/${task.id}/messages`, { body: { text: '__ask__' } });
  const p = await s.waitFor((m) => m.kind === 'permission');
  await request(app, 'POST', `/api/tasks/${task.id}/stop`, { body: {} });
  const upd = await s.waitFor((m) => m.kind === 'permission_update');
  assert.equal(upd.status, 'cancelled');
  await s.waitFor((m) => m.kind === 'run_end');
  assert.equal((await request(app, 'POST', `/api/permissions/${p.permId}`, { body: { behavior: 'allow' } })).status, 404);
});

test('renomear e excluir tarefa; remover pasta', async (t) => {
  const { app, task, folder, project } = await setup(t);
  assert.equal((await request(app, 'PATCH', `/api/tasks/${task.id}`, { body: { title: 'Novo nome' } })).json.title, 'Novo nome');
  assert.equal((await request(app, 'DELETE', `/api/tasks/${task.id}`)).status, 200);
  assert.equal((await request(app, 'GET', `/api/tasks/${task.id}`)).status, 404);
  assert.equal((await request(app, 'DELETE', `/api/folders/${folder.id}`)).status, 200);
  assert.equal((await request(app, 'GET', '/api/state')).json.folders.length, 0);
  assert.ok(fs.existsSync(project));
});
