// Durable run directory: atomic JSON snapshots plus append-only JSONL journals.
// Everything here is synchronous on purpose: a SIGKILL can land between any two
// instructions, and each write must either be fully on disk or not there at all.
import fs from 'node:fs';
import path from 'node:path';
import { artifactPath } from './confined-path.mjs';

export function isoNow() {
  return new Date().toISOString();
}

export class RunStore {
  constructor(runDir) {
    this.runDir = path.resolve(runDir);
    fs.mkdirSync(this.runDir, { recursive: true });
  }

  file(name) {
    return artifactPath(this.runDir, name);
  }

  /** Write JSON atomically: `<name>.tmp` + fsync, then rename over `<name>`. */
  writeAtomic(name, value) {
    const target = this.file(name);
    const tmp = this.file(`${name}.tmp`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  }

  readJson(name, fallback = undefined) {
    const target = this.file(name);
    if (!fs.existsSync(target)) return fallback;
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  }

  append(name, record) {
    const target = this.file(name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const fd = fs.openSync(target, 'a');
    try {
      fs.writeSync(fd, `${JSON.stringify(record)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Read a JSONL journal; a torn last line (killed mid-write) is ignored, never fatal. */
  readJsonl(name) {
    const target = this.file(name);
    if (!fs.existsSync(target)) return [];
    const out = [];
    for (const line of fs.readFileSync(target, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // torn write from a killed process
      }
    }
    return out;
  }

  event(kind, fields = {}) {
    this.append('events.jsonl', { ts: isoNow(), kind, pid: process.pid, ...fields });
  }
}

/**
 * Idempotent side effects keyed by an idempotency key, journaled in effects.jsonl.
 * started -> done means the effect happened exactly once and its result is replayed;
 * started without done means the process died inside it: `recover()` reports it so the
 * caller can undo partial work before the effect runs again.
 */
export class EffectLedger {
  constructor(store) {
    this.store = store;
  }

  entries() {
    return this.store.readJsonl('effects.jsonl');
  }

  status(key) {
    let status;
    let result;
    let meta;
    for (const e of this.entries()) {
      if (e.key !== key) continue;
      if (e.status === 'started') meta = e.meta;
      status = e.status;
      if (e.status === 'done') result = e.result;
    }
    return { status, result, meta };
  }

  result(key) {
    const s = this.status(key);
    return s.status === 'done' ? s.result : undefined;
  }

  /** Keys that were started but never finished (or aborted), with their start metadata. */
  inFlight() {
    const open = new Map();
    for (const e of this.entries()) {
      if (e.status === 'started') open.set(e.key, e);
      else open.delete(e.key);
    }
    return [...open.values()];
  }

  abort(key, reason) {
    this.store.append('effects.jsonl', { ts: isoNow(), key, status: 'aborted', reason, pid: process.pid });
  }

  async once(key, fn, meta = {}) {
    const prior = this.status(key);
    if (prior.status === 'done') {
      this.store.event('effect.replayed', { key });
      return prior.result;
    }
    if (prior.status === 'started') {
      throw new Error(`effect ${key} is still in flight from a dead run; run recovery first`);
    }
    this.store.append('effects.jsonl', { ts: isoNow(), key, status: 'started', meta, pid: process.pid });
    const result = await fn(meta);
    this.store.append('effects.jsonl', { ts: isoNow(), key, status: 'done', result: result ?? null, pid: process.pid });
    return result;
  }
}
