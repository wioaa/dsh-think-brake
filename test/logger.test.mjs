import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLogger } from '../logger.js';

test('structured logger writes JSONL, filters levels and redacts sensitive fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-log-'));
  try {
    const logger = new EventLogger({ directory: join(dir, 'nested'), level: 'info', now: () => 1_700_000_000_000 });
    assert.equal(logger.event('hidden/debug', { value: 1 }, 'debug'), false);
    assert.equal(logger.event('test/event', {
      sessionId: 'session-1',
      turn: 2,
      count: 3,
      prompt: 'DO-NOT-LOG-PROMPT',
      nested: { command: 'DO-NOT-LOG-COMMAND', text: 'DO-NOT-LOG-TEXT', note: 'visible-note' },
      token: 'DO-NOT-LOG-TOKEN',
      rawArgs: { code: 'RAW-ARG-CODE-SECRET', path: '/private/RAW-ARG-PATH' },
      assistantReasoning: 'RAW-REASONING-SECRET',
      reasoningText: 'RAW-REASONING-TEXT-SECRET',
      outputChars: 123,
      reasoningChars: 45,
      currentStepReasoning: 67,
      finalMaxTokens: 4096,
    }, 'warn'), true);
    const lines = readFileSync(logger.filePath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.event, 'test/event');
    assert.equal(entry.level, 'warn');
    assert.equal(entry.seq, 1);
    assert.equal(entry.pid, process.pid);
    assert.equal(entry.ts, new Date(1_700_000_000_000).toISOString());
    assert.equal(entry.sessionId, 'session-1');
    assert.equal(entry.turn, 2);
    assert.equal(entry.prompt, '[REDACTED]');
    assert.equal(entry.token, '[REDACTED]');
    assert.equal(entry.rawArgs, '[REDACTED]');
    assert.equal(entry.assistantReasoning, '[REDACTED]');
    assert.equal(entry.reasoningText, '[REDACTED]');
    assert.equal(entry.outputChars, 123);
    assert.equal(entry.reasoningChars, 45);
    assert.equal(entry.currentStepReasoning, 67);
    assert.equal(entry.finalMaxTokens, 4096);
    assert.deepEqual(entry.nested, { command: '[REDACTED]', text: '[REDACTED]', note: 'visible-note' });
    for (const secret of ['DO-NOT-LOG', 'RAW-ARG-CODE-SECRET', 'RAW-ARG-PATH', 'RAW-REASONING-SECRET', 'RAW-REASONING-TEXT-SECRET']) {
      assert.equal(lines[0].includes(secret), false, secret);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('structured logger rotates at the size cap and retains only configured backups', () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-log-'));
  try {
    const logger = new EventLogger({ directory: dir, maxBytes: 520, maxFiles: 2, now: () => 1_700_000_000_000 });
    for (let i = 0; i < 14; i += 1) {
      assert.equal(logger.event('rotation/sample', { index: i, payload: 'x'.repeat(120) }), true);
    }
    const names = readdirSync(dir).sort();
    assert.deepEqual(names, ['events.jsonl', 'events.jsonl.1', 'events.jsonl.2']);
    assert.equal(existsSync(join(dir, 'events.jsonl.3')), false);
    const entries = names.flatMap(name => readFileSync(join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
    assert.ok(entries.length >= 4);
    assert.equal(new Set(entries.map(entry => entry.seq)).size, entries.length, 'rotated entries remain complete and unique');
    assert.ok(entries.every(entry => entry.event === 'rotation/sample' && entry.payload.length === 120));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('structured logger write failures are fail-open and warnings are throttled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-log-'));
  try {
    const blocker = join(dir, 'not-a-directory');
    writeFileSync(blocker, 'file blocks mkdir and append');
    let now = 1000;
    const errors = [];
    const logger = new EventLogger({ directory: blocker, onError: message => errors.push(message), now: () => now, warningIntervalMs: 100 });
    assert.equal(logger.event('failure/one', {}), false);
    assert.equal(logger.event('failure/two', {}), false);
    assert.equal(logger.event('failure/three', {}), false);
    assert.equal(errors.length, 1);
    now += 101;
    assert.equal(logger.event('failure/four', {}), false);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /could not write structured log/);
    assert.match(errors[1], /\+2 suppressed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
