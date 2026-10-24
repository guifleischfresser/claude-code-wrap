#!/usr/bin/env node
'use strict';
/*
 * Imitação do Claude Code CLI para testes. Lê o prompt do stdin e emite stream-json.
 * Palavras no prompt mudam o comportamento:
 *   __slow__      fica rodando até ser morto (para testar o botão Parar)
 *   __fail__      escreve no stderr e sai com código 2
 *   __ask__       chama a ferramenta de permissão (Bash) pelo MCP do --mcp-config
 *   __question__  chama a permissão para AskUserQuestion
 * FAKE_CLAUDE_LOG=<arquivo> registra { args, prompt, pid } por execução.
 */
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const args = process.argv.slice(2);
const argValue = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : args[i + 1];
};

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Cliente MCP mínimo: sobe o servidor do --mcp-config e chama approve. */
async function callApprove(toolName, input) {
  const cfg = JSON.parse(fs.readFileSync(argValue('--mcp-config'), 'utf8')).mcpServers.ccw;
  const child = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (pending.has(msg.id)) pending.get(msg.id)(msg);
    }
  });
  let nextId = 1;
  const request = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '0' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  await request('tools/list', {});
  const res = await request('tools/call', { name: 'approve', arguments: { tool_name: toolName, input, tool_use_id: 'toolu_perm1' } });
  child.stdin.end();
  return JSON.parse(res.result.content[0].text);
}

async function main() {
  const prompt = await readStdin();
  const sessionId = argValue('--resume') || crypto.randomUUID();
  if (process.env.FAKE_CLAUDE_LOG) {
    fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify({ args, prompt, pid: process.pid })}\n`);
  }
  if (prompt.includes('__fail__')) {
    process.stderr.write('fake: falha simulada\n');
    process.exit(2);
  }
  const mode = args.includes('--dangerously-skip-permissions') ? 'bypassPermissions' : argValue('--permission-mode');
  out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(), model: 'fake-model', permissionMode: mode, tools: ['Edit', 'Bash'] });
  process.stdout.write('isto não é json\n');

  if (prompt.includes('__slow__')) {
    out({ type: 'stream_event', session_id: sessionId, event: { type: 'message_start', message: {} } });
    out({ type: 'stream_event', session_id: sessionId, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Trabalhando…' } } });
    setInterval(() => {}, 1000);
    return;
  }

  let answerText = '';
  if (prompt.includes('__ask__')) {
    const d = await callApprove('Bash', { command: 'echo oi' });
    answerText = ` permission:${d.behavior}${d.message ? `:${d.message}` : ''}`;
  } else if (prompt.includes('__question__')) {
    const q = { questions: [{ question: 'Qual cor?', header: 'Cor', options: [{ label: 'Azul' }, { label: 'Verde' }], multiSelect: false }] };
    const d = await callApprove('AskUserQuestion', q);
    answerText = ` answer:${d.behavior === 'allow' ? d.updatedInput.answers['Qual cor?'] : 'deny'}`;
  }

  const text = `Olá! Recebi: ${prompt.trim().slice(0, 40)}${answerText}`;
  out({ type: 'stream_event', session_id: sessionId, event: { type: 'message_start', message: {} } });
  // Escreve uma linha em dois pedaços para exercitar linhas parciais.
  const delta = JSON.stringify({ type: 'stream_event', session_id: sessionId, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, 5) } } });
  process.stdout.write(delta.slice(0, 20));
  await sleep(20);
  process.stdout.write(`${delta.slice(20)}\n`);
  out({ type: 'stream_event', session_id: sessionId, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(5) } } });
  out({ type: 'assistant', session_id: sessionId, message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text }] } });
  out({ type: 'assistant', session_id: sessionId, message: { id: 'msg_2', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Edit', input: { file_path: 'a.txt', old_string: 'um\ndois', new_string: 'um\nDOIS' } }] } });
  out({ type: 'user', session_id: sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Arquivo atualizado' }] }, tool_use_result: { big: 'x' } });
  out({ type: 'assistant', session_id: sessionId, message: { id: 'msg_3', role: 'assistant', content: [{ type: 'text', text: 'Pronto.' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1234, num_turns: 2, total_cost_usd: 0.0123, result: 'Pronto.', session_id: sessionId });
}

main().catch((err) => {
  process.stderr.write(`fake: ${err.stack}\n`);
  process.exit(1);
});
