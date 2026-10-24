'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { NdjsonParser } = require('./ndjson');
const { buildClaudeArgs, SESSION_ID_RE } = require('./claude-args');
const { resolveClaudeBin } = require('./which');
const { spawnClaude, killTree } = require('./proc');
const { DEFAULT_TITLE } = require('./store');

const MCP_SCRIPT = path.join(__dirname, '..', 'bin', 'permission-mcp.js');
const STDERR_TAIL = 4000;
const MAX_TOOL_RESULT = 30000;
const PERMISSION_POLL_MS = 25000;
const KEPT_SYSTEM_SUBTYPES = new Set(['init', 'compact_boundary']);

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function truncate(s, max) {
  return s.length > max ? `${s.slice(0, max)}\n… [truncado: ${s.length - max} caracteres]` : s;
}

/** Limita o tamanho dos tool_result guardados no histórico (Read de arquivos grandes etc.). */
function compactEvent(ev) {
  if (ev.type !== 'user' || !ev.message || !Array.isArray(ev.message.content)) return ev;
  const content = ev.message.content.map((block) => {
    if (!block || block.type !== 'tool_result') return block;
    if (typeof block.content === 'string') return { ...block, content: truncate(block.content, MAX_TOOL_RESULT) };
    if (Array.isArray(block.content)) {
      return {
        ...block,
        content: block.content.map((c) => {
          if (c && c.type === 'text' && typeof c.text === 'string') return { ...c, text: truncate(c.text, MAX_TOOL_RESULT) };
          if (c && c.type === 'image') return { type: 'text', text: '[imagem omitida]' };
          return c;
        }),
      };
    }
    return block;
  });
  // tool_use_result duplica o conteúdo; não precisamos dele para renderizar.
  const { tool_use_result: _omit, ...rest } = ev;
  return { ...rest, message: { ...ev.message, content } };
}

function titleFrom(text) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 60 ? `${line.slice(0, 57)}…` : line || DEFAULT_TITLE;
}

function buildDecision(perm, { behavior, message, answers }) {
  if (behavior === 'allow') {
    const updatedInput = { ...(perm.input || {}) };
    if (answers && typeof answers === 'object') {
      const clean = {};
      for (const [k, v] of Object.entries(answers)) clean[String(k)] = String(v);
      updatedInput.answers = clean;
    }
    return { behavior: 'allow', updatedInput };
  }
  const msg = typeof message === 'string' && message.trim() ? message.trim() : 'Usuário negou';
  return { behavior: 'deny', message: msg };
}

class RunManager {
  /**
   * @param {object} o
   * @param {import('./store').Store} o.store
   * @param {() => string} o.getBaseUrl URL do próprio servidor (para o MCP)
   * @param {(msg: string) => void} [o.log]
   */
  constructor({ store, getBaseUrl, log = () => {}, env = process.env }) {
    this.store = store;
    this.getBaseUrl = getBaseUrl;
    this.log = log;
    this.env = env;
    this.runs = new Map(); // taskId -> run
    this.runsById = new Map(); // runId -> run
    this.permissions = new Map(); // permId -> perm
    this.permByRequest = new Map(); // requestId -> perm
    this.subscribers = new Map(); // taskId -> Set<fn>
    this.globalSubs = new Set();
  }

  // ---------- assinaturas (SSE) ----------
  subscribe(taskId, fn) {
    if (!this.subscribers.has(taskId)) this.subscribers.set(taskId, new Set());
    this.subscribers.get(taskId).add(fn);
    return () => {
      const set = this.subscribers.get(taskId);
      if (set) {
        set.delete(fn);
        if (!set.size) this.subscribers.delete(taskId);
      }
    };
  }

  subscribeGlobal(fn) {
    this.globalSubs.add(fn);
    return () => this.globalSubs.delete(fn);
  }

  emit(taskId, payload) {
    const set = this.subscribers.get(taskId);
    if (set) for (const fn of set) fn(payload);
  }

  emitGlobal(payload) {
    for (const fn of this.globalSubs) fn(payload);
  }

  snapshot(taskId) {
    const run = this.runs.get(taskId);
    return {
      kind: 'snapshot',
      task: this.store.getTask(taskId),
      entries: this.store.getEntries(taskId),
      running: Boolean(run),
      runId: run ? run.id : null,
      partial: run ? run.partial : '',
    };
  }

  isRunning(taskId) {
    return this.runs.has(taskId);
  }

  _append(taskId, entry) {
    const stored = this.store.appendEntry(taskId, entry);
    if (stored) this.emit(taskId, stored);
    return stored;
  }

  _status(taskId) {
    const running = this.isRunning(taskId);
    this.emit(taskId, { kind: 'status', running, runId: running ? this.runs.get(taskId).id : null });
    this.emitGlobal({ type: 'status', taskId, running });
  }

  // ---------- execução ----------
  start(taskId, text) {
    const task = this.store.getTask(taskId);
    if (!task) throw Object.assign(new Error('Tarefa não encontrada'), { status: 404 });
    if (this.runs.has(taskId)) throw Object.assign(new Error('Esta tarefa já está em execução'), { status: 409 });
    const folder = this.store.getFolder(task.folderId);
    if (!folder) throw Object.assign(new Error('Pasta não encontrada'), { status: 404 });

    this._append(taskId, { kind: 'user', text });
    if (task.title === DEFAULT_TITLE) {
      this.store.updateTask(taskId, { title: titleFrom(text) });
      this.emitGlobal({ type: 'state' });
    }

    const fail = (message, detail) => {
      this._append(taskId, { kind: 'error', message, detail: detail || null });
      return { started: false };
    };

    let stat = null;
    try { stat = fs.statSync(folder.path); } catch { /* inexistente */ }
    if (!stat || !stat.isDirectory()) return fail(`A pasta não existe mais: ${folder.path}`);

    const bin = resolveClaudeBin({ configured: this.store.getSettings().claudeBin, env: this.env });
    if (!bin) {
      return fail('Claude Code CLI não encontrado.',
        'Instale com "npm install -g @anthropic-ai/claude-code" e faça login, ou informe o caminho do binário em Configurações (ou na variável CLAUDE_BIN).');
    }

    const sessionId = task.sessionId && SESSION_ID_RE.test(task.sessionId) ? task.sessionId : null;
    const run = {
      id: crypto.randomUUID(),
      taskId,
      token: crypto.randomBytes(32).toString('hex'),
      mcpConfigPath: null,
      child: null,
      partial: '',
      stderrTail: '',
      stopped: false,
      finished: false,
      spawnError: null,
    };

    run.mcpConfigPath = path.join(os.tmpdir(), `ccw-mcp-${run.id}.json`);
    const mcpConfig = {
      mcpServers: {
        ccw: {
          type: 'stdio',
          command: process.execPath,
          args: [MCP_SCRIPT],
          env: { CCW_URL: this.getBaseUrl(), CCW_TOKEN: run.token, CCW_RUN_ID: run.id },
        },
      },
    };
    try {
      fs.writeFileSync(run.mcpConfigPath, JSON.stringify(mcpConfig), { mode: 0o600 });
    } catch (err) {
      return fail('Não foi possível criar a configuração MCP temporária.', err.message);
    }

    const args = buildClaudeArgs({ settings: folder.settings, sessionId, mcpConfigPath: run.mcpConfigPath });
    const env = { ...this.env };
    // A espera pela resposta do usuário pode demorar; evita timeout da ferramenta MCP.
    if (!env.MCP_TOOL_TIMEOUT) env.MCP_TOOL_TIMEOUT = String(24 * 60 * 60 * 1000);

    this.runs.set(taskId, run);
    this.runsById.set(run.id, run);
    this._append(taskId, { kind: 'run_start', runId: run.id, resume: Boolean(sessionId), mode: folder.settings.bypass ? 'bypass' : folder.settings.mode });
    this._status(taskId);

    let child;
    try {
      child = spawnClaude(bin, args, { cwd: folder.path, env });
    } catch (err) {
      run.spawnError = err;
      this._finish(run, null, null);
      return { started: false };
    }
    run.child = child;

    const parser = new NdjsonParser({
      onObject: (ev) => this._onEvent(run, ev),
      onInvalid: (line) => this.log(`debug: linha não-JSON ignorada (${line.length} chars)`),
    });
    run.parser = parser;
    child.stdout.on('data', (c) => parser.push(c));
    child.stderr.on('data', (c) => {
      run.stderrTail = (run.stderrTail + c.toString('utf8')).slice(-STDERR_TAIL);
    });
    child.stdin.on('error', () => { /* processo pode fechar stdin cedo */ });
    child.on('error', (err) => {
      run.spawnError = err;
      if (!child.pid) this._finish(run, null, null);
    });
    child.on('close', (code, signal) => this._finish(run, code, signal));
    child.stdin.end(text, 'utf8');
    return { started: true, runId: run.id };
  }

  _onEvent(run, ev) {
    if (run.finished) return;
    const taskId = run.taskId;
    if (ev.type === 'stream_event') {
      const e = ev.event || {};
      if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta' && typeof e.delta.text === 'string') {
        run.partial += e.delta.text;
        this.emit(taskId, { kind: 'partial', runId: run.id, text: e.delta.text });
      } else if (e.type === 'message_start') {
        if (run.partial) this.emit(taskId, { kind: 'partial_reset', runId: run.id });
        run.partial = '';
      }
      return;
    }
    if (ev.type === 'system' && !KEPT_SYSTEM_SUBTYPES.has(ev.subtype)) return;
    if ((ev.type === 'system' || ev.type === 'result') && typeof ev.session_id === 'string' && SESSION_ID_RE.test(ev.session_id)) {
      const task = this.store.getTask(taskId);
      if (task && task.sessionId !== ev.session_id) this.store.updateTask(taskId, { sessionId: ev.session_id });
    }
    if (ev.type === 'assistant') run.partial = '';
    this._append(taskId, { kind: 'event', runId: run.id, ev: compactEvent(ev) });
  }

  _finish(run, code, signal) {
    if (run.finished) return;
    if (run.parser) run.parser.end();
    run.finished = true;
    const taskId = run.taskId;
    if (run.mcpConfigPath) {
      try { fs.unlinkSync(run.mcpConfigPath); } catch { /* ignora */ }
    }
    for (const perm of this.permissions.values()) {
      if (perm.runId === run.id && perm.status === 'pending') {
        this._resolvePermission(perm, { behavior: 'deny', message: 'Execução interrompida pelo usuário' }, 'cancelled');
      }
    }
    if (this.store.getTask(taskId)) {
      if (run.spawnError) {
        const notFound = run.spawnError.code === 'ENOENT';
        this._append(taskId, {
          kind: 'error',
          message: notFound ? 'Claude Code CLI não encontrado.' : 'Não foi possível iniciar o Claude Code.',
          detail: run.spawnError.message,
        });
      } else if (run.stopped) {
        this._append(taskId, { kind: 'notice', text: 'Execução interrompida.' });
      } else if (code !== 0) {
        this._append(taskId, {
          kind: 'error',
          message: `O Claude Code terminou com código ${code === null ? signal : code}.`,
          detail: run.stderrTail.trim() || null,
        });
      }
      this._append(taskId, { kind: 'run_end', runId: run.id, code, signal, stopped: run.stopped });
    }
    this.runs.delete(taskId);
    this.runsById.delete(run.id);
    for (const [id, perm] of this.permissions) {
      if (perm.runId === run.id) {
        this.permissions.delete(id);
        this.permByRequest.delete(perm.requestId);
      }
    }
    this.store.flush();
    this._status(taskId);
  }

  stop(taskId) {
    const run = this.runs.get(taskId);
    if (!run) return false;
    run.stopped = true;
    for (const perm of this.permissions.values()) {
      if (perm.runId === run.id && perm.status === 'pending') {
        this._resolvePermission(perm, { behavior: 'deny', message: 'Execução interrompida pelo usuário' }, 'cancelled');
      }
    }
    if (run.child) killTree(run.child);
    return true;
  }

  stopAll() {
    for (const taskId of [...this.runs.keys()]) this.stop(taskId);
  }

  // ---------- permissões ----------
  /**
   * Chamado pelo MCP (long-poll). Resolve com { decision } ou { status: 'pending' }.
   */
  handlePermissionRequest(body, token, { pollMs = PERMISSION_POLL_MS } = {}) {
    const run = body && typeof body.runId === 'string' ? this.runsById.get(body.runId) : null;
    if (!run || !safeEqual(token || '', run.token)) {
      return Promise.reject(Object.assign(new Error('não autorizado'), { status: 403 }));
    }
    if (run.finished || run.stopped) {
      return Promise.resolve({ decision: { behavior: 'deny', message: 'Execução interrompida pelo usuário' } });
    }
    const requestId = typeof body.requestId === 'string' ? body.requestId.slice(0, 100) : crypto.randomUUID();
    let perm = this.permByRequest.get(requestId);
    if (perm && perm.runId !== run.id) {
      return Promise.reject(Object.assign(new Error('não autorizado'), { status: 403 }));
    }
    if (!perm) {
      perm = {
        id: crypto.randomUUID(),
        requestId,
        runId: run.id,
        taskId: run.taskId,
        toolName: String(body.tool_name || 'desconhecida'),
        input: body.input && typeof body.input === 'object' ? body.input : {},
        toolUseId: body.tool_use_id || null,
        status: 'pending',
        decision: null,
        waiters: new Set(),
      };
      this.permissions.set(perm.id, perm);
      this.permByRequest.set(requestId, perm);
      this._append(run.taskId, {
        kind: 'permission',
        runId: run.id,
        permId: perm.id,
        toolName: perm.toolName,
        input: perm.input,
        toolUseId: perm.toolUseId,
        status: 'pending',
      });
      this.emitGlobal({ type: 'permission', taskId: run.taskId });
    }
    if (perm.decision) return Promise.resolve({ decision: perm.decision });
    return new Promise((resolve) => {
      const waiter = (decision) => {
        clearTimeout(timer);
        perm.waiters.delete(waiter);
        resolve({ decision });
      };
      const timer = setTimeout(() => {
        perm.waiters.delete(waiter);
        resolve({ status: 'pending' });
      }, pollMs);
      perm.waiters.add(waiter);
    });
  }

  /** Decisão vinda da UI. */
  decide(permId, choice) {
    const perm = this.permissions.get(permId);
    if (!perm) throw Object.assign(new Error('Pedido de permissão não encontrado ou já encerrado'), { status: 404 });
    if (perm.status !== 'pending') throw Object.assign(new Error('Pedido já respondido'), { status: 409 });
    const decision = buildDecision(perm, choice || {});
    this._resolvePermission(perm, decision, decision.behavior === 'allow' ? 'allowed' : 'denied', choice);
    return { status: perm.status };
  }

  _resolvePermission(perm, decision, status, choice) {
    perm.decision = decision;
    perm.status = status;
    const response = {};
    if (choice && choice.answers) response.answers = decision.updatedInput && decision.updatedInput.answers;
    if (decision.behavior === 'deny') response.message = decision.message;
    this.store.patchEntry(perm.taskId, (e) => e.kind === 'permission' && e.permId === perm.id, { status, response });
    this.emit(perm.taskId, { kind: 'permission_update', permId: perm.id, status, response });
    for (const w of [...perm.waiters]) w(decision);
  }
}

module.exports = { RunManager, buildDecision, compactEvent, titleFrom, MCP_SCRIPT };
