import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = await readFile(path.join(root, 'client.js'), 'utf8');
const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const plain = (value) => JSON.parse(JSON.stringify(value));

const ReactStub = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children };
  },
  useReducer() { throw new Error('Panel hooks should only run inside a React renderer'); },
  useState() { throw new Error('Panel hooks should only run inside a React renderer'); },
  useRef() { throw new Error('Panel hooks should only run inside a React renderer'); },
  useEffect() { throw new Error('Panel hooks should only run inside a React renderer'); },
  Fragment: Symbol('Fragment'),
};

const DEFAULTS = {
  mode: 'auto',
  budgetEnabled: false,
  detector: { enabled: true, maxRecoveryAttempts: 2 },
  tokenNgram: { enabled: false, mode: 'shadow' },
  finalMaxTokens: 4096,
  finalTimeoutMs: 45000,
};

function makeValue(overrides = {}) {
  return {
    version: '0.5.1',
    config: {
      mode: 'remind',
      budgetEnabled: true,
      detector: { enabled: false, maxRecoveryAttempts: 1 },
      tokenNgram: { enabled: true, mode: 'enforce' },
      finalMaxTokens: 2048,
      finalTimeoutMs: 30000,
      privatePath: 'C:\\private\\metrics',
    },
    defaults: plain(DEFAULTS),
    runtime: {
      turns: 7,
      degenerationHits: 3,
      forcedFinals: 2,
      finalAnswers: 1,
      blocks: 5,
      estimatedSavedSteps: 9,
      privateHistory: [{ secret: true }],
    },
    extra: 'not-for-the-client',
    ...overrides,
  };
}

function loadClient() {
  let definition;
  const styleLog = { created: [], appended: [], removed: [] };
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { definition = value; } } },
    document: {
      createElement() {
        const node = {
          attributes: {},
          textContent: '',
          removed: false,
          setAttribute(name, value) { this.attributes[name] = value; },
          remove() { node.removed = true; styleLog.removed.push(node); },
        };
        styleLog.created.push(node);
        return node;
      },
      head: { appendChild(node) { styleLog.appended.push(node); } },
    },
    AbortController,
    setTimeout,
    clearTimeout,
    console,
  };
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react');
    return ReactStub;
  });
  const api = plugin.__dshThinkBrakeInternals;
  return { definition, plugin, api, sandbox, styleLog };
}

function createHarness(plugin, options = {}) {
  const styleLog = options.styleLog || { created: [], appended: [], removed: [] };
  const effects = [];
  const slotInjectCalls = [];
  const registrations = [];
  const dictionaries = new Map();
  let nextId = 1;
  const connection = {
    rpc: {
      calls: [],
      async call(...args) {
        this.calls.push(args);
        return { ok: true, value: null };
      },
    },
  };
  const locale = {
    register(namespace, dictionary) {
      dictionaries.set(namespace, dictionary);
      return () => dictionaries.delete(namespace);
    },
    bind(namespace) {
      return (key) => {
        const dictionary = dictionaries.get(namespace);
        return dictionary && dictionary.zh && key in dictionary.zh ? dictionary.zh[key] : key;
      };
    },
  };
  const slots = {
    inject(name, callback) {
      slotInjectCalls.push(name);
      const inner = callback();
      return () => { if (typeof inner === 'function') inner(); };
    },
    register(slotOptions, component) {
      const id = nextId++;
      const record = { id, options: slotOptions, component, disposed: false };
      registrations.push(record);
      return () => { record.disposed = true; };
    },
  };
  const ctx = {
    connection,
    locale,
    slots,
    effect(callback, label) {
      const result = callback();
      effects.push({ label, result, cleaned: false });
      return result;
    },
  };
  const harness = {
    ctx,
    styleLog,
    effects,
    slotInjectCalls,
    registrations,
    dictionaries,
    activeRegistrations() { return registrations.filter((record) => !record.disposed); },
    dispose() {
      for (let index = effects.length - 1; index >= 0; index -= 1) {
        const effect = effects[index];
        if (effect.cleaned) continue;
        effect.cleaned = true;
        if (typeof effect.result === 'function') effect.result();
      }
    },
  };
  if (options.apply !== false) plugin.apply(ctx);
  return harness;
}

test('package and client manifest expose the web client while preserving the existing bundle config', () => {
  assert.equal(packageJson.name, 'dsh-think-brake');
  assert.equal(packageJson.version, '0.5.1');
  assert.equal(packageJson.type, 'module');
  assert.equal(packageJson.exports['.'], './index.js');
  assert.equal(packageJson.exports['./client'], './client.js');
  assert.equal(packageJson.exports['./icon'], './icon.svg');
  assert.deepEqual(packageJson.dsh.bundle, { patch: './cordis.patch.yml' });
  assert.deepEqual(packageJson.dsh.client, {
    platform: 'web',
    inject: [
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-ui-slots',
      '@deepseek-ai/dsh-client-connection',
    ],
  });
  assert.equal(packageJson.engines.dsh, '>=0.3.0-rc.4 <0.5.0-0');
  for (const relative of ['index.js', 'client.js', 'settings.js', 'engine.js', 'detector.js', 'token-ngram.js', 'config.js', 'metrics.js', 'logger.js', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'LICENSE']) {
    assert.ok(packageJson.files.includes(relative), `package files: ${relative}`);
  }

  const { definition, plugin, api } = loadClient();
  assert.equal(definition.id, 'dsh-think-brake');
  assert.equal(typeof plugin.apply, 'function');
  assert.deepEqual(plain(plugin.inject), ['connection', 'slots', 'locale']);
  assert.equal(api.RPC_CHANNEL, '/think-brake');
  assert.deepEqual(plain(api.FALLBACK_DEFAULTS), DEFAULTS);
  assert.deepEqual(plain(api.MODES), ['auto', 'remind', 'off']);
  assert.deepEqual(plain(api.NGRAM_MODES), ['shadow', 'enforce']);
  assert.match(source, /const TOOLBOX_REGISTRY_KEY = "__dshWioaaToolboxV1";/);
});

test('client dictionaries are complete in Chinese and English and cover every rendered key', () => {
  const { api } = loadClient();
  const zh = api.MESSAGES.zh;
  const en = api.MESSAGES.en;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const key of Object.keys(zh)) {
    assert.equal(typeof zh[key], 'string', `zh: ${key}`);
    assert.equal(typeof en[key], 'string', `en: ${key}`);
    assert.ok(zh[key].length > 0, `zh empty: ${key}`);
    assert.ok(en[key].length > 0, `en empty: ${key}`);
  }
  const used = new Set([...source.matchAll(/\bt\('([^']+)'\)/g)].map((match) => match[1]));
  for (const mode of api.MODES) {
    for (const suffix of ['label', 'desc', 'error']) {
      if (suffix === 'error') continue;
      used.add(`mode.${mode}.${suffix}`);
    }
  }
  for (const mode of api.NGRAM_MODES) {
    used.add(`ngram.mode.${mode}.label`);
    used.add(`ngram.mode.${mode}.desc`);
  }
  for (const key of ['recovery.attempts.error', 'recovery.tokens.error', 'recovery.timeout.error', 'error.invalid']) used.add(key);
  for (const error of [
    { code: 'think-brake/forbidden' },
    { code: 'think-brake/invalid' },
    { code: 'think-brake/unavailable' },
    { code: 'think-brake/save-failed' },
    { code: 'think-brake/status-failed' },
    { code: 'other' },
  ]) used.add(api.rpcFailureKey(error));
  for (const outcome of ['rejected', 'unavailable', 'applied', 'unchanged', 'different', 'unconfirmed', 'unreachable']) {
    for (const operation of ['save', 'reset']) {
      for (const interrupted of [false, true]) {
        used.add(api.noticeForCommit({ outcome, interrupted, error: { code: 'think-brake/invalid' } }, operation).key);
      }
    }
  }
  for (const prefix of ['turns', 'degenerationHits', 'blocks', 'forcedFinals', 'finalAnswers']) {
    assert.ok(prefix.length > 0);
  }
  for (const key of used) {
    assert.ok(key in zh, `zh missing: ${key}`);
    assert.ok(key in en, `en missing: ${key}`);
  }
  assert.match(zh['ngram.disclaimer'], /不是模型/);
  assert.match(zh['ngram.disclaimer'], /token/);
  assert.match(en['ngram.disclaimer'], /not model/i);
  assert.match(zh['budget.desc'], /默认关闭/);
  assert.match(zh['ngram.enabled.badge'], /默认关闭/);
  assert.match(zh['metrics.estimateNote'], /估算/);
  assert.match(zh['status.configuredNote'], /临时指令/);
  assert.match(en['metrics.estimateNote'], /not a measurement/i);
  assert.match(en['status.configuredNote'], /override/i);
});

test('panel styles use prefixed selectors and host theme tokens only', () => {
  const { api } = loadClient();
  const sheet = api.STYLES;
  assert.match(sheet, /\.tb-panel\{/);
  assert.doesNotMatch(sheet, /#[0-9a-f]{3,8}\b/i);
  assert.doesNotMatch(sheet, /\b(?:rgba?|hsla?|oklch|lab|lch)\(/i);
  const classNames = [...sheet.matchAll(/\.([A-Za-z_-][\w-]*)/g)].map((match) => match[1]);
  assert.ok(classNames.length > 30);
  for (const name of classNames) assert.ok(name.startsWith('tb-'), `unprefixed selector: ${name}`);
  assert.match(sheet, /var\(--dsw-alias-brand-primary\)/);
  assert.match(sheet, /prefers-reduced-motion/);
  assert.doesNotMatch(source, /window\.__DSH|https?:\/\//);
});

test('apply registers a cooperative toolbox panel with standalone fallback and no standalone row while a hub is active', () => {
  const { plugin, api, sandbox, styleLog } = loadClient();
  const harness = createHarness(plugin, { styleLog });
  assert.deepEqual(harness.effects.map((effect) => effect.label), [
    'think-brake: dictionaries',
    'think-brake: styles',
    'think-brake: toolbox panel',
  ]);
  assert.equal(harness.styleLog.created.length, 1);
  const styleNode = harness.styleLog.created[0];
  assert.equal(harness.styleLog.appended[0], styleNode);
  assert.equal(styleNode.textContent, api.STYLES);
  assert.equal(Object.hasOwn(styleNode.attributes, 'data-dsh-think-brake-style'), true);
  assert.deepEqual(plain(harness.slotInjectCalls), ['settings.section']);
  assert.equal(harness.registrations.length, 1);
  let registration = harness.registrations[0];
  assert.equal(registration.disposed, false);
  assert.equal(registration.options.name, 'settings.section');
  assert.equal(registration.options.id, 'think-brake');
  assert.equal(registration.options.order, 61);
  assert.equal(registration.options.locale, 'dsh-think-brake');
  assert.equal(registration.options.label(), '思考刹车');
  assert.equal(typeof registration.component, 'function');

  const registry = vm.runInContext('globalThis["__dshWioaaToolboxV1"]', sandbox);
  assert.equal(registry.version, 1);
  assert.equal(registry.hasHub(), false);
  let snapshot = registry.getSnapshot();
  assert.equal(snapshot.length, 1);
  const entry = snapshot[0];
  assert.equal(entry.id, 'think-brake');
  assert.equal(entry.order, 61);
  assert.equal(entry.label(), '思考刹车');
  assert.match(entry.description(), /退化检测/);
  const rendered = entry.render();
  assert.equal(rendered.type, api.ThinkBrakePanel);
  assert.equal(rendered.props.connection, harness.ctx.connection);
  assert.equal(typeof rendered.props.t, 'function');
  assert.equal(rendered.props.t('nav'), '思考刹车');
  assert.deepEqual(Object.keys(rendered.props).sort(), ['connection', 't'], 'render should only pass translator and connection');

  const releaseHub = registry.registerHub('wioaa-hub');
  assert.equal(registry.hasHub(), true);
  assert.equal(harness.slotInjectCalls.length, 1, 'hub registration must not mount another standalone row');
  assert.equal(harness.activeRegistrations().length, 0);
  assert.equal(harness.registrations[0].disposed, true);
  snapshot = registry.getSnapshot();
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].id, 'think-brake');
  assert.equal(entry.render().type, api.ThinkBrakePanel, 'the hub render path keeps working');

  releaseHub();
  assert.equal(registry.hasHub(), false);
  assert.equal(harness.slotInjectCalls.length, 2);
  const active = harness.activeRegistrations();
  assert.equal(active.length, 1);
  assert.notEqual(active[0], harness.registrations[0]);
  assert.equal(active[0].options.name, 'settings.section');
  assert.equal(active[0].options.id, 'think-brake');

  const secondHub = registry.registerHub('another-hub');
  assert.equal(harness.activeRegistrations().length, 0);
  assert.equal(harness.slotInjectCalls.length, 2);
  secondHub();
  assert.equal(harness.activeRegistrations().length, 1);
  assert.equal(harness.slotInjectCalls.length, 3);

  harness.dispose();
  assert.equal(registry.getSnapshot().length, 0);
  assert.equal(harness.activeRegistrations().length, 0);
  assert.equal(styleNode.removed, true);
  assert.deepEqual(harness.styleLog.removed, [styleNode]);
  assert.equal(harness.dictionaries.size, 0);
});

test('a hub that is already active suppresses standalone registration until it releases', () => {
  const { plugin, api } = loadClient();
  const harness = createHarness(plugin, { apply: false });
  const registry = api.toolPanelRegistry();
  const releaseHub = registry.registerHub('preexisting-hub');
  plugin.apply(harness.ctx);
  assert.equal(registry.hasHub(), true);
  assert.equal(harness.slotInjectCalls.length, 0);
  assert.equal(harness.activeRegistrations().length, 0);
  assert.equal(registry.getSnapshot().length, 1);
  assert.equal(registry.getSnapshot()[0].render().type, api.ThinkBrakePanel);

  releaseHub();
  assert.equal(harness.slotInjectCalls.length, 1);
  assert.equal(harness.activeRegistrations().length, 1);
  harness.dispose();
  assert.equal(registry.getSnapshot().length, 0);
  assert.equal(harness.activeRegistrations().length, 0);
});

test('snapshotFromValue keeps only validated UI config and sanitized runtime counters', () => {
  const { api } = loadClient();
  const snapshot = api.snapshotFromValue(makeValue());
  assert.deepEqual(plain(snapshot), {
    version: '0.5.1',
    config: {
      mode: 'remind',
      budgetEnabled: true,
      detector: { enabled: false, maxRecoveryAttempts: 1 },
      tokenNgram: { enabled: true, mode: 'enforce' },
      finalMaxTokens: 2048,
      finalTimeoutMs: 30000,
    },
    defaults: DEFAULTS,
    runtime: {
      turns: 7,
      degenerationHits: 3,
      forcedFinals: 2,
      finalAnswers: 1,
      blocks: 5,
      estimatedSavedSteps: 9,
    },
  });
  assert.equal('privateHistory' in snapshot.runtime, false);
  assert.equal('privatePath' in snapshot.config, false);

  const badRuntime = api.snapshotFromValue(makeValue({ runtime: { turns: -1, blocks: Infinity, forcedFinals: '2' } }));
  assert.equal(badRuntime.runtime.turns, 0);
  assert.equal(badRuntime.runtime.blocks, 0);
  assert.equal(badRuntime.runtime.forcedFinals, 0);
  assert.equal(badRuntime.runtime.estimatedSavedSteps, 0);

  for (const value of [null, undefined, [], 'status', {}, makeValue({ config: { ...makeValue().config, mode: 'always' } }), makeValue({ config: { ...makeValue().config, detector: { enabled: true, maxRecoveryAttempts: -1 } } }), makeValue({ config: { ...makeValue().config, tokenNgram: { enabled: false, mode: 'audit' } } }), makeValue({ config: { ...makeValue().config, finalTimeoutMs: 0 } }), makeValue({ defaults: null })]) {
    assert.equal(api.snapshotFromValue(value), null);
  }
});

test('form parsing validates integer and positive-number inputs using safe ranges', () => {
  const { api } = loadClient();
  assert.equal(api.parseIntegerInput('0', 0), 0);
  assert.equal(api.parseIntegerInput(' 0042 ', 0), 42);
  assert.equal(api.parseIntegerInput('4096', 1), 4096);
  for (const value of ['', ' ', '-1', '1.5', '1e2', '0x10', 'abc', '9007199254740992', Infinity, null, undefined]) {
    assert.equal(api.parseIntegerInput(value, 0), null, `integer ${String(value)}`);
  }
  assert.equal(api.parsePositiveNumberInput('45000'), 45000);
  assert.equal(api.parsePositiveNumberInput('45000.0'), 45000);
  assert.equal(api.parsePositiveNumberInput('45.'), 45);
  assert.equal(api.parsePositiveNumberInput('.5'), 0.5);
  assert.equal(api.parsePositiveNumberInput('1e3'), 1000);
  for (const value of ['', '0', '0.0', '-1', 'abc', 'Infinity', 'NaN', '1e999', '0x10', '1,000', null, undefined]) {
    assert.equal(api.parsePositiveNumberInput(value), null, `number ${String(value)}`);
  }

  const initial = api.formFromConfig(api.uiConfigOf(api.FALLBACK_DEFAULTS));
  assert.deepEqual(plain(initial), {
    mode: 'auto',
    budgetEnabled: false,
    detectorEnabled: true,
    maxRecoveryAttempts: '2',
    tokenNgramEnabled: false,
    tokenNgramMode: 'shadow',
    finalMaxTokens: '4096',
    finalTimeoutMs: '45000',
  });
  const checked = api.validateForm(initial);
  assert.equal(checked.ok, true);
  assert.deepEqual(plain(checked.patch), {
    mode: 'auto',
    budgetEnabled: false,
    detector: { enabled: true, maxRecoveryAttempts: 2 },
    tokenNgram: { enabled: false, mode: 'shadow' },
    finalMaxTokens: 4096,
    finalTimeoutMs: 45000,
  });
  assert.equal(api.sameUiConfig(checked.patch, api.FALLBACK_DEFAULTS), true);
  assert.equal(api.draftMatchesConfig(initial, api.FALLBACK_DEFAULTS), true);
  assert.equal(api.draftMatchesConfig({ ...initial, finalTimeoutMs: '45000.0' }, api.FALLBACK_DEFAULTS), true);
  assert.equal(api.draftMatchesConfig({ ...initial, maxRecoveryAttempts: '02' }, api.FALLBACK_DEFAULTS), true);
  assert.equal(api.draftMatchesConfig({ ...initial, detectorEnabled: false }, api.FALLBACK_DEFAULTS), false);

  const zero = api.validateForm({ ...initial, maxRecoveryAttempts: '0', finalTimeoutMs: '1e3' });
  assert.equal(zero.ok, true);
  assert.equal(zero.patch.detector.maxRecoveryAttempts, 0);
  assert.equal(zero.patch.finalTimeoutMs, 1000);

  const invalid = api.validateForm({ ...initial, maxRecoveryAttempts: '-1', finalMaxTokens: '0', finalTimeoutMs: '0' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.patch, null);
  assert.deepEqual(plain(invalid.errors), {
    maxRecoveryAttempts: 'recovery.attempts.error',
    finalMaxTokens: 'recovery.tokens.error',
    finalTimeoutMs: 'recovery.timeout.error',
  });
});

test('formatCount, RPC failure mapping, and commit notices use honest localized states', () => {
  const { api } = loadClient();
  assert.equal(api.formatCount(0), '0');
  assert.equal(api.formatCount(1234567), '1,234,567');
  assert.equal(api.formatCount(-5), '0');
  assert.equal(api.formatCount(Infinity), '0');
  assert.equal(api.formatCount('9'), '0');
  assert.equal(api.rpcFailureKey({ code: 'think-brake/forbidden' }), 'error.forbidden');
  assert.equal(api.rpcFailureKey({ code: 'think-brake/invalid' }), 'error.invalid');
  assert.equal(api.rpcFailureKey({ code: 'think-brake/unavailable' }), 'error.unavailable');
  assert.equal(api.rpcFailureKey({ code: 'think-brake/save-failed' }), 'error.saveFailed');
  assert.equal(api.rpcFailureKey({ code: 'think-brake/status-failed' }), 'error.badResponse');
  assert.equal(api.rpcFailureKey({ code: 'something/else' }), 'error.rejected');
  assert.equal(api.rpcFailureKey(null), 'error.rejected');
  assert.equal(api.transportFailureKey({ code: 'client/unavailable' }), 'error.transport');
  assert.equal(api.transportFailureKey(new TypeError('Failed to fetch')), 'error.transport');
  const networkError = Object.assign(new Error('PRIVATE_RESPONSE_BODY'), { name: 'HostRpcError', code: 'HTTP_404', status: 404, body: 'PRIVATE_BODY' });
  assert.deepEqual(plain(api.transportErrorFacts(networkError)), { name: 'HostRpcError', code: 'HTTP_404', status: 404 });
  assert.equal(JSON.stringify(api.transportErrorFacts(networkError)).includes('PRIVATE'), false);
  const plainRc5Error = new Error('RPC call failed with HTTP 404: PRIVATE_RESPONSE_BODY');
  assert.deepEqual(plain(api.transportErrorFacts(plainRc5Error)), { name: 'Error', status: 404 });
  assert.equal(JSON.stringify(api.transportErrorFacts(plainRc5Error)).includes('PRIVATE'), false);
  assert.deepEqual(plain(api.transportErrorFacts(new Error('PRIVATE_MESSAGE_WITHOUT_STATUS 12345'))), { name: 'Error' });
  assert.deepEqual(plain(api.transportErrorFacts(null)), {});

  assert.deepEqual(plain(api.noticeForCommit({ outcome: 'rejected', error: { code: 'think-brake/invalid' } }, 'save')), { kind: 'error', key: 'error.invalid' });
  assert.deepEqual(plain(api.noticeForCommit({ outcome: 'unavailable' }, 'save')), { kind: 'error', key: 'error.unavailable' });
  assert.deepEqual(plain(api.noticeForCommit({ outcome: 'applied', interrupted: false }, 'save')), { kind: 'success', key: 'notice.saved' });
  assert.deepEqual(plain(api.noticeForCommit({ outcome: 'applied', interrupted: true }, 'save')), { kind: 'success', key: 'notice.savedReconnected' });
  assert.deepEqual(plain(api.noticeForCommit({ outcome: 'applied', interrupted: false }, 'reset')), { kind: 'success', key: 'notice.reset' });
  assert.deepEqual(plain(api.noticeForCommit({ outcome: 'applied', interrupted: true }, 'reset')), { kind: 'success', key: 'notice.resetReconnected' });
  assert.deepEqual(plain(api.noticeForCommit({ outcome: 'unchanged', interrupted: false }, 'save')), { kind: 'error', key: 'error.notSaved' });
  assert.deepEqual(plain(api.noticeForCommit({ outcome: 'unchanged', interrupted: true }, 'save')), { kind: 'error', key: 'error.notSavedInterrupted' });
  assert.deepEqual(plain(api.noticeForCommit({ outcome: 'different' }, 'save')), { kind: 'warning', key: 'warning.changedElsewhere' });
  assert.deepEqual(plain(api.noticeForCommit({ outcome: 'unconfirmed' }, 'save')), { kind: 'warning', key: 'warning.unconfirmed' });
  assert.deepEqual(plain(api.noticeForCommit({ outcome: 'unreachable' }, 'save')), { kind: 'warning', key: 'warning.pending' });
});

test('client reducer loads status, preserves dirty drafts across refresh, and adopts forced saved baselines', () => {
  const { api } = loadClient();
  let state = api.initialClientState();
  assert.equal(state.phase, 'loading');
  assert.equal(state.saved, null);
  assert.deepEqual(plain(state.defaults), DEFAULTS);
  assert.deepEqual(plain(state.draft), {
    mode: 'auto',
    budgetEnabled: false,
    detectorEnabled: true,
    maxRecoveryAttempts: '2',
    tokenNgramEnabled: false,
    tokenNgramMode: 'shadow',
    finalMaxTokens: '4096',
    finalTimeoutMs: '45000',
  });
  assert.deepEqual(plain(state.runtime), {
    turns: 0,
    degenerationHits: 0,
    forcedFinals: 0,
    finalAnswers: 0,
    blocks: 0,
    estimatedSavedSteps: 0,
  });

  let snapshot = api.snapshotFromValue(makeValue());
  state = api.clientReducer(state, { type: 'status/loaded', snapshot });
  assert.equal(state.phase, 'ready');
  assert.deepEqual(plain(state.saved), plain(snapshot.config));
  assert.deepEqual(plain(state.defaults), DEFAULTS);
  assert.equal(state.draft.mode, 'remind');
  assert.equal(state.draft.maxRecoveryAttempts, '1');
  assert.equal(state.runtime.turns, 7);
  assert.equal(state.version, '0.5.1');

  state = api.clientReducer(state, { type: 'draft/changed', draft: { ...state.draft, mode: 'off', finalMaxTokens: '1024' }, notice: { kind: 'info', key: 'notice.refreshed' } });
  assert.equal(state.notice, null, 'editing clears transient feedback');

  const refreshed = api.snapshotFromValue(makeValue({ runtime: { ...makeValue().runtime, turns: 8 } }));
  state = api.clientReducer(state, { type: 'status/loaded', snapshot: refreshed, notice: { kind: 'info', key: 'notice.refreshed' } });
  assert.equal(state.draft.mode, 'off', 'dirty draft survives a status refresh');
  assert.equal(state.draft.finalMaxTokens, '1024');
  assert.equal(state.saved.mode, 'remind');
  assert.equal(state.runtime.turns, 8);
  assert.equal(state.notice.key, 'notice.refreshed');

  const cleanState = api.clientReducer({ ...state, draft: api.formFromConfig(state.saved) }, { type: 'status/loaded', snapshot: refreshed });
  assert.equal(cleanState.draft.mode, 'remind', 'a clean draft adopts the authoritative saved configuration');
  assert.equal(cleanState.draft.finalMaxTokens, '2048');

  const forced = api.clientReducer(state, {
    type: 'status/loaded',
    snapshot: api.snapshotFromValue(makeValue({ config: { ...makeValue().config, mode: 'auto', finalMaxTokens: 4096 } })),
    forceDraft: true,
  });
  assert.equal(forced.draft.mode, 'auto', 'a successfully applied reset replaces even a previously dirty draft');
  assert.equal(forced.draft.finalMaxTokens, '4096');

  const failedInitial = api.clientReducer(api.initialClientState(), { type: 'status/failed', errorKey: 'error.network' });
  assert.equal(failedInitial.phase, 'unavailable');
  assert.equal(failedInitial.loadError, 'error.network');
  const failedRefresh = api.clientReducer(state, { type: 'status/failed', errorKey: 'error.forbidden' });
  assert.equal(failedRefresh.phase, 'ready');
  assert.equal(failedRefresh.saved.mode, 'remind');
  assert.equal(failedRefresh.draft.mode, 'off');
  assert.deepEqual(plain(failedRefresh.notice), { kind: 'error', key: 'error.forbidden' });

  const restarted = api.clientReducer(failedRefresh, { type: 'status/start' });
  assert.equal(restarted.notice, null);
  assert.equal(restarted.saved.mode, 'remind');
  assert.equal(api.clientReducer(state, { type: 'notice/set', notice: null }).notice, null);
  assert.equal(api.clientReducer(state, { type: 'unknown' }), state);
});

test('callRpc uses the fixed channel and payload convention and reports missing connections', async () => {
  const { api } = loadClient();
  const calls = [];
  const signal = { aborted: false };
  const connection = { rpc: { call(...args) { calls.push(args); return Promise.resolve({ ok: true, value: 1 }); } } };
  assert.deepEqual(plain(await api.callRpc(connection, 'status', undefined, signal)), { ok: true, value: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/think-brake');
  assert.equal(calls[0][1], 'status');
  assert.deepEqual(plain(calls[0][2]), {});
  assert.equal(calls[0][3], signal);
  await api.callRpc(connection, 'save', { patch: { mode: 'off' } });
  assert.equal(calls[1][0], '/think-brake');
  assert.equal(calls[1][1], 'save');
  assert.deepEqual(plain(calls[1][2]), { patch: { mode: 'off' } });
  await assert.rejects(() => api.callRpc({}, 'status'), (error) => error.code === 'client/unavailable');
  await assert.rejects(() => api.callRpc(null, 'status'), (error) => error.code === 'client/unavailable');
});

test('confirmSavedConfig observes the target, old values, different values, or an unreachable host within bounds', async () => {
  const { api } = loadClient();
  const baseline = plain(makeValue().config);
  delete baseline.privatePath;
  const target = { ...baseline, mode: 'off', finalMaxTokens: 1024 };
  const targetValue = makeValue({ config: plain(target) });
  const baselineValue = makeValue({ config: plain(baseline) });
  const differentValue = makeValue({ config: { ...plain(baseline), mode: 'auto', finalTokens: 999 } });

  let calls = 0;
  let applied = await api.confirmSavedConfig({ call: async () => { calls += 1; return { ok: true, value: targetValue }; }, target, baseline, delays: [1, 1, 1], wait: async () => {} });
  assert.equal(applied.outcome, 'applied');
  assert.equal(applied.rounds, 1);
  assert.equal(calls, 1);

  calls = 0;
  const waits = [];
  const responses = [new Error('restarting'), { ok: true, value: baselineValue }, { ok: false, error: { code: 'think-brake/unavailable' } }, { ok: true, value: targetValue }];
  applied = await api.confirmSavedConfig({
    call: async () => {
      const next = responses[calls++];
      if (next instanceof Error) throw next;
      return next;
    },
    target,
    baseline,
    delays: [10, 20, 30, 40],
    wait: async (milliseconds) => { waits.push(milliseconds); },
  });
  assert.equal(applied.outcome, 'applied');
  assert.equal(applied.rounds, 4);
  assert.equal(calls, 4);
  assert.deepEqual(waits, [10, 20, 30]);

  const always = (handler) => api.confirmSavedConfig({
    call: async (signal) => {
      assert.equal(typeof signal, 'undefined');
      return handler();
    },
    target,
    baseline,
    delays: [1, 2, 3],
    wait: async () => {},
  });
  const unreachable = await always(() => { throw new Error('down'); });
  assert.equal(unreachable.outcome, 'unreachable');
  assert.equal(unreachable.rounds, 3);
  const unchanged = await always(() => ({ ok: true, value: baselineValue }));
  assert.equal(unchanged.outcome, 'unchanged');
  assert.equal(unchanged.snapshot.config.mode, baseline.mode);
  const different = await always(() => ({ ok: true, value: differentValue }));
  assert.equal(different.outcome, 'different');
  assert.equal(different.snapshot.config.mode, 'auto');
  const unconfirmed = await api.confirmSavedConfig({ call: async () => ({ ok: false, error: { code: 'think-brake/forbidden' } }), target, baseline, delays: [1, 2], wait: async () => { throw new Error('should not wait'); } });
  assert.equal(unconfirmed.outcome, 'unconfirmed');
  assert.equal(unconfirmed.rounds, 1);
  let malformedCalls = 0;
  const malformedThenTarget = await api.confirmSavedConfig({
    call: async () => (++malformedCalls === 1 ? { ok: true, value: { config: null } } : { ok: true, value: targetValue }),
    target,
    baseline,
    delays: [4, 4],
    wait: async () => {},
  });
  assert.equal(malformedThenTarget.outcome, 'applied');
  assert.equal(malformedThenTarget.rounds, 2);

  await assert.rejects(
    () => api.confirmSavedConfig({ call: async () => targetValue, target, baseline, delays: [1], wait: async () => {} , signal: { aborted: true } }),
    (error) => error.name === 'AbortError',
  );
});

test('waitFor resolves normally and rejects promptly on abort', async () => {
  const { api } = loadClient();
  await api.waitFor(1);
  const controller = new AbortController();
  const pending = api.waitFor(5000, controller.signal);
  controller.abort();
  await assert.rejects(() => pending, (error) => error && error.name === 'AbortError');
});

test('transactSettings does not retry explicit host rejections and verifies ambiguous transports by polling status', async () => {
  const { api } = loadClient();
  const baseline = plain(makeValue().config);
  delete baseline.privatePath;
  const target = { ...baseline, mode: 'off' };
  const targetValue = makeValue({ config: plain(target) });
  const statusSuccess = async () => ({ ok: true, value: targetValue });

  const calls = [];
  let confirming = 0;
  let result = await api.transactSettings({
    call: async (action, payload) => { calls.push([action, plain(payload)]); return action === 'save' ? { ok: true, value: { saved: true } } : statusSuccess(); },
    action: 'save',
    payload: { patch: { mode: 'off' } },
    target,
    baseline,
    signal: null,
    delays: [1, 2],
    wait: async () => {},
    onConfirming() { confirming += 1; },
  });
  assert.equal(result.outcome, 'applied');
  assert.equal(result.interrupted, false);
  assert.equal(confirming, 1);
  assert.deepEqual(calls[0], ['save', { patch: { mode: 'off' } }]);
  assert.deepEqual(calls[1], ['status', {}]);

  calls.length = 0;
  confirming = 0;
  let statusCalls = 0;
  result = await api.transactSettings({
    call: async (action) => {
      calls.push(action);
      if (action !== 'status') throw new Error('socket dropped after write');
      statusCalls += 1;
      if (statusCalls === 1) throw new Error('still restarting');
      return { ok: true, value: targetValue };
    },
    action: 'reset',
    payload: {},
    target,
    baseline,
    signal: null,
    delays: [1, 2],
    wait: async () => {},
    onConfirming() { confirming += 1; },
  });
  assert.equal(result.outcome, 'applied');
  assert.equal(result.interrupted, true);
  assert.equal(confirming, 1);
  assert.deepEqual(calls, ['reset', 'status', 'status']);

  calls.length = 0;
  confirming = 0;
  result = await api.transactSettings({
    call: async (action) => { calls.push(action); return { ok: false, error: { code: 'think-brake/invalid', message: 'bad field' } }; },
    action: 'save',
    payload: { patch: { mode: 'off' } },
    target,
    baseline,
    signal: null,
    onConfirming() { confirming += 1; },
  });
  assert.equal(result.outcome, 'rejected');
  assert.equal(result.error.code, 'think-brake/invalid');
  assert.deepEqual(calls, ['save']);
  assert.equal(confirming, 0);

  calls.length = 0;
  result = await api.transactSettings({
    call: async (action) => {
      calls.push(action);
      const error = new Error('no connection');
      error.code = 'client/unavailable';
      throw error;
    },
    action: 'save',
    payload: { patch: {} },
    target,
    baseline,
    onConfirming() { confirming += 1; },
  });
  assert.equal(result.outcome, 'unavailable');
  assert.deepEqual(calls, ['save']);
  assert.equal(confirming, 0);

  const unchanged = await api.transactSettings({
    call: async (action) => action === 'save' ? { ok: true, value: { saved: true } } : { ok: true, value: makeValue({ config: plain(baseline) }) },
    action: 'save',
    payload: { patch: { mode: 'off' } },
    target,
    baseline,
    delays: [1],
    wait: async () => {},
  });
  assert.equal(unchanged.outcome, 'unchanged');
  assert.equal(unchanged.interrupted, false);
});
