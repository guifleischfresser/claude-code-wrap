'use strict';
const { StringDecoder } = require('node:string_decoder');

/**
 * Parser de NDJSON tolerante: aceita chunks com linhas partidas (inclusive no
 * meio de um caractere UTF-8), \r\n, linhas vazias e linhas que não são JSON.
 */
class NdjsonParser {
  /**
   * @param {object} handlers
   * @param {(obj: any) => void} handlers.onObject
   * @param {(line: string, err: Error) => void} [handlers.onInvalid]
   * @param {number} [handlers.maxLineLength] linhas maiores são descartadas
   */
  constructor({ onObject, onInvalid, maxLineLength = 32 * 1024 * 1024 }) {
    this.onObject = onObject;
    this.onInvalid = onInvalid || (() => {});
    this.maxLineLength = maxLineLength;
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
  }

  push(chunk) {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      this._line(line);
    }
    if (this.buffer.length > this.maxLineLength) {
      this.onInvalid(this.buffer.slice(0, 200), new Error('linha grande demais'));
      this.buffer = '';
    }
  }

  end() {
    this.buffer += this.decoder.end();
    const rest = this.buffer;
    this.buffer = '';
    if (rest) this._line(rest);
  }

  _line(raw) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (err) {
      this.onInvalid(line, err);
      return;
    }
    if (obj === null || typeof obj !== 'object') {
      this.onInvalid(line, new Error('não é um objeto JSON'));
      return;
    }
    this.onObject(obj);
  }
}

module.exports = { NdjsonParser };
