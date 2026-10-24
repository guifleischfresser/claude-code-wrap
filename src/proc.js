'use strict';
const { spawn } = require('node:child_process');

/** Cita um argumento para a linha de comando do cmd.exe (somente valores do app). */
function quoteCmdArg(arg) {
  const s = String(arg);
  if (s !== '' && /^[A-Za-z0-9_\-.:\\/=@+,]+$/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Monta a chamada de spawn de acordo com o tipo do binário.
 * - node: process.execPath <arquivo.js> ...args
 * - cmd (Windows .cmd/.bat): shell: true com linha citada manualmente
 * - exe: spawn direto
 */
function buildSpawn(bin, args, { nodePath = process.execPath } = {}) {
  if (bin.kind === 'node') {
    return { command: nodePath, args: [bin.file, ...args], options: {} };
  }
  if (bin.kind === 'cmd') {
    const line = [bin.file, ...args].map(quoteCmdArg).join(' ');
    return { command: line, args: [], options: { shell: true, windowsVerbatimArguments: true } };
  }
  return { command: bin.file, args, options: {} };
}

/**
 * Inicia o processo. No posix usa detached para criar um grupo de processos e
 * poder matar a árvore inteira com kill(-pid).
 */
function spawnClaude(bin, args, { cwd, env, platform = process.platform } = {}) {
  const s = buildSpawn(bin, args);
  const child = spawn(s.command, s.args, {
    ...s.options,
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: platform !== 'win32',
  });
  return child;
}

/** Mata o processo e seus descendentes. */
function killTree(child, { platform = process.platform } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (!pid) return;
  if (platform === 'win32') {
    const k = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    k.on('error', () => { try { child.kill(); } catch { /* ignora */ } });
    return;
  }
  const sig = (signal) => {
    try {
      process.kill(-pid, signal);
    } catch {
      try { child.kill(signal); } catch { /* ignora */ }
    }
  };
  sig('SIGTERM');
  const t = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) sig('SIGKILL');
  }, 2000);
  t.unref();
  child.once('exit', () => clearTimeout(t));
}

module.exports = { quoteCmdArg, buildSpawn, spawnClaude, killTree };
