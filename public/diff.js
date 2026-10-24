/* Diff de linhas (LCS) para exibir Edit/Write/MultiEdit. Funciona no navegador e no Node (testes). */
(function (root) {
  'use strict';
  var MAX_CELLS = 4000000;

  function splitLines(s) {
    if (s === undefined || s === null || s === '') return [];
    var lines = String(s).replace(/\r\n/g, '\n').split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  /** Retorna [{ type: ' '|'-'|'+', text }] */
  function diffLines(oldText, newText) {
    var a = splitLines(oldText);
    var b = splitLines(newText);
    // Remove prefixo/sufixo iguais para reduzir a matriz.
    var start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    var endA = a.length;
    var endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
    var out = [];
    var i;
    for (i = 0; i < start; i++) out.push({ type: ' ', text: a[i] });
    var midA = a.slice(start, endA);
    var midB = b.slice(start, endB);
    var n = midA.length;
    var m = midB.length;
    if (n * m > MAX_CELLS) {
      midA.forEach(function (t) { out.push({ type: '-', text: t }); });
      midB.forEach(function (t) { out.push({ type: '+', text: t }); });
    } else {
      var dp = [];
      for (i = 0; i <= n; i++) dp.push(new Uint32Array(m + 1));
      var j;
      for (i = n - 1; i >= 0; i--) {
        for (j = m - 1; j >= 0; j--) {
          dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
      i = 0; j = 0;
      while (i < n && j < m) {
        if (midA[i] === midB[j]) { out.push({ type: ' ', text: midA[i] }); i++; j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: '-', text: midA[i] }); i++; }
        else { out.push({ type: '+', text: midB[j] }); j++; }
      }
      while (i < n) out.push({ type: '-', text: midA[i++] });
      while (j < m) out.push({ type: '+', text: midB[j++] });
    }
    for (i = endA; i < a.length; i++) out.push({ type: ' ', text: a[i] });
    return out;
  }

  /** Mantém só as linhas alteradas com `context` linhas ao redor; insere marcadores "…". */
  function withContext(lines, context) {
    var keep = new Array(lines.length).fill(false);
    lines.forEach(function (l, idx) {
      if (l.type === ' ') return;
      for (var k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) keep[k] = true;
    });
    var out = [];
    var skipped = false;
    lines.forEach(function (l, idx) {
      if (keep[idx]) { out.push(l); skipped = false; }
      else if (!skipped) { out.push({ type: '…', text: '' }); skipped = true; }
    });
    return out;
  }

  var api = { diffLines: diffLines, withContext: withContext, splitLines: splitLines };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CCWDiff = api;
})(typeof self !== 'undefined' ? self : this);
