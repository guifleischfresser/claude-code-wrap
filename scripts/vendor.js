#!/usr/bin/env node
'use strict';
// Copia as bibliotecas do frontend de node_modules para public/vendor.
// Os arquivos copiados também são versionados, então o app funciona offline
// mesmo que este script não rode (ex.: npm install --ignore-scripts).
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const nm = path.join(root, 'node_modules');
const out = path.join(root, 'public', 'vendor');

const files = [
  [['marked', 'lib', 'marked.umd.js'], 'marked.umd.js'],
  [['dompurify', 'dist', 'purify.min.js'], 'purify.min.js'],
  [['@highlightjs', 'cdn-assets', 'highlight.min.js'], 'highlight.min.js'],
  [['@highlightjs', 'cdn-assets', 'styles', 'github.min.css'], 'hljs-light.min.css'],
  [['@highlightjs', 'cdn-assets', 'styles', 'github-dark.min.css'], 'hljs-dark.min.css'],
  [['@fontsource', 'ibm-plex-sans', 'files', 'ibm-plex-sans-latin-400-normal.woff2'], path.join('fonts', 'plex-sans-400.woff2')],
  [['@fontsource', 'ibm-plex-sans', 'files', 'ibm-plex-sans-latin-600-normal.woff2'], path.join('fonts', 'plex-sans-600.woff2')],
  [['@fontsource', 'ibm-plex-mono', 'files', 'ibm-plex-mono-latin-400-normal.woff2'], path.join('fonts', 'plex-mono-400.woff2')],
  [['@fontsource', 'ibm-plex-mono', 'files', 'ibm-plex-mono-latin-500-normal.woff2'], path.join('fonts', 'plex-mono-500.woff2')],
];

let copied = 0;
for (const [srcParts, dest] of files) {
  const src = path.join(nm, ...srcParts);
  const target = path.join(out, dest);
  if (!fs.existsSync(src)) {
    // Sem node_modules completo (ex.: instalação --omit=dev): mantém o que já está versionado.
    continue;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(src, target);
  copied++;
}
if (process.argv.includes('--verbose')) console.log(`vendor: ${copied}/${files.length} arquivos copiados`);
