'use strict';
const fs = require('node:fs');
const path = require('node:path');

function defaultIsFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Lê uma variável de ambiente sem diferenciar maiúsculas (no Windows é "Path"). */
function getEnv(env, name) {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/** Classifica como o arquivo deve ser executado. */
function kindOf(file, platform) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs') return 'node';
  if (platform === 'win32' && (ext === '.cmd' || ext === '.bat')) return 'cmd';
  return 'exe';
}

/**
 * Procura um executável no PATH sem usar shell. A plataforma é injetável para teste.
 * No Windows só aceita nomes com extensão de PATHEXT (o "claude" sem extensão
 * que o npm instala ao lado do claude.cmd é um script sh e não roda no Windows).
 */
function which(name, { platform = process.platform, env = process.env, isFile = defaultIsFile } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const hasDir = name.includes('/') || (platform === 'win32' && name.includes('\\'));
  const pathExt = platform === 'win32'
    ? (getEnv(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())
    : [];
  const candidatesFor = (base) => {
    if (platform !== 'win32') return [base];
    const ext = p.extname(base).toLowerCase();
    if (ext && (pathExt.includes(ext) || ['.js', '.cjs', '.mjs'].includes(ext))) return [base];
    return pathExt.map((e) => base + e);
  };

  if (hasDir || p.isAbsolute(name)) {
    for (const c of candidatesFor(name)) if (isFile(c)) return c;
    return null;
  }
  const dirs = (getEnv(env, 'PATH') || '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  for (const rawDir of dirs) {
    const dir = rawDir.replace(/^"(.*)"$/, '$1');
    for (const c of candidatesFor(p.join(dir, name))) if (isFile(c)) return c;
  }
  return null;
}

/**
 * Resolve o binário do Claude Code: configuração da UI > env CLAUDE_BIN > "claude" no PATH.
 * @returns {{ file: string, kind: 'exe'|'cmd'|'node' } | null}
 */
function resolveClaudeBin({ configured, platform = process.platform, env = process.env, isFile = defaultIsFile } = {}) {
  const wanted = (configured && String(configured).trim()) || (getEnv(env, 'CLAUDE_BIN') || '').trim() || 'claude';
  const name = wanted.replace(/^"(.*)"$/, '$1');
  const file = which(name, { platform, env, isFile });
  if (!file) return null;
  return { file, kind: kindOf(file, platform) };
}

module.exports = { which, resolveClaudeBin, kindOf, getEnv };
