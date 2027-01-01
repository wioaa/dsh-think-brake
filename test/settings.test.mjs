import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig, DEFAULT_CONFIG } from '../config.js';
import { DEFAULT_DETECTOR_CONFIG } from '../detector.js';
import { DEFAULT_TOKEN_NGRAM_CONFIG } from '../token-ngram.js';
import {
  DEFAULT_UI_CONFIG,
  PLUGIN_VERSION,
  RPC_CHANNEL,
  SettingsValidationError,
  applyUiPatch,
  createSettingsRpcHandler,
  registerSettingsRpc,
  SETTINGS_RPC_DEPENDENCIES,
  resetUiConfig,
  uiSnapshot,
  validateUiPatch,
} from '../settings.js';

const owner = { principal: { kind: 'owner' } };
const guest = { principal: { kind: 'viewer' } };
const rawBase = () => ({
  mode: 'auto',
  budgetEnabled: false,
  metricsDir: 'C:\\private\\metrics',
  softSteps: 18,
  hardSteps: 30,
  detector: {
    enabled: true,
    minObserveChars: 96,
    stopMarkers: ['stopped', 'final'],
    maxRecoveryAttempts: 2,
  },
  tokenNgram: {
    enabled: false,
    mode: 'shadow',
    channels: ['reasoning'],
    minTokens: 48,
  },
  readOnlyTools: ['read', 'grep'],
  customUnrelated: { keep: true },
});
const fullPatch = () => ({
  mode: 'remind',
  budgetEnabled: true,
  detector: { enabled: false, maxRecoveryAttempts: 1 },
  tokenNgram: { enabled: true, mode: 'enforce' },
  finalMaxTokens: 2048,
  finalTimeoutMs: 30000,
});

function fakeEngine() {
  return {
    config: normalizeConfig({
      mode: 'remind',
      budgetEnabled: true,
      detector: { enabled: false, maxRecoveryAttempts: 1 },
      tokenNgram: { enabled: true, mode: 'enforce' },
      finalMaxTokens: 2048,
      finalTimeoutMs: 30000,
    }),
    totals: {
      turns: 7,
      degenerationHits: 3,
      forcedFinals: 2,
      finalAnswers: 1,
      blocks: 5,
      estimatedSavedSteps: 9,
      steps: 44,
      reasoningChars: 12000,
    },
    history: [{ turn: 1 }, { turn: 2 }],
  };
}

function fakeEditor(initialRaw, options = {}) {
  const calls = [];
  const state = { current: initialRaw };
  const editor = {
    calls,
    state,
    async edit(entry, updater) {
      calls.push({ entry });
      if (options.error) throw options.error;
      const next = updater(state.current);
      state.current = next;
      return next;
    },
  };
  return editor;
}

function fakeCtx(editor, entry = { id: 'think-brake' }) {
  const services = new Map();
  if (editor !== undefined) services.set('configEditor', editor);
  return {
    ...(entry === null ? {} : { fiber: { entry } }),
    get(name) {
      return services.get(name);
    },
  };
}

function rawWithFullPatch() {
  const raw = rawBase();
  const patch = fullPatch();
  raw.mode = patch.mode;
  raw.budgetEnabled = patch.budgetEnabled;
  raw.detector = { ...raw.detector, ...patch.detector };
  raw.tokenNgram = { ...raw.tokenNgram, ...patch.tokenNgram };
  raw.finalMaxTokens = patch.finalMaxTokens;
  raw.finalTimeoutMs = patch.finalTimeoutMs;
  return raw;
}

function assertInvalid(patch) {
  assert.throws(() => validateUiPatch(patch), (error) => {
    assert.ok(error instanceof SettingsValidationError);
    assert.equal(error.code, 'think-brake/invalid');
    return true;
  });
}

test('UI defaults mirror the host normalizers and are deeply frozen', () => {
  assert.deepEqual(DEFAULT_UI_CONFIG, {
    mode: DEFAULT_CONFIG.mode,
    budgetEnabled: DEFAULT_CONFIG.budgetEnabled,
    detector: {
      enabled: DEFAULT_DETECTOR_CONFIG.enabled,
      maxRecoveryAttempts: DEFAULT_DETECTOR_CONFIG.maxRecoveryAttempts,
    },
    tokenNgram: {
      enabled: DEFAULT_TOKEN_NGRAM_CONFIG.enabled,
      mode: DEFAULT_TOKEN_NGRAM_CONFIG.mode,
    },
    finalMaxTokens: DEFAULT_CONFIG.finalMaxTokens,
    finalTimeoutMs: DEFAULT_CONFIG.finalTimeoutMs,
  });
  assert.equal(Object.isFrozen(DEFAULT_UI_CONFIG), true);
  assert.equal(Object.isFrozen(DEFAULT_UI_CONFIG.detector), true);
  assert.equal(Object.isFrozen(DEFAULT_UI_CONFIG.tokenNgram), true);
  assert.equal(PLUGIN_VERSION, '0.5.1');
  assert.equal(RPC_CHANNEL, '/think-brake');
});

test('uiSnapshot returns only UI-safe configuration, defaults, and sanitized runtime counters', () => {
  const engine = fakeEngine();
  engine.totals.turns = -4;
  engine.totals.extraSecret = 'do not expose';
  const snapshot = uiSnapshot(engine.config, engine, 'test-version');
  assert.equal(snapshot.version, 'test-version');
  assert.deepEqual(snapshot.config, fullPatch());
  assert.deepEqual(snapshot.defaults, DEFAULT_UI_CONFIG);
  assert.deepEqual(snapshot.runtime, {
    turns: 0,
    degenerationHits: 3,
    forcedFinals: 2,
    finalAnswers: 1,
    blocks: 5,
    estimatedSavedSteps: 9,
  });
  assert.equal('history' in snapshot, false);
  const rendered = JSON.stringify(snapshot);
  assert.doesNotMatch(rendered, /private\\metrics|readOnlyTools|writeTools|shellTools|extraSecret|customUnrelated/);

  const empty = uiSnapshot({}, null, 'test-version');
  assert.equal(empty.config.mode, 'auto');
  assert.equal(empty.runtime.turns, 0);
  assert.equal(empty.runtime.estimatedSavedSteps, 0);
});

test('validateUiPatch accepts the complete editable surface and partial patches as fresh objects', () => {
  const complete = fullPatch();
  const validated = validateUiPatch(complete);
  assert.deepEqual(validated, complete);
  assert.notEqual(validated, complete);
  assert.notEqual(validated.detector, complete.detector);
  assert.notEqual(validated.tokenNgram, complete.tokenNgram);

  assert.deepEqual(validateUiPatch({ mode: 'off' }), { mode: 'off' });
  assert.deepEqual(validateUiPatch({ detector: { enabled: false } }), { detector: { enabled: false } });
  assert.deepEqual(validateUiPatch({ detector: { maxRecoveryAttempts: 0 } }), { detector: { maxRecoveryAttempts: 0 } });
  assert.deepEqual(validateUiPatch({ tokenNgram: { mode: 'enforce' } }), { tokenNgram: { mode: 'enforce' } });
  assert.deepEqual(validateUiPatch({ finalMaxTokens: 1, finalTimeoutMs: 0.5 }), { finalMaxTokens: 1, finalTimeoutMs: 0.5 });
});

test('applyUiPatch preserves unrelated raw keys and nested config, validates the merged result, and does not mutate input', () => {
  const raw = rawBase();
  const before = structuredClone(raw);
  const next = applyUiPatch(raw, fullPatch());
  assert.deepEqual(raw, before);
  assert.notEqual(next, raw);
  assert.notEqual(next.detector, raw.detector);
  assert.notEqual(next.tokenNgram, raw.tokenNgram);
  assert.equal(next.metricsDir, raw.metricsDir);
  assert.deepEqual(next.readOnlyTools, raw.readOnlyTools);
  assert.deepEqual(next.customUnrelated, raw.customUnrelated);
  assert.equal(next.softSteps, 18);
  assert.equal(next.detector.minObserveChars, 96);
  assert.deepEqual(next.detector.stopMarkers, ['stopped', 'final']);
  assert.deepEqual(next.tokenNgram.channels, ['reasoning']);
  assert.equal(next.tokenNgram.minTokens, 48);
  assert.equal(next.mode, 'remind');
  assert.equal(next.budgetEnabled, true);
  assert.equal(next.detector.enabled, false);
  assert.equal(next.detector.maxRecoveryAttempts, 1);
  assert.equal(next.tokenNgram.enabled, true);
  assert.equal(next.tokenNgram.mode, 'enforce');
  assert.equal(next.finalMaxTokens, 2048);
  assert.equal(next.finalTimeoutMs, 30000);
  const normalized = normalizeConfig(next);
  assert.equal(normalized.mode, 'remind');
  assert.equal(normalized.detector.enabled, false);
  assert.equal(normalized.tokenNgram.mode, 'enforce');
});

test('partial applyUiPatch changes only the named fields', () => {
  const raw = rawBase();
  const next = applyUiPatch(raw, { detector: { enabled: false } });
  assert.equal(next.detector.enabled, false);
  assert.equal(next.detector.maxRecoveryAttempts, 2);
  assert.equal(next.mode, 'auto');
  assert.equal(next.tokenNgram.enabled, false);
  assert.equal(raw.detector.enabled, true);
});

test('resetUiConfig restores only UI-owned fields and keeps unrelated configuration', () => {
  const raw = rawWithFullPatch();
  const next = resetUiConfig(raw);
  assert.equal(next.mode, DEFAULT_UI_CONFIG.mode);
  assert.equal(next.budgetEnabled, DEFAULT_UI_CONFIG.budgetEnabled);
  assert.equal(next.detector.enabled, DEFAULT_UI_CONFIG.detector.enabled);
  assert.equal(next.detector.maxRecoveryAttempts, DEFAULT_UI_CONFIG.detector.maxRecoveryAttempts);
  assert.equal(next.tokenNgram.enabled, DEFAULT_UI_CONFIG.tokenNgram.enabled);
  assert.equal(next.tokenNgram.mode, DEFAULT_UI_CONFIG.tokenNgram.mode);
  assert.equal(next.finalMaxTokens, DEFAULT_UI_CONFIG.finalMaxTokens);
  assert.equal(next.finalTimeoutMs, DEFAULT_UI_CONFIG.finalTimeoutMs);
  assert.equal(next.metricsDir, raw.metricsDir);
  assert.equal(next.softSteps, raw.softSteps);
  assert.equal(next.detector.minObserveChars, 96);
  assert.deepEqual(next.detector.stopMarkers, ['stopped', 'final']);
  assert.deepEqual(next.tokenNgram.channels, ['reasoning']);
  assert.deepEqual(next.customUnrelated, { keep: true });
  assert.equal(normalizeConfig(next).mode, 'auto');
});

test('validateUiPatch rejects empty, malformed, out-of-range, unknown, and pollution-shaped patches', () => {
  const invalid = [
    undefined,
    null,
    [],
    'auto',
    1,
    {},
    { mode: 'always' },
    { mode: 'auto', metricsDir: 'C:\\elsewhere' },
    { budgetEnabled: 'true' },
    { detector: null },
    { detector: [] },
    { detector: {} },
    { detector: { enabled: 1 } },
    { detector: { maxRecoveryAttempts: -1 } },
    { detector: { maxRecoveryAttempts: 1.5 } },
    { detector: { maxRecoveryAttempts: '2' } },
    { detector: { maxRecoveryAttempts: Number.MAX_SAFE_INTEGER + 1 } },
    { detector: { stopMarkers: [] } },
    { tokenNgram: null },
    { tokenNgram: {} },
    { tokenNgram: { enabled: 'false' } },
    { tokenNgram: { mode: 'audit' } },
    { tokenNgram: { mode: 'enforce', channels: ['reasoning'] } },
    { finalMaxTokens: 0 },
    { finalMaxTokens: -1 },
    { finalMaxTokens: 1.5 },
    { finalMaxTokens: '4096' },
    { finalMaxTokens: Number.MAX_SAFE_INTEGER + 1 },
    { finalTimeoutMs: 0 },
    { finalTimeoutMs: -1 },
    { finalTimeoutMs: Number.POSITIVE_INFINITY },
    { finalTimeoutMs: Number.NaN },
    { finalTimeoutMs: '45000' },
    JSON.parse('{"__proto__":{"polluted":true}}'),
    JSON.parse('{"detector":{"__proto__":{"polluted":true}}}'),
    JSON.parse('{"constructor":{"prototype":{"polluted":true}}}'),
    { ['prototype']: true },
  ];
  for (const patch of invalid) assertInvalid(patch);
  assert.equal(({}).polluted, undefined);

  assert.throws(() => validateUiPatch(Object.assign(Object.create({ mode: 'auto' }), { mode: 'auto' })), SettingsValidationError);
  assert.throws(() => validateUiPatch({ mode: Symbol('mode') }), SettingsValidationError);
});

test('applyUiPatch rejects invalid current configs, normalization conflicts, and dangerous raw keys', () => {
  assert.throws(() => applyUiPatch([], { mode: 'auto' }), SettingsValidationError);
  assert.throws(() => applyUiPatch('raw', { mode: 'auto' }), SettingsValidationError);
  assert.throws(() => applyUiPatch({ softSteps: 30, hardSteps: 24 }, { mode: 'remind' }), (error) => {
    assert.ok(error instanceof SettingsValidationError);
    assert.match(error.message, /softSteps must be smaller than hardSteps/);
    return true;
  });
  assert.throws(() => applyUiPatch(JSON.parse('{"__proto__":{"polluted":true}}'), { mode: 'auto' }), SettingsValidationError);
  assert.throws(() => applyUiPatch({ detector: JSON.parse('{"__proto__":{"polluted":true}}') }, { detector: { enabled: true } }), SettingsValidationError);
  assert.equal(({}).polluted, undefined);
});

test('registerSettingsRpc waits for both connection and an active webServer before registering', () => {
  const active = new Set();
  const injected = [];
  const handled = [];
  const events = [];
  let callbacks = 0;
  let started = false;
  let registeredRpc = null;
  let cleanup = null;
  const ctx = {
    inject(dependencies, callback) {
      injected.push([...dependencies]);
      const run = () => {
        if (started || !dependencies.every((name) => active.has(name))) return;
        started = true;
        callbacks += 1;
        cleanup = callback({
          connection: {
            rpc: {
              handle(channel, handler) {
                if (!active.has('webServer')) throw new Error('webServer must be active before RPC registration');
                handled.push({ channel, handler });
                registeredRpc = handler;
                return async () => {};
              },
            },
          },
          webServer: {},
        });
      };
      run();
      return {
        activate(name) { active.add(name); run(); },
        dispose() { cleanup?.(); },
      };
    },
  };
  const engine = fakeEngine();
  const fiber = registerSettingsRpc(ctx, {
    engine,
    version: 'test-version',
    onEvent(event, fields, level) { events.push({ event, fields, level }); },
  });
  assert.deepEqual(injected, [['connection', 'webServer']]);
  assert.deepEqual(SETTINGS_RPC_DEPENDENCIES, ['connection', 'webServer']);
  assert.equal(callbacks, 0);
  assert.equal(handled.length, 0);
  assert.ok(events.some((entry) => entry.event === 'settings/rpc-waiting' && entry.fields.dependencies.includes('webServer')));

  fiber.activate('connection');
  assert.equal(callbacks, 0, 'connection alone must not attempt the rc.5 RPC registration');
  assert.equal(handled.length, 0);
  assert.equal(events.some((entry) => entry.event === 'settings/rpc-registration-failed'), false);

  fiber.activate('webServer');
  assert.equal(callbacks, 1);
  assert.equal(handled.length, 1);
  assert.equal(handled[0].channel, '/think-brake');
  assert.equal(registeredRpc, handled[0].handler);
  assert.equal(events.filter((entry) => entry.event === 'settings/rpc-registered').length, 1);
  assert.equal(events.find((entry) => entry.event === 'settings/rpc-registered').fields.channel, '/think-brake');
  assert.equal(events.find((entry) => entry.event === 'settings/rpc-registered').fields.attempt, 1);
  assert.equal(typeof cleanup, 'function');

  fiber.activate('connection');
  fiber.activate('webServer');
  assert.equal(callbacks, 1);
  assert.equal(handled.length, 1);
  fiber.dispose();
  assert.equal(registerSettingsRpc({}, { engine }), undefined);
});

test('registerSettingsRpc contains and logs registration failures without recording raw errors', () => {
  const events = [];
  const ctx = {
    inject(dependencies, callback) {
      callback({
        connection: {
          rpc: {
            handle() {
              const error = new Error('SENSITIVE_REGISTRATION_DETAIL');
              error.name = 'RegistrationError';
              error.code = 'E_ROUTE';
              throw error;
            },
          },
        },
        webServer: {},
      });
      return { dispose() {} };
    },
  };
  assert.doesNotThrow(() => registerSettingsRpc(ctx, {
    engine: fakeEngine(),
    retryDelays: [],
    onEvent(event, fields, level) { events.push({ event, fields, level }); },
  }));
  const failed = events.find((entry) => entry.event === 'settings/rpc-registration-failed');
  assert.ok(failed);
  assert.equal(failed.level, 'error');
  assert.equal(failed.fields.channel, '/think-brake');
  assert.equal(failed.fields.errorName, 'RegistrationError');
  assert.equal(failed.fields.errorCode, 'E_ROUTE');
  assert.equal(failed.fields.attempt, 1);
  assert.equal(failed.fields.retryScheduled, false);
  assert.equal(events.filter((entry) => entry.event === 'settings/rpc-registration-exhausted').length, 1);
  assert.equal(JSON.stringify(events).includes('SENSITIVE_REGISTRATION_DETAIL'), false);

  const missing = [];
  registerSettingsRpc({
    inject(dependencies, callback) {
      callback({ connection: { rpc: {} }, webServer: {} });
      return { dispose() {} };
    },
  }, { engine: fakeEngine(), onEvent(event, fields) { missing.push({ event, fields }); } });
  assert.ok(missing.some((entry) => entry.event === 'settings/rpc-unavailable' && entry.fields.reason === 'rpc-handle-missing'));
});

test('registerSettingsRpc retries a transient registration failure within its bound', async () => {
  let calls = 0;
  const events = [];
  let cleanup;
  const ctx = {
    inject(dependencies, callback) {
      cleanup = callback({
        connection: {
          rpc: {
            handle() {
              calls += 1;
              if (calls < 3) {
                const error = new Error('TRANSIENT_RAW_SECRET');
                error.code = 'E_TEMPORARY';
                throw error;
              }
            },
          },
        },
        webServer: {},
      });
      return { dispose() { cleanup?.(); } };
    },
  };
  registerSettingsRpc(ctx, {
    engine: fakeEngine(),
    retryDelays: [5, 10],
    onEvent(event, fields, level) { events.push({ event, fields, level }); },
  });
  assert.equal(calls, 1);
  assert.equal(events.filter((entry) => entry.event === 'settings/rpc-registration-failed').length, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls, 3);
  const failures = events.filter((entry) => entry.event === 'settings/rpc-registration-failed');
  assert.deepEqual(failures.map((entry) => [entry.fields.attempt, entry.fields.retryScheduled]), [[1, true], [2, true]]);
  const registered = events.filter((entry) => entry.event === 'settings/rpc-registered');
  assert.equal(registered.length, 1);
  assert.equal(registered[0].fields.attempt, 3);
  assert.equal(events.some((entry) => entry.event === 'settings/rpc-registration-exhausted'), false);
  assert.equal(JSON.stringify(events).includes('TRANSIENT_RAW_SECRET'), false);
  cleanup();
});

test('registerSettingsRpc stops after bounded retries and logs exhaustion without raw errors', async () => {
  let calls = 0;
  const events = [];
  const ctx = {
    inject(dependencies, callback) {
      callback({
        connection: { rpc: { handle() { calls += 1; throw new Error('PERSISTENT_RAW_SECRET'); } } },
        webServer: {},
      });
      return { dispose() {} };
    },
  };
  registerSettingsRpc(ctx, {
    engine: fakeEngine(),
    retryDelays: [1, 2],
    onEvent(event, fields, level) { events.push({ event, fields, level }); },
  });
  assert.equal(calls, 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 3);
  const failures = events.filter((entry) => entry.event === 'settings/rpc-registration-failed');
  assert.deepEqual(failures.map((entry) => [entry.fields.attempt, entry.fields.retryScheduled]), [[1, true], [2, true], [3, false]]);
  const exhausted = events.filter((entry) => entry.event === 'settings/rpc-registration-exhausted');
  assert.equal(exhausted.length, 1);
  assert.equal(exhausted[0].fields.attempts, 3);
  assert.equal(events.some((entry) => entry.event === 'settings/rpc-registered'), false);
  assert.equal(JSON.stringify(events).includes('PERSISTENT_RAW_SECRET'), false);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(calls, 3);
});

test('disposing the injected scope cancels a pending registration retry', async () => {
  let calls = 0;
  const events = [];
  let cleanup;
  const ctx = {
    inject(dependencies, callback) {
      cleanup = callback({
        connection: { rpc: { handle() { calls += 1; throw new Error('retry later'); } } },
        webServer: {},
      });
      return { dispose() { cleanup?.(); } };
    },
  };
  registerSettingsRpc(ctx, {
    engine: fakeEngine(),
    retryDelays: [25],
    onEvent(event, fields) { events.push({ event, fields }); },
  });
  assert.equal(calls, 1);
  assert.equal(typeof cleanup, 'function');
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls, 1);
  assert.equal(events.filter((entry) => entry.event === 'settings/rpc-registration-failed').length, 1);
  assert.equal(events.some((entry) => entry.event === 'settings/rpc-registration-exhausted' || entry.event === 'settings/rpc-registered'), false);
});

test('settings RPC logs outcomes and failure stages without recording payloads, config values, or raw errors', async () => {
  const events = [];
  const onEvent = (event, fields, level) => events.push({ event, fields, level });
  const handler = createSettingsRpcHandler({ ctx: fakeCtx(fakeEditor(rawBase())), engine: fakeEngine(), version: 'test-version', onEvent });
  assert.equal((await handler('status', { marker: 'STATUS_PAYLOAD_SECRET' }, undefined, owner)).ok, true);
  assert.equal((await handler('save', { patch: { mode: 'off', marker: 'SAVE_PAYLOAD_SECRET' } }, undefined, owner)).ok, false);
  assert.equal((await handler('save', { patch: { mode: 'off' } }, undefined, owner)).ok, true);
  assert.equal((await handler('reset', {}, undefined, owner)).ok, true);
  assert.equal((await handler('status', {}, undefined, guest)).ok, false);
  assert.equal((await handler('unknown', { marker: 'UNKNOWN_PAYLOAD_SECRET' }, undefined, owner)).ok, false);
  assert.deepEqual(events.filter((entry) => entry.event === 'settings/rpc-completed').map((entry) => entry.fields), [
    { action: 'status', outcome: 'ok' },
    { action: 'save', outcome: 'saved' },
    { action: 'reset', outcome: 'saved' },
  ]);
  assert.ok(events.some((entry) => entry.event === 'settings/rpc-failed' && entry.fields.action === 'save' && entry.fields.stage === 'validation'));
  assert.ok(events.some((entry) => entry.event === 'settings/rpc-failed' && entry.fields.stage === 'auth'));
  assert.ok(events.some((entry) => entry.event === 'settings/rpc-failed' && entry.fields.action === 'unknown' && entry.fields.stage === 'dispatch'));
  const serialized = JSON.stringify(events);
  for (const marker of ['STATUS_PAYLOAD_SECRET', 'SAVE_PAYLOAD_SECRET', 'UNKNOWN_PAYLOAD_SECRET', 'private\\metrics']) {
    assert.equal(serialized.includes(marker), false);
  }

  const failures = [];
  const failingEditor = fakeEditor(rawBase(), { error: Object.assign(new Error('EDITOR_RAW_SECRET'), { code: 'E_DISK' }) });
  const saveHandler = createSettingsRpcHandler({ ctx: fakeCtx(failingEditor), engine: fakeEngine(), onEvent: (event, fields) => failures.push({ event, fields }) });
  assert.equal((await saveHandler('save', { patch: { mode: 'off' } }, undefined, owner)).error.code, 'think-brake/save-failed');
  const editorFailure = failures.find((entry) => entry.event === 'settings/rpc-failed' && entry.fields.stage === 'editor-edit');
  assert.equal(editorFailure.fields.action, 'save');
  assert.equal(editorFailure.fields.errorName, 'Error');
  assert.equal(editorFailure.fields.errorCode, 'E_DISK');
  assert.equal(JSON.stringify(failures).includes('EDITOR_RAW_SECRET'), false);

  const snapshotEvents = [];
  const exploding = Object.defineProperty({}, 'config', { get() { throw new Error('SNAPSHOT_RAW_SECRET'); } });
  const statusHandler = createSettingsRpcHandler({ ctx: fakeCtx(undefined), engine: exploding, onEvent: (event, fields) => snapshotEvents.push({ event, fields }) });
  assert.equal((await statusHandler('status', {}, undefined, owner)).error.code, 'think-brake/status-failed');
  const snapshotFailure = snapshotEvents.find((entry) => entry.event === 'settings/rpc-failed');
  assert.equal(snapshotFailure.fields.stage, 'snapshot');
  assert.equal(snapshotFailure.fields.errorName, 'Error');
  assert.equal(JSON.stringify(snapshotEvents).includes('SNAPSHOT_RAW_SECRET'), false);

  const throwingObserver = createSettingsRpcHandler({
    ctx: fakeCtx(undefined),
    engine: fakeEngine(),
    onEvent() { throw new Error('observer failure'); },
  });
  assert.equal((await throwingObserver('status', {}, undefined, owner)).ok, true);
});

test('RPC status is owner-only and returns the safe runtime snapshot', async () => {
  const editor = fakeEditor(rawBase());
  const engine = fakeEngine();
  const handler = createSettingsRpcHandler({ ctx: fakeCtx(editor), engine, version: 'test-version' });
  const status = await handler('status', { ignored: true }, { throwIfAborted() {} }, owner);
  assert.deepEqual(status, { ok: true, value: uiSnapshot(engine.config, engine, 'test-version') });
  assert.equal(editor.calls.length, 0);

  for (const peer of [guest, { principal: { kind: 'guest' } }, null, undefined, {}]) {
    const denied = await handler('status', {}, undefined, peer);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'think-brake/forbidden');
    assert.deepEqual(denied.error.details, {});
  }
  const unknown = await handler('destroy', {}, undefined, owner);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'think-brake/not-found');
});

test('RPC returns aborted without touching configuration when the signal is cancelled', async () => {
  const editor = fakeEditor(rawBase());
  const handler = createSettingsRpcHandler({ ctx: fakeCtx(editor), engine: fakeEngine() });
  const aborted = await handler('save', { patch: { mode: 'off' } }, { aborted: true }, owner);
  assert.equal(aborted.error.code, 'think-brake/aborted');
  const throwing = await handler('reset', {}, { throwIfAborted() { throw new Error('cancelled'); } }, owner);
  assert.equal(throwing.error.code, 'think-brake/aborted');
  assert.equal(editor.calls.length, 0);
});

test('RPC save validates payloads and patches before touching the config editor', async () => {
  const editor = fakeEditor(rawBase());
  const handler = createSettingsRpcHandler({ ctx: fakeCtx(editor), engine: fakeEngine() });
  const invalidPayloads = [
    undefined,
    null,
    [],
    'patch',
    {},
    { patch: null },
    { patch: {} },
    { patch: { mode: 'always' } },
    { patch: { mode: 'auto', metricsDir: 'C:\\elsewhere' } },
    { patch: { detector: { stopMarkers: [] } } },
    { patch: { mode: 'auto', extra: true } },
    { patch: { mode: 'auto' }, extra: true },
    JSON.parse('{"patch":{"__proto__":{"polluted":true}}}'),
  ];
  for (const payload of invalidPayloads) {
    const result = await handler('save', payload, undefined, owner);
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(result.error.code, 'think-brake/invalid');
  }
  assert.equal(editor.calls.length, 0);
  assert.equal(({}).polluted, undefined);
});

test('RPC save reports missing configEditor or fiber.entry explicitly', async () => {
  const engine = fakeEngine();
  const savePayload = { patch: { mode: 'off' } };
  const cases = [
    createSettingsRpcHandler({ ctx: { fiber: { entry: { id: 'think-brake' } } }, engine }),
    createSettingsRpcHandler({ ctx: fakeCtx(undefined, { id: 'think-brake' }), engine }),
    createSettingsRpcHandler({ ctx: fakeCtx(fakeEditor(rawBase()), null), engine }),
    createSettingsRpcHandler({ ctx: fakeCtx({}, { id: 'think-brake' }), engine }),
  ];
  for (const handler of cases) {
    for (const action of ['save', 'reset']) {
      const result = await handler(action, action === 'save' ? savePayload : {}, undefined, owner);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'think-brake/unavailable');
      assert.match(result.error.message, /Native configuration is not available/);
    }
  }
});

test('RPC save persists a validated patch through editor.edit and preserves unrelated config', async () => {
  const raw = rawBase();
  const before = structuredClone(raw);
  const editor = fakeEditor(raw);
  const entry = { id: 'think-brake', marker: 'the-real-entry' };
  const ctx = fakeCtx(editor, entry);
  const handler = createSettingsRpcHandler({ ctx, engine: fakeEngine() });
  const result = await handler('save', { patch: fullPatch() }, undefined, owner);
  assert.deepEqual(result, { ok: true, value: { saved: true } });
  assert.equal(editor.calls.length, 1);
  assert.equal(editor.calls[0].entry, entry);
  assert.deepEqual(raw, before);
  const saved = editor.state.current;
  assert.equal(saved.mode, 'remind');
  assert.equal(saved.budgetEnabled, true);
  assert.equal(saved.detector.enabled, false);
  assert.equal(saved.detector.maxRecoveryAttempts, 1);
  assert.equal(saved.detector.minObserveChars, 96);
  assert.deepEqual(saved.detector.stopMarkers, ['stopped', 'final']);
  assert.equal(saved.tokenNgram.enabled, true);
  assert.equal(saved.tokenNgram.mode, 'enforce');
  assert.deepEqual(saved.tokenNgram.channels, ['reasoning']);
  assert.equal(saved.finalMaxTokens, 2048);
  assert.equal(saved.finalTimeoutMs, 30000);
  assert.equal(saved.metricsDir, raw.metricsDir);
  assert.equal(saved.softSteps, raw.softSteps);
  assert.deepEqual(saved.readOnlyTools, raw.readOnlyTools);
  assert.deepEqual(saved.customUnrelated, raw.customUnrelated);
  assert.equal(normalizeConfig(saved).tokenNgram.mode, 'enforce');
});

test('RPC reset persists UI defaults through editor.edit while preserving unrelated config', async () => {
  const raw = rawWithFullPatch();
  const editor = fakeEditor(raw);
  const handler = createSettingsRpcHandler({ ctx: fakeCtx(editor), engine: fakeEngine() });
  const result = await handler('reset', {}, undefined, owner);
  assert.deepEqual(result, { ok: true, value: { saved: true, reset: true } });
  assert.equal(editor.calls.length, 1);
  const saved = editor.state.current;
  assert.equal(saved.mode, 'auto');
  assert.equal(saved.budgetEnabled, false);
  assert.equal(saved.detector.enabled, true);
  assert.equal(saved.detector.maxRecoveryAttempts, 2);
  assert.equal(saved.tokenNgram.enabled, false);
  assert.equal(saved.tokenNgram.mode, 'shadow');
  assert.equal(saved.finalMaxTokens, 4096);
  assert.equal(saved.finalTimeoutMs, 45000);
  assert.equal(saved.metricsDir, raw.metricsDir);
  assert.equal(saved.softSteps, raw.softSteps);
  assert.equal(saved.detector.minObserveChars, 96);
  assert.deepEqual(saved.detector.stopMarkers, ['stopped', 'final']);
  assert.deepEqual(saved.tokenNgram.channels, ['reasoning']);
  assert.deepEqual(saved.customUnrelated, { keep: true });
});

test('RPC save and reset classify editor failures and normalization conflicts without leaking internals', async () => {
  const secret = 'C:\\private\\profile\\cordis.patch.yml token=secret-value';
  const failing = fakeEditor(rawBase(), { error: new Error(secret) });
  const handler = createSettingsRpcHandler({ ctx: fakeCtx(failing), engine: fakeEngine() });
  for (const action of ['save', 'reset']) {
    const result = await handler(action, action === 'save' ? { patch: { mode: 'off' } } : {}, undefined, owner);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'think-brake/save-failed');
    assert.equal(result.error.message.includes('secret-value'), false);
    assert.equal(result.error.message.includes('cordis.patch.yml'), false);
  }
  assert.equal(failing.calls.length, 2);

  const conflict = { ...rawBase(), softSteps: 30, hardSteps: 24 };
  conflict.detector = { ...rawBase().detector };
  conflict.tokenNgram = { ...rawBase().tokenNgram };
  const conflictEditor = fakeEditor(conflict);
  const conflictHandler = createSettingsRpcHandler({ ctx: fakeCtx(conflictEditor), engine: fakeEngine() });
  const result = await conflictHandler('save', { patch: { mode: 'remind' } }, undefined, owner);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'think-brake/invalid');
  assert.match(result.error.message, /softSteps must be smaller than hardSteps/);
});
