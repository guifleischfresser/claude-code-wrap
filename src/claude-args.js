'use strict';

/** Modos oferecidos na UI. O CLI aceita outros, mas estes são os suportados aqui. */
const PERMISSION_MODES = ['auto', 'acceptEdits', 'manual', 'plan'];
const DEFAULT_MODE = 'auto';
const PERMISSION_TOOL = 'mcp__ccw__approve';
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function normalizeFolderSettings(input) {
  const s = input && typeof input === 'object' ? input : {};
  return {
    mode: PERMISSION_MODES.includes(s.mode) ? s.mode : DEFAULT_MODE,
    // Bypass só quando explicitamente true (nunca por valor "truthy" qualquer).
    bypass: s.bypass === true,
  };
}

/**
 * Monta os argumentos do CLI. O prompt NUNCA vai no argv: é enviado por stdin.
 * Todos os valores aqui são controlados pelo app (modo validado, id validado,
 * caminho de arquivo temporário), o que permite citar com segurança no Windows.
 */
function buildClaudeArgs({ settings, sessionId, mcpConfigPath } = {}) {
  const { mode, bypass } = normalizeFolderSettings(settings);
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
  if (bypass) {
    args.push('--dangerously-skip-permissions');
  } else {
    args.push('--permission-mode', mode);
  }
  if (sessionId) {
    if (!SESSION_ID_RE.test(sessionId)) throw new Error('session_id inválido');
    args.push('--resume', sessionId);
  }
  if (mcpConfigPath) {
    // --mcp-config é variádico; o próximo argumento começa com "--", então não há ambiguidade.
    args.push('--mcp-config', mcpConfigPath, '--permission-prompt-tool', PERMISSION_TOOL);
  }
  return args;
}

module.exports = {
  PERMISSION_MODES,
  DEFAULT_MODE,
  PERMISSION_TOOL,
  SESSION_ID_RE,
  normalizeFolderSettings,
  buildClaudeArgs,
};
