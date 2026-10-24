#!/usr/bin/env node
'use strict';
const { spawn } = require('node:child_process');
const { createApp } = require('../src/server');

function parseArgs(argv) {
  const out = { open: true, port: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-open') out.open = false;
    else if (a === '--port') out.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) out.port = Number(a.slice(7));
  }
  return out;
}

function openBrowser(url) {
  let child;
  if (process.platform === 'win32') {
    // start trata o primeiro argumento entre aspas como título da janela.
    child = spawn('cmd', ['/c', 'start', '""', url], { windowsVerbatimArguments: true, stdio: 'ignore', detached: true, windowsHide: true });
  } else if (process.platform === 'darwin') {
    child = spawn('open', [url], { stdio: 'ignore', detached: true });
  } else {
    child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true });
  }
  child.on('error', () => console.log(`Abra no navegador: ${url}`));
  child.unref();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const envPort = Number(process.env.CCW_PORT || process.env.PORT);
  const port = Number.isInteger(opts.port) && opts.port >= 0 ? opts.port : (Number.isInteger(envPort) && envPort > 0 ? envPort : 3789);
  const app = createApp({ log: (m) => console.error(`[ccw] ${m}`) });
  const actual = await app.listen(port);
  const url = `http://127.0.0.1:${actual}/`;
  console.log(`claude-code-wrap rodando em ${url}`);
  console.log(`Dados em ${app.store.dataDir}`);
  const noOpen = !opts.open || ['1', 'true', 'yes'].includes(String(process.env.NO_OPEN || '').toLowerCase());
  if (!noOpen) openBrowser(url);

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    console.log('Encerrando…');
    app.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 7000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(`Falha ao iniciar: ${err.message}`);
  process.exit(1);
});
