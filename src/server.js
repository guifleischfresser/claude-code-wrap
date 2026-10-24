'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Store, defaultDataDir } = require('./store');
const { RunManager } = require('./runner');
const { PERMISSION_MODES } = require('./claude-args');
const { resolveClaudeBin } = require('./which');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BODY = 5 * 1024 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function securityHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Corpo grande demais'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        const obj = JSON.parse(text);
        resolve(obj && typeof obj === 'object' ? obj : {});
      } catch {
        reject(new HttpError(400, 'JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Normaliza o caminho digitado/colado pelo usuário. */
function cleanFolderPath(input) {
  let p = String(input || '').trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) p = p.slice(1, -1).trim();
  return p;
}

function folderView(store, runs, folder) {
  return {
    id: folder.id,
    path: folder.path,
    name: folder.name,
    settings: folder.settings,
    tasks: store.listTasks(folder.id).map((t) => ({
      id: t.id,
      title: t.title,
      updatedAt: t.updatedAt,
      hasSession: Boolean(t.sessionId),
      running: runs.isRunning(t.id),
    })),
  };
}

/**
 * Cria o app. Não começa a escutar até listen() ser chamado.
 * @param {object} [o]
 * @param {string} [o.dataDir]
 * @param {string} [o.host]
 * @param {(msg: string) => void} [o.log]
 * @param {NodeJS.ProcessEnv} [o.env]
 */
function createApp({ dataDir = defaultDataDir(), host = '127.0.0.1', log = () => {}, env = process.env, storeDebounceMs } = {}) {
  const store = new Store({ dataDir, debounceMs: storeDebounceMs });
  const token = crypto.randomBytes(24).toString('hex');
  let port = 0;
  const runs = new RunManager({ store, log, env, getBaseUrl: () => `http://127.0.0.1:${port}` });
  const indexTemplate = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');

  const allowedHosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = () => new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  function serveStatic(req, res, pathname) {
    if (pathname === '/' || pathname === '/index.html') {
      const html = indexTemplate.replace('__CCW_TOKEN__', token);
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    let rel;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, 'URL inválida');
    }
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'Não encontrado');
    let stat;
    try { stat = fs.statSync(file); } catch { stat = null; }
    if (!stat || !stat.isFile()) throw new HttpError(404, 'Não encontrado');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
    return undefined;
  }

  function openSse(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    const ping = setInterval(() => res.write(': ping\n\n'), 15000);
    ping.unref();
    req.on('close', () => clearInterval(ping));
    return send;
  }

  function requireTask(id) {
    const task = store.getTask(id);
    if (!task) throw new HttpError(404, 'Tarefa não encontrada');
    return task;
  }

  function requireFolder(id) {
    const folder = store.getFolder(id);
    if (!folder) throw new HttpError(404, 'Pasta não encontrada');
    return folder;
  }

  function stateView() {
    const settings = store.getSettings();
    const bin = resolveClaudeBin({ configured: settings.claudeBin, env });
    return {
      folders: store.listFolders().map((f) => folderView(store, runs, f)),
      settings,
      envClaudeBin: env.CLAUDE_BIN || '',
      claudeResolved: bin ? bin.file : null,
      modes: PERMISSION_MODES,
    };
  }

  // [método, regex, handler(req, res, params, url)]
  const routes = [
    ['GET', /^\/api\/state$/, (req, res) => sendJson(res, 200, stateView())],

    ['PUT', /^\/api\/settings$/, async (req, res) => {
      const body = await readBody(req);
      store.updateSettings({ claudeBin: typeof body.claudeBin === 'string' ? body.claudeBin : '' });
      runs.emitGlobal({ type: 'state' });
      sendJson(res, 200, stateView());
    }],

    ['POST', /^\/api\/folders$/, async (req, res) => {
      const body = await readBody(req);
      const p = cleanFolderPath(body.path);
      if (!p) throw new HttpError(400, 'Informe o caminho da pasta.');
      if (!path.isAbsolute(p)) throw new HttpError(400, 'Use um caminho absoluto (ex.: C:\\projetos\\app ou /home/voce/app).');
      const resolved = path.resolve(p);
      let stat;
      try { stat = fs.statSync(resolved); } catch { stat = null; }
      if (!stat) throw new HttpError(400, 'Pasta não encontrada.');
      if (!stat.isDirectory()) throw new HttpError(400, 'O caminho não é uma pasta.');
      const folder = store.addFolder(resolved);
      runs.emitGlobal({ type: 'state' });
      sendJson(res, 200, folderView(store, runs, folder));
    }],

    ['DELETE', /^\/api\/folders\/([\w-]+)$/, (req, res, [id]) => {
      requireFolder(id);
      for (const t of store.listTasks(id)) runs.stop(t.id);
      store.removeFolder(id);
      runs.emitGlobal({ type: 'state' });
      sendJson(res, 200, { ok: true });
    }],

    ['PUT', /^\/api\/folders\/([\w-]+)\/settings$/, async (req, res, [id]) => {
      requireFolder(id);
      const body = await readBody(req);
      const patch = {};
      if (body.mode !== undefined) {
        if (!PERMISSION_MODES.includes(body.mode)) throw new HttpError(400, 'Modo de permissão inválido');
        patch.mode = body.mode;
      }
      if (body.bypass !== undefined) patch.bypass = body.bypass === true;
      const folder = store.updateFolderSettings(id, patch);
      runs.emitGlobal({ type: 'state' });
      sendJson(res, 200, folderView(store, runs, folder));
    }],

    ['POST', /^\/api\/folders\/([\w-]+)\/tasks$/, async (req, res, [id]) => {
      requireFolder(id);
      const body = await readBody(req);
      const task = store.createTask(id, body.title);
      runs.emitGlobal({ type: 'state' });
      sendJson(res, 200, task);
    }],

    ['GET', /^\/api\/tasks\/([\w-]+)$/, (req, res, [id]) => {
      requireTask(id);
      sendJson(res, 200, runs.snapshot(id));
    }],

    ['PATCH', /^\/api\/tasks\/([\w-]+)$/, async (req, res, [id]) => {
      requireTask(id);
      const body = await readBody(req);
      if (typeof body.title !== 'string' || !body.title.trim()) throw new HttpError(400, 'Título vazio');
      const task = store.updateTask(id, { title: body.title });
      runs.emitGlobal({ type: 'state' });
      sendJson(res, 200, task);
    }],

    ['DELETE', /^\/api\/tasks\/([\w-]+)$/, (req, res, [id]) => {
      requireTask(id);
      runs.stop(id);
      store.deleteTask(id);
      runs.emit(id, { kind: 'deleted' });
      runs.emitGlobal({ type: 'state' });
      sendJson(res, 200, { ok: true });
    }],

    ['GET', /^\/api\/tasks\/([\w-]+)\/stream$/, (req, res, [id]) => {
      requireTask(id);
      const send = openSse(req, res);
      send(runs.snapshot(id));
      const off = runs.subscribe(id, send);
      req.on('close', off);
    }],

    ['GET', /^\/api\/events$/, (req, res) => {
      const send = openSse(req, res);
      send({ type: 'hello' });
      const off = runs.subscribeGlobal(send);
      req.on('close', off);
    }],

    ['POST', /^\/api\/tasks\/([\w-]+)\/messages$/, async (req, res, [id]) => {
      requireTask(id);
      const body = await readBody(req);
      const text = typeof body.text === 'string' ? body.text : '';
      if (!text.trim()) throw new HttpError(400, 'Mensagem vazia');
      const result = runs.start(id, text);
      sendJson(res, 200, result);
    }],

    ['POST', /^\/api\/tasks\/([\w-]+)\/stop$/, (req, res, [id]) => {
      requireTask(id);
      sendJson(res, 200, { stopped: runs.stop(id) });
    }],

    ['POST', /^\/api\/permissions\/([\w-]+)$/, async (req, res, [id]) => {
      const body = await readBody(req);
      if (body.behavior !== 'allow' && body.behavior !== 'deny') throw new HttpError(400, 'Decisão inválida');
      sendJson(res, 200, runs.decide(id, body));
    }],
  ];

  async function handleInternal(req, res) {
    const runToken = req.headers['x-ccw-run-token'];
    const body = await readBody(req);
    const result = await runs.handlePermissionRequest(body, runToken);
    sendJson(res, 200, result);
  }

  async function handle(req, res) {
    securityHeaders(res);
    // Proteção contra DNS rebinding: só aceita Host local na porta certa.
    const hostHeader = String(req.headers.host || '').toLowerCase();
    if (!allowedHosts().has(hostHeader)) throw new HttpError(421, 'Host não permitido');

    const url = new URL(req.url, `http://${hostHeader}`);
    const pathname = url.pathname;
    const origin = req.headers.origin;
    const safeMethod = req.method === 'GET' || req.method === 'HEAD';
    if (origin !== undefined && !allowedOrigins().has(origin)) throw new HttpError(403, 'Origem não permitida');

    if (pathname === '/api/internal/permission') {
      if (req.method !== 'POST') throw new HttpError(405, 'Método não permitido');
      if (origin !== undefined) throw new HttpError(403, 'Origem não permitida');
      return handleInternal(req, res);
    }

    if (pathname.startsWith('/api/')) {
      const given = req.headers['x-ccw-token'] || url.searchParams.get('token') || '';
      if (!safeEqual(given, token)) throw new HttpError(401, 'Token inválido');
      if (!safeMethod) {
        const ct = String(req.headers['content-type'] || '');
        if (req.method !== 'DELETE' && !ct.startsWith('application/json')) throw new HttpError(415, 'Use application/json');
      }
      for (const [method, re, fn] of routes) {
        if (method !== req.method) continue;
        const m = re.exec(pathname);
        if (m) return fn(req, res, m.slice(1), url);
      }
      throw new HttpError(404, 'Rota não encontrada');
    }

    if (!safeMethod) throw new HttpError(405, 'Método não permitido');
    return serveStatic(req, res, pathname);
  }

  const server = http.createServer((req, res) => {
    Promise.resolve()
      .then(() => handle(req, res))
      .catch((err) => {
        const status = err.status || 500;
        if (status >= 500) log(`erro: ${err.message}`);
        if (res.headersSent) {
          res.end();
          return;
        }
        sendJson(res, status, { error: status >= 500 ? 'Erro interno' : err.message });
      });
  });
  // Pedidos de permissão ficam abertos (long-poll); não derrube por timeout.
  server.requestTimeout = 0;
  server.headersTimeout = 30000;

  function listenOn(p) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(server.address().port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(p, host);
    });
  }

  /** Escuta na porta pedida; se ocupada, tenta as próximas. */
  async function listen(wantedPort = 3789, { tries = 20 } = {}) {
    for (let i = 0; ; i++) {
      const p = wantedPort === 0 ? 0 : wantedPort + i;
      try {
        port = await listenOn(p);
        return port;
      } catch (err) {
        if (err.code !== 'EADDRINUSE' || wantedPort === 0 || i >= tries - 1) throw err;
      }
    }
  }

  async function close() {
    runs.stopAll();
    // Espera os processos terminarem (com limite) para o histórico ficar consistente.
    const deadline = Date.now() + 5000;
    while (runs.runs.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    store.flush();
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (server.closeAllConnections) server.closeAllConnections();
    });
  }

  return {
    server,
    store,
    runs,
    token,
    listen,
    close,
    get port() { return port; },
    get url() { return `http://127.0.0.1:${port}`; },
  };
}

module.exports = { createApp, cleanFolderPath, CSP };
