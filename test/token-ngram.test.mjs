import test from 'node:test';
import assert from 'node:assert/strict';
import { TokenNgramMonitor, normalizeTokenNgramConfig, DEFAULT_TOKEN_NGRAM_CONFIG } from '../token-ngram.js';
import { normalizeConfig } from '../config.js';

function collect(monitor, text, channel = 'reasoning', size = 23) {
  const changes = [];
  for (let index = 0; index < text.length; index += size) changes.push(...monitor.push(text.slice(index, index + size), channel));
  changes.push(...monitor.finish());
  return changes;
}

const LOOP_SENTENCE = 'We should inspect every possibility before answering and verify the result carefully. ';
const LOOP_VARIANT = Array.from({ length: 6 }, (_, index) => LOOP_SENTENCE
  .replace('We should', index % 2 === 0 ? 'We should' : 'we SHOULD')
  .replace('every', index % 2 === 0 ? 'every' : 'EVERY')
  .replace('.', ['.', '!', '?', ';', ',', '.'][index]))
  .join('  ');

test('token N-gram stays disabled and in shadow mode by default', () => {
  assert.equal(DEFAULT_TOKEN_NGRAM_CONFIG.enabled, false);
  assert.equal(DEFAULT_TOKEN_NGRAM_CONFIG.mode, 'shadow');
  assert.deepEqual(DEFAULT_TOKEN_NGRAM_CONFIG.channels, ['reasoning']);
  assert.equal(normalizeConfig().tokenNgram.enabled, false);
  assert.equal(normalizeConfig().tokenNgram.mode, 'shadow');
  const monitor = new TokenNgramMonitor();
  assert.deepEqual(monitor.push(LOOP_SENTENCE.repeat(8)), []);
  assert.equal(monitor.finish().length, 0);
  assert.equal(monitor.summary().totalTokens, 0);
});

test('token N-gram configuration rejects ambiguous or unbounded values', () => {
  assert.equal(normalizeTokenNgramConfig({ enabled: true, mode: 'enforce', channels: ['reasoning', 'visible'] }).channels.length, 2);
  assert.throws(() => normalizeTokenNgramConfig({ mode: 'brake' }), /"shadow" or "enforce"/);
  assert.throws(() => normalizeTokenNgramConfig({ channels: [] }), /non-empty array/);
  assert.throws(() => normalizeTokenNgramConfig({ channels: ['prompt'] }), /only "reasoning" or "visible"/);
  assert.throws(() => normalizeTokenNgramConfig({ tokenizer: 'model-token-ids' }), /"lexical-v1"/);
  assert.throws(() => normalizeTokenNgramConfig({ ngramSize: 1 }), /ngramSize/);
  assert.throws(() => normalizeTokenNgramConfig({ minTokens: 3 }), /at least ngramSize/);
  assert.throws(() => normalizeTokenNgramConfig({ windowTokens: 64, minTokens: 65 }), /must not exceed windowTokens/);
  assert.throws(() => normalizeTokenNgramConfig({ checkEveryTokens: 0 }), /checkEveryTokens/);
  assert.throws(() => normalizeTokenNgramConfig({ minOccurrences: 1 }), /minOccurrences/);
  assert.throws(() => normalizeTokenNgramConfig({ minRepeatedRatio: 0 }), /must be in \(0, 1\]/);
  assert.throws(() => normalizeTokenNgramConfig({ minRepeatedRatio: 1.1 }), /must be in/);
  assert.throws(() => normalizeTokenNgramConfig({ minRepeatedTokens: 161 }), /must not exceed windowTokens/);
  assert.throws(() => normalizeTokenNgramConfig('on'), /must be an object/);
});

test('lexical approximation normalizes case, whitespace and punctuation and joins split words', () => {
  const monitor = new TokenNgramMonitor({ enabled: true, ngramSize: 2, windowTokens: 16, minTokens: 8, checkEveryTokens: 2, minRepeatedTokens: 8 });
  assert.deepEqual(monitor.push('AL', 'reasoning'), [], 'an unfinished word is held until a boundary');
  assert.deepEqual(monitor.push('pha, BETA; gamma delta epsilon zeta eta theta. ', 'reasoning').map(change => change.features.windowTokens), [8]);
  const summary = monitor.summary();
  assert.equal(summary.enabled, true);
  assert.equal(summary.tokenizer, 'lexical-v1');
  assert.equal(summary.totalTokens, 8);
  assert.equal(summary.checks, 1);
  assert.equal(summary.wouldTriggerChecks, 0);
  assert.equal(summary.maxRepeatedRatio, 0);
  assert.equal(summary.minUniqueRatio, 1);
});

test('normal prose and varied code stay below token N-gram thresholds', () => {
  const prose = Array.from({ length: 24 }, (_, index) => `Section ${index} explains distinct project behavior, reviewing ${['parser', 'cache', 'network', 'storage', 'render', 'scheduler'][index % 6]} decisions with concrete evidence and unique notes for reviewers. `).join('');
  const proseMonitor = new TokenNgramMonitor({ enabled: true });
  const proseChanges = collect(proseMonitor, prose);
  assert.equal(proseChanges.some(change => change.trigger), false);
  assert.equal(proseMonitor.summary().wouldTriggerChecks, 0);
  assert.ok(proseMonitor.summary().maxLongestRepeatedTokens < 48);
  assert.equal(proseMonitor.summary().maxRepeatedRatio < 0.65, true);

  const code = [
    'export function validateUser(user) {',
    "  if (!user || typeof user.id !== 'string') return { ok: false, reason: 'missing id' };",
    '  const normalized = user.email.trim().toLowerCase();',
    '  return { ok: normalized.length > 3, id: user.id, email: normalized };',
    '}',
    ...Array.from({ length: 16 }, (_, index) => [
      `export function check${index}Record(input${index}) {`,
      `  if (!input${index} || input${index}.status === undefined) return { ok: false, field: 'value${index}' };`,
      `  const value${index} = input${index}.amount * ${index + 2} + ${index + 7};`,
      `  return { ok: value${index} > 0, index: ${index}, total: value${index} };`,
      '}',
    ].join('\n')),
  ].join('\n');
  const codeMonitor = new TokenNgramMonitor({ enabled: true });
  const codeChanges = collect(codeMonitor, code);
  assert.equal(codeChanges.some(change => change.trigger), false);
  assert.equal(codeMonitor.summary().wouldTriggerChecks, 0);
  assert.ok(codeMonitor.summary().maxRepeatedRatio < 0.2);
  assert.ok(codeMonitor.summary().minUniqueRatio > 0.8);
});

test('repeated lexical loops trigger once even when case, spacing and punctuation vary', () => {
  const monitor = new TokenNgramMonitor({ enabled: true, mode: 'enforce' });
  const changes = collect(monitor, LOOP_VARIANT);
  const triggers = changes.filter(change => change.trigger);
  assert.equal(triggers.length, 1, 'threshold crossing is reported once per turn');
  const features = triggers[0].features;
  assert.equal(features.channel, 'reasoning');
  assert.equal(features.windowTokens, 48);
  assert.equal(features.ngramSize, 4);
  assert.equal(features.grams, 45);
  assert.equal(features.wouldTrigger, true);
  assert.equal(features.maxOccurrences >= 3, true);
  assert.equal(features.repeatedRatio >= 0.65, true);
  assert.equal(features.longestRepeatedTokens >= 48, true);
  assert.ok(features.uniqueRatio <= 0.4);
  const summary = monitor.summary();
  assert.equal(summary.mode, 'enforce');
  assert.equal(summary.wouldTriggerChecks > 0, true);
  assert.equal(summary.checks > 0, true);
  assert.equal(summary.maxOccurrences >= 3, true);
});

test('two repetitions and bounded varied loop boundaries do not reach token N-gram coverage', () => {
  const monitor = new TokenNgramMonitor({ enabled: true });
  collect(monitor, LOOP_SENTENCE.repeat(2));
  assert.equal(monitor.summary().wouldTriggerChecks, 0);

  const bridge = Array.from({ length: 80 }, (_, index) => `bridge${String.fromCharCode(97 + Math.floor(index / 26))}${String.fromCharCode(97 + (index % 26))}`).join(' ');
  const boundaryMonitor = new TokenNgramMonitor({ enabled: true });
  collect(boundaryMonitor, `${LOOP_SENTENCE} ${bridge} ${LOOP_SENTENCE}`);
  assert.equal(boundaryMonitor.summary().wouldTriggerChecks, 0);
  assert.equal(boundaryMonitor.summary().totalTokens > 100, true);
});

test('channel selection and rolling token memory are bounded and isolated', () => {
  const defaultMonitor = new TokenNgramMonitor({ enabled: true });
  assert.deepEqual(defaultMonitor.push(LOOP_VARIANT, 'visible'), [], 'visible output is ignored by default');
  assert.equal(defaultMonitor.summary().totalTokens, 0);

  const both = new TokenNgramMonitor({ enabled: true, channels: ['reasoning', 'visible'], windowTokens: 64, minTokens: 48 });
  const visibleChanges = both.push(LOOP_VARIANT, 'visible');
  assert.equal(visibleChanges.some(change => change.trigger), true);
  assert.equal(both.summary().totalTokens, 72);
  const uniqueReasoning = `${Array.from({ length: 48 }, (_, index) => `word${String.fromCharCode(97 + Math.floor(index / 26))}${String.fromCharCode(97 + (index % 26))}`).join(' ')} `;
  const reasoningChanges = both.push(uniqueReasoning, 'reasoning');
  assert.equal(reasoningChanges.some(change => change.trigger), false);
  assert.equal(both.summary().totalTokens, 120);
  assert.equal(both.states.get('reasoning').tokens.length, 48, 'channel windows do not contaminate each other');
  assert.equal(both.states.get('visible').tokens.length <= 64, true);
  both.push('x'.repeat(500), 'reasoning');
  assert.equal(both.states.get('reasoning').tokens.length <= 64, true);
  assert.equal(both.states.get('reasoning').carry.length <= 64, true);
});

test('finish flushes a trailing partial token for calibration statistics without inventing an extra token', () => {
  const monitor = new TokenNgramMonitor({ enabled: true, ngramSize: 2, windowTokens: 16, minTokens: 4, checkEveryTokens: 8, minRepeatedTokens: 8 });
  const live = monitor.push('alpha beta gamma delta eps', 'reasoning');
  assert.equal(live.length, 1);
  assert.equal(live[0].features.windowTokens, 4);
  const finalChanges = monitor.finish();
  assert.equal(finalChanges.length >= 1, true);
  assert.equal(finalChanges.at(-1).features.windowTokens, 5);
  assert.equal(monitor.summary().totalTokens, 5);
  assert.equal(monitor.finish().length, 0, 'finishing again is idempotent');
});
