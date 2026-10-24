#!/usr/bin/env node
'use strict';
/*
 * Servidor MCP (stdio) que o Claude Code usa como --permission-prompt-tool.
 * Protocolo JSON-RPC 2.0, uma mensagem por linha em stdin/stdout.
 * A ferramenta "approve" repassa o pedido ao app (HTTP local) e espera a
 * decisão do usuário no chat. stdout é reservado ao protocolo.
 *
 * Variáveis de ambiente (vindas do campo "env" do --mcp-config):
 *   CCW_URL     http://127.0.0.1:<porta>
 *   CCW_TOKEN   token aleatório desta execução (nunca registrado em log)
 *   CCW_RUN_ID  id da execução
 */
const http = require('node:http');
const crypto = require('node:crypto');

const SERVER_INFO = { name: 'ccw', version: '0.1.0' };
const DEFAULT_PROTOCOL = '2024-11-05';

const TOOL = {
  name: 'approve',
  description: 'Pede ao usuário, na interface do claude-code-wrap, permissão para usar uma ferramenta ou respostas a perguntas.',
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string', description: 'Ferramenta que pede permissão' },
      input: { type: 'object', description: 'Entrada da ferramenta' },
      tool_use_id: { type: 'string', description: 'Id do uso da ferramenta' },
    },
    required: ['tool_name', 'input'],
  },
};

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function debug(msg) {
  if (process.env.CCW_MCP_DEBUG) process.stderr.write(`[ccw-mcp] ${msg}\n`);
}

function postJson(url, body, token) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': data.length,
        'x-ccw-run-token': token,
      },
      timeout: 120000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        try {
          resolve(JSON.parse(text));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

/** Pergunta ao app e repete (long-poll) até haver decisão. */
async function askApp(args) {
  const base = process.env.CCW_URL;
  const token = process.env.CCW_TOKEN || '';
  const runId = process.env.CCW_RUN_ID || '';
  if (!base) return { behavior: 'deny', message: 'claude-code-wrap: servidor de permissões não configurado' };
  const requestId = crypto.randomUUID();
  const body = {
    runId,
    requestId,
    tool_name: args.tool_name,
    input: args.input && typeof args.input === 'object' ? args.input : {},
    tool_use_id: args.tool_use_id || null,
  };
  let failures = 0;
  for (;;) {
    try {
      const res = await postJson(`${base}/api/internal/permission`, body, token);
      failures = 0;
      if (res && res.decision) return res.decision;
      // { status: 'pending' } -> pergunta de novo
    } catch (err) {
      debug(`falha ao contatar o app: ${err.message}`);
      if (++failures >= 3) return { behavior: 'deny', message: 'claude-code-wrap indisponível; permissão negada' };
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case 'initialize':
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || DEFAULT_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return undefined;
    case 'ping':
      return isRequest ? send({ jsonrpc: '2.0', id, result: {} }) : undefined;
    case 'tools/list':
      return send({ jsonrpc: '2.0', id, result: { tools: [TOOL] } });
    case 'tools/call': {
      const name = params && params.name;
      if (name !== TOOL.name) {
        return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Ferramenta desconhecida: ${name}` } });
      }
      const decision = await askApp((params && params.arguments) || {});
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(decision) }] },
      });
    }
    default:
      if (isRequest) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Método não suportado: ${method}` } });
      return undefined;
  }
}

function main() {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      handle(msg).catch((err) => {
        debug(`erro: ${err.message}`);
        if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Erro interno' } });
      });
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

if (require.main === module) main();

module.exports = { TOOL };
