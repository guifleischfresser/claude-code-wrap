'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { which, resolveClaudeBin } = require('../src/which');
const { quoteCmdArg, buildSpawn } = require('../src/proc');

const fakeFs = (files) => (p) => files.includes(p);

test('Windows: acha claude.cmd pelo PATH + PATHEXT e ignora o "claude" sem extensão', () => {
  const dir = 'C:\\Users\\Fulano de Tal\\AppData\\Roaming\\npm';
  const files = [path.win32.join(dir, 'claude'), path.win32.join(dir, 'claude.cmd'), path.win32.join(dir, 'claude.ps1')];
  const env = { Path: `C:\\Windows\\system32;"${dir}"`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const r = resolveClaudeBin({ platform: 'win32', env, isFile: fakeFs(files) });
  assert.deepEqual(r, { file: path.win32.join(dir, 'claude.cmd'), kind: 'cmd' });
});

test('Windows: claude.exe é executado direto e respeita a ordem do PATH', () => {
  const a = 'C:\\a';
  const b = 'C:\\b';
  const files = [path.win32.join(a, 'claude.exe'), path.win32.join(b, 'claude.cmd')];
  const r = resolveClaudeBin({ platform: 'win32', env: { PATH: `${a};${b}` }, isFile: fakeFs(files) });
  assert.deepEqual(r, { file: path.win32.join(a, 'claude.exe'), kind: 'exe' });
});

test('Windows: caminho absoluto configurado, com e sem extensão', () => {
  const file = 'C:\\Program Files\\Claude\\claude.exe';
  assert.equal(which(file, { platform: 'win32', env: {}, isFile: fakeFs([file]) }), file);
  assert.equal(which('C:\\Program Files\\Claude\\claude', { platform: 'win32', env: {}, isFile: fakeFs([file]) }), file);
  const r = resolveClaudeBin({ configured: `"${file}"`, platform: 'win32', env: {}, isFile: fakeFs([file]) });
  assert.equal(r.kind, 'exe');
});

test('posix: PATH com ":" e CLAUDE_BIN', () => {
  const files = ['/usr/local/bin/claude'];
  assert.deepEqual(resolveClaudeBin({ platform: 'linux', env: { PATH: '/usr/bin:/usr/local/bin' }, isFile: fakeFs(files) }), { file: '/usr/local/bin/claude', kind: 'exe' });
  const r = resolveClaudeBin({ platform: 'darwin', env: { CLAUDE_BIN: '/opt/fake.js', PATH: '' }, isFile: fakeFs(['/opt/fake.js']) });
  assert.deepEqual(r, { file: '/opt/fake.js', kind: 'node' });
  assert.equal(resolveClaudeBin({ platform: 'linux', env: { PATH: '/x' }, isFile: () => false }), null);
});

test('configuração da UI tem prioridade sobre CLAUDE_BIN', () => {
  const r = resolveClaudeBin({ configured: '/ui/claude', platform: 'linux', env: { CLAUDE_BIN: '/env/claude' }, isFile: () => true });
  assert.equal(r.file, '/ui/claude');
});

test('quoteCmdArg e buildSpawn para .cmd', () => {
  assert.equal(quoteCmdArg('--verbose'), '--verbose');
  assert.equal(quoteCmdArg('C:\\Program Files (x86)\\a.json'), '"C:\\Program Files (x86)\\a.json"');
  assert.equal(quoteCmdArg('a&b'), '"a&b"');
  assert.equal(quoteCmdArg(''), '""');
  const s = buildSpawn({ file: 'C:\\Users\\Fulano de Tal\\claude.cmd', kind: 'cmd' }, ['-p', '--mcp-config', 'C:\\Temp dir\\x.json']);
  assert.equal(s.command, '"C:\\Users\\Fulano de Tal\\claude.cmd" -p --mcp-config "C:\\Temp dir\\x.json"');
  assert.deepEqual(s.args, []);
  assert.equal(s.options.shell, true);
  const n = buildSpawn({ file: '/x/fake.js', kind: 'node' }, ['-p'], { nodePath: '/usr/bin/node' });
  assert.deepEqual([n.command, n.args], ['/usr/bin/node', ['/x/fake.js', '-p']]);
});
