'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildClaudeArgs, normalizeFolderSettings, PERMISSION_TOOL } = require('../src/claude-args');

const BASE = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];

test('padrão é --permission-mode auto, sem bypass', () => {
  const args = buildClaudeArgs({});
  assert.deepEqual(args, [...BASE, '--permission-mode', 'auto']);
  assert.ok(!args.includes('--dangerously-skip-permissions'));
});

test('cada modo vira --permission-mode <modo>', () => {
  for (const mode of ['auto', 'acceptEdits', 'manual', 'plan']) {
    const args = buildClaudeArgs({ settings: { mode } });
    assert.equal(args[args.indexOf('--permission-mode') + 1], mode);
  }
});

test('modo inválido cai no padrão auto', () => {
  const args = buildClaudeArgs({ settings: { mode: 'bypassPermissions' } });
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto');
});

test('bypass só quando explicitamente true', () => {
  for (const bypass of [undefined, false, 'true', 1, 'yes']) {
    assert.ok(!buildClaudeArgs({ settings: { bypass } }).includes('--dangerously-skip-permissions'), String(bypass));
  }
  const args = buildClaudeArgs({ settings: { mode: 'plan', bypass: true } });
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(!args.includes('--permission-mode'));
});

test('--resume e --mcp-config', () => {
  const args = buildClaudeArgs({ sessionId: 'abc-123', mcpConfigPath: '/tmp/x y/cfg.json' });
  assert.deepEqual(args.slice(-6), ['--resume', 'abc-123', '--mcp-config', '/tmp/x y/cfg.json', '--permission-prompt-tool', PERMISSION_TOOL]);
  assert.throws(() => buildClaudeArgs({ sessionId: 'a b; rm -rf' }));
});

test('normalizeFolderSettings', () => {
  assert.deepEqual(normalizeFolderSettings(null), { mode: 'auto', bypass: false });
  assert.deepEqual(normalizeFolderSettings({ mode: 'manual', bypass: true }), { mode: 'manual', bypass: true });
});
