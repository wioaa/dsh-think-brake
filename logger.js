import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const LOG_LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });
const MAX_STRING_CHARS = 512;
const MAX_ARRAY_ITEMS = 32;
const MAX_OBJECT_KEYS = 64;
const MAX_DEPTH = 5;
const SENSITIVE_KEYS = new Set([
  'token', 'accesstoken', 'refreshtoken', 'authorization', 'apikey', 'secret', 'password', 'passwd',
  'cookie', 'setcookie', 'prompt', 'prompttext', 'usermessage', 'content', 'text', 'output', 'reasoning',
  'arguments', 'args', 'command', 'commands', 'input', 'raw', 'rawargs', 'rawarguments', 'env', 'headers',
  'messages', 'instructions', 'assistantreasoning', 'reasoningtext', 'outputtext', 'response', 'completion',
]);
const SENSITIVE_KEY_PARTS = Object.freeze([
  'token', 'secret', 'password', 'passwd', 'authorization', 'cookie', 'credential', 'apikey', 'privatekey',
  'prompt', 'reasoning', 'output', 'content', 'text', 'argument', 'args', 'command', 'instruction', 'input', 'header',
]);
const SAFE_METRIC_SUFFIX = /(?:chars|bytes|length|count|size|ratio|ms|tokens)$/u;
const SAFE_NUMERIC_KEYS = new Set(['currentstepreasoning']);
const SAFE_META_KEYS = new Set(['tokenizer', 'tokenngram']);

export class EventLogger {
  constructor({
    directory,
    fileName = 'events.jsonl',
    enabled = true,
    level = 'info',
    maxBytes = 2 * 1024 * 1024,
    maxFiles = 5,
    warningIntervalMs = 60_000,
    onError = null,
    now = Date.now,
  } = {}) {
    this.directory = resolve(directory ?? '.');
    this.filePath = join(this.directory, fileName);
    this.enabled = enabled && level !== 'off';
    this.level = level;
    this.levelValue = LOG_LEVELS[level] ?? LOG_LEVELS.info;
    this.maxBytes = maxBytes;
    this.maxFiles = maxFiles;
    this.warningIntervalMs = warningIntervalMs;
    this.onError = typeof onError === 'function' ? onError : null;
    this.now = now;
    this.sequence = 0;
    this.lastWarningAt = null;
    this.suppressedWarnings = 0;
  }

  event(name, fields = {}, level = 'info') {
    if (!this.enabled) return false;
    const rank = LOG_LEVELS[level] ?? LOG_LEVELS.info;
    if (rank < this.levelValue) return false;
    try {
      const safe = redact(fields, 0);
      const entry = {
        ...safe,
        ts: new Date(this.now()).toISOString(),
        level,
        event: String(name),
        seq: ++this.sequence,
        pid: process.pid,
      };
      const line = `${JSON.stringify(entry)}\n`;
      this.append(Buffer.from(line, 'utf8'));
      return true;
    } catch (error) {
      this.report(error);
      return false;
    }
  }

  append(buffer) {
    mkdirSync(this.directory, { recursive: true });
    let size = 0;
    try {
      size = statSync(this.filePath).size;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (this.maxBytes > 0 && size > 0 && size + buffer.length > this.maxBytes) this.rotate();
    appendFileSync(this.filePath, buffer, { mode: 0o600 });
  }

  rotate() {
    try { rmSync(`${this.filePath}.${this.maxFiles}`, { force: true }); } catch (_) { /* best-effort oldest cleanup */ }
    for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
      const from = `${this.filePath}.${index}`;
      const to = `${this.filePath}.${index + 1}`;
      try { renameSync(from, to); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
    try { renameSync(this.filePath, `${this.filePath}.1`); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }

  report(error) {
    const now = this.now();
    if (this.lastWarningAt !== null && now - this.lastWarningAt < this.warningIntervalMs) {
      this.suppressedWarnings += 1;
      return;
    }
    const suppressed = this.suppressedWarnings;
    this.suppressedWarnings = 0;
    this.lastWarningAt = now;
    try {
      this.onError?.(`could not write structured log to ${this.filePath}: ${error?.message ?? String(error)}${suppressed ? ` (+${suppressed} suppressed)` : ''}`);
    } catch (_) { /* diagnostics must never break a turn */ }
  }
}

function redact(value, depth) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return typeof value === 'number' && !Number.isFinite(value) ? String(value) : value;
  }
  if (typeof value === 'string') return clip(value);
  if (value === undefined) return undefined;
  if (depth >= MAX_DEPTH) return '[Truncated]';
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY_ITEMS).map(item => redact(item, depth + 1));
  if (typeof value !== 'object') return clip(String(value));
  const result = {};
  for (const key of Object.keys(value).slice(0, MAX_OBJECT_KEYS)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, '');
    const item = value[key];
    result[key] = isSensitiveKey(normalized, item) ? '[REDACTED]' : redact(item, depth + 1);
  }
  return result;
}

function isSensitiveKey(normalized, value) {
  if (typeof value === 'number' && Number.isFinite(value)
    && (SAFE_METRIC_SUFFIX.test(normalized) || SAFE_NUMERIC_KEYS.has(normalized))) return false;
  if (SAFE_META_KEYS.has(normalized)) return false;
  if (SENSITIVE_KEYS.has(normalized)) return true;
  if (normalized === 'raw' || normalized.startsWith('raw')) return true;
  if (normalized === 'path' || normalized.endsWith('path')) return true;
  if (normalized === 'env' || normalized.endsWith('environment') || normalized.endsWith('envvars')) return true;
  return SENSITIVE_KEY_PARTS.some(part => normalized.includes(part));
}

function clip(text) {
  return text.length > MAX_STRING_CHARS ? `${text.slice(0, MAX_STRING_CHARS)}…[truncated]` : text;
}
