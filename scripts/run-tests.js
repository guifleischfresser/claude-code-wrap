#!/usr/bin/env node
'use strict';
// Roda node --test só nos arquivos test/*.test.js (Node 20 não expande globs
// e, recebendo um diretório, também executaria as fixtures).
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const dir = path.join(__dirname, '..', 'test');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join(dir, f));
const res = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { stdio: 'inherit' });
process.exit(res.status === null ? 1 : res.status);
