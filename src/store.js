'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { normalizeFolderSettings } = require('./claude-args');

const DEFAULT_TITLE = 'Nova tarefa';
const STATE_VERSION = 1;

function defaultDataDir(env = process.env) {
  return env.CCW_DATA_DIR ? path.resolve(env.CCW_DATA_DIR) : path.join(os.homedir(), '.claude-code-wrap');
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Escrita atômica: grava num .tmp e renomeia por cima (com retentativas no Windows). */
function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        try { fs.unlinkSync(tmp); } catch { /* ignora */ }
        throw err;
      }
      sleepSync(20 * (attempt + 1));
    }
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    // Arquivo corrompido: guarda uma cópia e recomeça, sem derrubar o app.
    try { fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* ignora */ }
    return fallback;
  }
}

/**
 * Persistência em JSON. state.json guarda pastas, tarefas (metadados) e
 * configurações; cada tarefa tem seu histórico em tasks/<id>.json.
 * Gravações são agrupadas (debounce) e podem ser forçadas com flush().
 */
class Store {
  constructor({ dataDir = defaultDataDir(), debounceMs = 150 } = {}) {
    this.dataDir = dataDir;
    this.tasksDir = path.join(dataDir, 'tasks');
    this.stateFile = path.join(dataDir, 'state.json');
    this.debounceMs = debounceMs;
    fs.mkdirSync(this.tasksDir, { recursive: true, mode: 0o700 });
    const raw = readJson(this.stateFile, null);
    this.state = {
      version: STATE_VERSION,
      settings: { claudeBin: '', ...(raw && raw.settings) },
      folders: Array.isArray(raw && raw.folders) ? raw.folders : [],
      tasks: raw && raw.tasks && typeof raw.tasks === 'object' ? raw.tasks : {},
    };
    this.entries = new Map(); // taskId -> array (carregado sob demanda)
    this.dirty = new Set(); // 'state' | taskId
    this.timer = null;
  }

  // ---------- gravação ----------
  _touch(key) {
    this.dirty.add(key);
    if (this.debounceMs <= 0) return this.flush();
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.debounceMs);
      this.timer.unref();
    }
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const keys = [...this.dirty];
    this.dirty.clear();
    for (const key of keys) {
      if (key === 'state') {
        writeJsonAtomic(this.stateFile, this.state);
      } else if (this.state.tasks[key] && this.entries.has(key)) {
        writeJsonAtomic(this._taskFile(key), { entries: this.entries.get(key) });
      }
    }
  }

  _taskFile(id) {
    return path.join(this.tasksDir, `${id}.json`);
  }

  // ---------- configurações ----------
  getSettings() {
    return { ...this.state.settings };
  }

  updateSettings(patch) {
    if (typeof patch.claudeBin === 'string') this.state.settings.claudeBin = patch.claudeBin.trim();
    this._touch('state');
    return this.getSettings();
  }

  // ---------- pastas ----------
  listFolders() {
    return this.state.folders;
  }

  getFolder(id) {
    return this.state.folders.find((f) => f.id === id) || null;
  }

  findFolderByPath(p) {
    const norm = (x) => (process.platform === 'win32' ? x.toLowerCase() : x);
    return this.state.folders.find((f) => norm(f.path) === norm(p)) || null;
  }

  addFolder(folderPath) {
    const existing = this.findFolderByPath(folderPath);
    if (existing) return existing;
    const folder = {
      id: crypto.randomUUID(),
      path: folderPath,
      name: path.basename(folderPath) || folderPath,
      settings: normalizeFolderSettings({}),
      createdAt: Date.now(),
    };
    this.state.folders.push(folder);
    this._touch('state');
    return folder;
  }

  /** Remove a pasta da lista (e o histórico das tarefas dela). Nunca toca nos arquivos do projeto. */
  removeFolder(id) {
    const idx = this.state.folders.findIndex((f) => f.id === id);
    if (idx === -1) return false;
    for (const t of this.listTasks(id)) this.deleteTask(t.id);
    this.state.folders.splice(idx, 1);
    this._touch('state');
    return true;
  }

  updateFolderSettings(id, patch) {
    const folder = this.getFolder(id);
    if (!folder) return null;
    folder.settings = normalizeFolderSettings({ ...folder.settings, ...patch });
    this._touch('state');
    return folder;
  }

  // ---------- tarefas ----------
  listTasks(folderId) {
    return Object.values(this.state.tasks)
      .filter((t) => t.folderId === folderId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getTask(id) {
    return Object.prototype.hasOwnProperty.call(this.state.tasks, id) ? this.state.tasks[id] : null;
  }

  createTask(folderId, title) {
    if (!this.getFolder(folderId)) return null;
    const now = Date.now();
    const task = {
      id: crypto.randomUUID(),
      folderId,
      title: (title && String(title).trim().slice(0, 200)) || DEFAULT_TITLE,
      sessionId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.state.tasks[task.id] = task;
    this.entries.set(task.id, []);
    this._touch('state');
    this._touch(task.id);
    return task;
  }

  updateTask(id, patch) {
    const task = this.getTask(id);
    if (!task) return null;
    if (typeof patch.title === 'string' && patch.title.trim()) task.title = patch.title.trim().slice(0, 200);
    if (patch.sessionId !== undefined) task.sessionId = patch.sessionId;
    task.updatedAt = Date.now();
    this._touch('state');
    return task;
  }

  deleteTask(id) {
    if (!this.getTask(id)) return false;
    delete this.state.tasks[id];
    this.entries.delete(id);
    this.dirty.delete(id);
    try { fs.unlinkSync(this._taskFile(id)); } catch { /* ignora */ }
    this._touch('state');
    return true;
  }

  // ---------- histórico ----------
  getEntries(taskId) {
    if (!this.getTask(taskId)) return [];
    if (!this.entries.has(taskId)) {
      const data = readJson(this._taskFile(taskId), { entries: [] });
      this.entries.set(taskId, Array.isArray(data.entries) ? data.entries : []);
    }
    return this.entries.get(taskId);
  }

  appendEntry(taskId, entry) {
    const list = this.getEntries(taskId);
    const task = this.getTask(taskId);
    if (!task) return null;
    const stored = { seq: list.length ? list[list.length - 1].seq + 1 : 1, ts: Date.now(), ...entry };
    list.push(stored);
    task.updatedAt = stored.ts;
    this._touch(taskId);
    this._touch('state');
    return stored;
  }

  /** Atualiza uma entrada existente (ex.: permissão respondida). */
  patchEntry(taskId, predicate, patch) {
    const list = this.getEntries(taskId);
    const entry = list.find(predicate);
    if (!entry) return null;
    Object.assign(entry, patch);
    this._touch(taskId);
    return entry;
  }
}

module.exports = { Store, DEFAULT_TITLE, defaultDataDir, writeJsonAtomic };
