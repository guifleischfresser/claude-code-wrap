'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'bin', 'permission-mcp.js');

function startMcp(env) {
  const child = spawn(process.execPath, [SCRIPT], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiting = new Map();
  const lines = [];
  child.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      lines.push(msg);
      if (waiting.has(msg.id)) waiting.get(msg.id)(msg);
    }
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve) => {
    const myId = ++id;
    waiting.set(myId, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: myId, method, params })}\n`);
  });
  const notify = (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  return { child, request, notify, lines };
}

function testServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('MCP: initialize, tools/list, tools/call com long-poll', async () => {
  const seen = [];
  let calls = 0;
  const server = await testServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ url: req.url, token: req.headers['x-ccw-run-token'], body: JSON.parse(body) });
      calls++;
      res.setHeader('content-type', 'application/json');
      // Primeira resposta: ainda pendente; segunda: decisão.
      if (calls === 1) return res.end(JSON.stringify({ status: 'pending' }));
      return res.end(JSON.stringify({ decision: { behavior: 'allow', updatedInput: { command: 'ls' } } }));
    });
  });
  const { port } = server.address();
  const mcp = startMcp({ CCW_URL: `http://127.0.0.1:${port}`, CCW_TOKEN: 'tok123', CCW_RUN_ID: 'run1' });
  try {
    const init = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.equal(init.result.serverInfo.name, 'ccw');
    mcp.notify('notifications/initialized');

    const init2 = await mcp.request('initialize', {});
    assert.equal(init2.result.protocolVersion, '2024-11-05');

    const list = await mcp.request('tools/list', {});
    assert.equal(list.result.tools.length, 1);
    assert.equal(list.result.tools[0].name, 'approve');
    assert.ok(list.result.tools[0].inputSchema.properties.tool_name);

    const call = await mcp.request('tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'tu1' } });
    assert.equal(call.result.content.length, 1);
    assert.equal(call.result.content[0].type, 'text');
    assert.deepEqual(JSON.parse(call.result.content[0].text), { behavior: 'allow', updatedInput: { command: 'ls' } });

    assert.equal(seen.length, 2);
    assert.equal(seen[0].url, '/api/internal/permission');
    assert.equal(seen[0].token, 'tok123');
    assert.equal(seen[0].body.runId, 'run1');
    assert.equal(seen[0].body.tool_name, 'Bash');
    assert.equal(seen[0].body.tool_use_id, 'tu1');
    assert.equal(seen[0].body.requestId, seen[1].body.requestId, 'mesmo requestId no long-poll');

    const unknown = await mcp.request('nada/disso', {});
    assert.equal(unknown.error.code, -32601);
    const badTool = await mcp.request('tools/call', { name: 'outra', arguments: {} });
    assert.ok(badTool.error);
    // Notificações não geram resposta.
    assert.ok(mcp.lines.every((l) => l.id !== undefined));
  } finally {
    mcp.child.kill();
    server.close();
  }
});

test('MCP: app fora do ar => deny', async () => {
  const server = await testServer(() => {});
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  const mcp = startMcp({ CCW_URL: `http://127.0.0.1:${port}`, CCW_TOKEN: 'x', CCW_RUN_ID: 'r' });
  try {
    await mcp.request('initialize', {});
    const call = await mcp.request('tools/call', { name: 'approve', arguments: { tool_name: 'Bash', input: {} } });
    assert.equal(JSON.parse(call.result.content[0].text).behavior, 'deny');
  } finally {
    mcp.child.kill();
  }
});
