import { DEFAULT_CONFIG, normalizeConfig } from './config.js';
import { DEFAULT_DETECTOR_CONFIG } from './detector.js';
import { DEFAULT_TOKEN_NGRAM_CONFIG } from './token-ngram.js';

export const PLUGIN_VERSION = '0.5.1';
export const RPC_CHANNEL = '/think-brake';
export const SETTINGS_RPC_ACTIONS = Object.freeze(['status', 'save', 'reset']);
export const SETTINGS_RPC_DEPENDENCIES = Object.freeze(['connection', 'webServer']);
export const SETTINGS_RPC_RETRY_DELAYS = Object.freeze([100, 500, 2000]);

export const DEFAULT_UI_CONFIG = Object.freeze({
  mode: DEFAULT_CONFIG.mode,
  budgetEnabled: DEFAULT_CONFIG.budgetEnabled,
  detector: Object.freeze({
    enabled: DEFAULT_DETECTOR_CONFIG.enabled,
    maxRecoveryAttempts: DEFAULT_DETECTOR_CONFIG.maxRecoveryAttempts,
  }),
  tokenNgram: Object.freeze({
    enabled: DEFAULT_TOKEN_NGRAM_CONFIG.enabled,
    mode: DEFAULT_TOKEN_NGRAM_CONFIG.mode,
  }),
  finalMaxTokens: DEFAULT_CONFIG.finalMaxTokens,
  finalTimeoutMs: DEFAULT_CONFIG.finalTimeoutMs,
});

const MODES = Object.freeze(['auto', 'remind', 'off']);
const NGRAM_MODES = Object.freeze(['shadow', 'enforce']);
const PATCH_KEYS = Object.freeze(['mode', 'budgetEnabled', 'detector', 'tokenNgram', 'finalMaxTokens', 'finalTimeoutMs']);
const DETECTOR_PATCH_KEYS = Object.freeze(['enabled', 'maxRecoveryAttempts']);
const NGRAM_PATCH_KEYS = Object.freeze(['enabled', 'mode']);
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const RUNTIME_KEYS = Object.freeze(['turns', 'degenerationHits', 'forcedFinals', 'finalAnswers', 'blocks', 'estimatedSavedSteps']);

export class SettingsValidationError extends TypeError {
  constructor(message) {
    super(message);
    this.name = 'SettingsValidationError';
    this.code = 'think-brake/invalid';
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownEntries(value, allowedKeys, path) {
  if (!isPlainObject(value)) throw new SettingsValidationError(`think-brake: ${path} must be a plain object`);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || DANGEROUS_KEYS.has(key)) {
      throw new SettingsValidationError(`think-brake: ${path} contains a forbidden key`);
    }
    if (!allowedKeys.includes(key)) {
      throw new SettingsValidationError(`think-brake: ${path} contains unsupported field "${key}"`);
    }
  }
  return Object.entries(value);
}

function booleanField(value, path) {
  if (typeof value !== 'boolean') throw new SettingsValidationError(`think-brake: ${path} must be a boolean`);
  return value;
}

function modeField(value, path) {
  if (!MODES.includes(value)) {
    throw new SettingsValidationError(`think-brake: ${path} must be "auto", "remind", or "off"`);
  }
  return value;
}

function ngramModeField(value, path) {
  if (!NGRAM_MODES.includes(value)) {
    throw new SettingsValidationError(`think-brake: ${path} must be "shadow" or "enforce"`);
  }
  return value;
}

function nonNegativeIntegerField(value, path) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SettingsValidationError(`think-brake: ${path} must be a non-negative integer`);
  }
  return value;
}

function positiveIntegerField(value, path) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new SettingsValidationError(`think-brake: ${path} must be a positive integer`);
  }
  return value;
}

function positiveNumberField(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new SettingsValidationError(`think-brake: ${path} must be a positive finite number`);
  }
  return value;
}

function detectorPatch(value) {
  const checked = {};
  const entries = ownEntries(value, DETECTOR_PATCH_KEYS, 'patch.detector');
  if (entries.length === 0) throw new SettingsValidationError('think-brake: patch.detector must change at least one field');
  for (const [key, field] of entries) {
    if (key === 'enabled') checked.enabled = booleanField(field, 'patch.detector.enabled');
    else checked.maxRecoveryAttempts = nonNegativeIntegerField(field, 'patch.detector.maxRecoveryAttempts');
  }
  return checked;
}

function ngramPatch(value) {
  const checked = {};
  const entries = ownEntries(value, NGRAM_PATCH_KEYS, 'patch.tokenNgram');
  if (entries.length === 0) throw new SettingsValidationError('think-brake: patch.tokenNgram must change at least one field');
  for (const [key, field] of entries) {
    if (key === 'enabled') checked.enabled = booleanField(field, 'patch.tokenNgram.enabled');
    else checked.mode = ngramModeField(field, 'patch.tokenNgram.mode');
  }
  return checked;
}

export function validateUiPatch(patch) {
  const checked = {};
  let fields = 0;
  for (const [key, value] of ownEntries(patch, PATCH_KEYS, 'patch')) {
    fields += 1;
    if (key === 'mode') checked.mode = modeField(value, 'patch.mode');
    else if (key === 'budgetEnabled') checked.budgetEnabled = booleanField(value, 'patch.budgetEnabled');
    else if (key === 'detector') checked.detector = detectorPatch(value);
    else if (key === 'tokenNgram') checked.tokenNgram = ngramPatch(value);
    else if (key === 'finalMaxTokens') checked.finalMaxTokens = positiveIntegerField(value, 'patch.finalMaxTokens');
    else checked.finalTimeoutMs = positiveNumberField(value, 'patch.finalTimeoutMs');
  }
  if (fields === 0) throw new SettingsValidationError('think-brake: patch must change at least one setting');
  return checked;
}

function rejectDangerousOwnKeys(value, path) {
  if (!isPlainObject(value)) return;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || DANGEROUS_KEYS.has(key)) {
      throw new SettingsValidationError(`think-brake: ${path} contains a forbidden key`);
    }
  }
}

function mergedChild(base, patch) {
  const output = { ...base, ...patch };
  return output;
}

export function applyUiPatch(currentRaw, patch) {
  if (currentRaw !== undefined && currentRaw !== null) rejectDangerousOwnKeys(currentRaw, 'current config');
  if (currentRaw !== undefined && currentRaw !== null && !isPlainObject(currentRaw)) {
    throw new SettingsValidationError('think-brake: current config must be a plain object');
  }
  const checked = validateUiPatch(patch);
  const current = currentRaw ?? {};
  const next = { ...current };
  for (const key of ['mode', 'budgetEnabled', 'finalMaxTokens', 'finalTimeoutMs']) {
    if (Object.prototype.hasOwnProperty.call(checked, key)) next[key] = checked[key];
  }
  if (checked.detector) {
    const base = isPlainObject(current.detector) ? current.detector : {};
    rejectDangerousOwnKeys(base, 'current config detector');
    next.detector = mergedChild(base, checked.detector);
  } else if (isPlainObject(current.detector)) {
    rejectDangerousOwnKeys(current.detector, 'current config detector');
  }
  if (checked.tokenNgram) {
    const base = isPlainObject(current.tokenNgram) ? current.tokenNgram : {};
    rejectDangerousOwnKeys(base, 'current config tokenNgram');
    next.tokenNgram = mergedChild(base, checked.tokenNgram);
  } else if (isPlainObject(current.tokenNgram)) {
    rejectDangerousOwnKeys(current.tokenNgram, 'current config tokenNgram');
  }
  try {
    normalizeConfig(next);
  } catch (error) {
    throw new SettingsValidationError(error?.message ?? 'think-brake: invalid configuration');
  }
  return next;
}

export function resetUiConfig(currentRaw) {
  return applyUiPatch(currentRaw, DEFAULT_UI_CONFIG);
}

function uiConfigOf(config) {
  return {
    mode: config.mode,
    budgetEnabled: config.budgetEnabled,
    detector: {
      enabled: config.detector.enabled,
      maxRecoveryAttempts: config.detector.maxRecoveryAttempts,
    },
    tokenNgram: {
      enabled: config.tokenNgram.enabled,
      mode: config.tokenNgram.mode,
    },
    finalMaxTokens: config.finalMaxTokens,
    finalTimeoutMs: config.finalTimeoutMs,
  };
}

function normalizedForSnapshot(config) {
  if (config && typeof config === 'object' && config.detector?.stopMarkers instanceof Set) return config;
  try {
    return normalizeConfig(config);
  } catch (error) {
    throw new SettingsValidationError(error?.message ?? 'think-brake: invalid configuration');
  }
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function uiSnapshot(config, engine = null, version = PLUGIN_VERSION) {
  const normalized = normalizedForSnapshot(config);
  const totals = engine?.totals && typeof engine.totals === 'object' ? engine.totals : {};
  const runtime = {};
  for (const key of RUNTIME_KEYS) runtime[key] = count(totals[key]);
  return {
    version,
    config: uiConfigOf(normalized),
    defaults: {
      mode: DEFAULT_UI_CONFIG.mode,
      budgetEnabled: DEFAULT_UI_CONFIG.budgetEnabled,
      detector: { ...DEFAULT_UI_CONFIG.detector },
      tokenNgram: { ...DEFAULT_UI_CONFIG.tokenNgram },
      finalMaxTokens: DEFAULT_UI_CONFIG.finalMaxTokens,
      finalTimeoutMs: DEFAULT_UI_CONFIG.finalTimeoutMs,
    },
    runtime,
  };
}

function failure(code, message) {
  return { ok: false, error: { code: `think-brake/${code}`, message, details: {} } };
}

function isOwner(peer) {
  return peer?.principal?.kind === 'owner';
}

function isAborted(signal, error) {
  return signal?.aborted === true || error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function savePatchFrom(payload) {
  if (!isPlainObject(payload)) throw new SettingsValidationError('think-brake: save payload must be a plain object');
  const entries = ownEntries(payload, ['patch'], 'save payload');
  if (entries.length !== 1 || entries[0][0] !== 'patch') {
    throw new SettingsValidationError('think-brake: save payload must contain a patch');
  }
  return entries[0][1];
}

function nativeEditor(ctx) {
  if (typeof ctx?.get !== 'function') return null;
  let editor;
  try {
    editor = ctx.get('configEditor');
  } catch {
    return null;
  }
  const entry = ctx?.fiber?.entry;
  if (!editor || typeof editor.edit !== 'function' || entry === undefined || entry === null) return null;
  return { editor, entry };
}

function reportSettings(onEvent, event, fields = {}, level = 'debug') {
  try {
    onEvent?.(event, fields, level);
  } catch {
    // Diagnostics must never break configuration reads or writes.
  }
}

function errorFacts(error) {
  const facts = {};
  if (typeof error?.name === 'string' && error.name) facts.errorName = error.name.slice(0, 80);
  if (typeof error?.code === 'string' && error.code) facts.errorCode = error.code.slice(0, 80);
  if (typeof error?.status === 'number' && Number.isFinite(error.status)) facts.httpStatus = error.status;
  return facts;
}

async function editSettings(ctx, transform, { onEvent, action }) {
  const target = nativeEditor(ctx);
  if (!target) {
    reportSettings(onEvent, 'settings/rpc-failed', { action, stage: 'editor-unavailable' }, 'warn');
    return failure('unavailable', 'Native configuration is not available for editing on this host.');
  }
  let validationError = null;
  try {
    await target.editor.edit(target.entry, (current) => {
      try {
        return transform(current);
      } catch (error) {
        validationError = error;
        throw error;
      }
    });
  } catch (error) {
    if (validationError instanceof SettingsValidationError) {
      reportSettings(onEvent, 'settings/rpc-failed', { action, stage: 'validation' }, 'info');
      return failure('invalid', validationError.message);
    }
    reportSettings(onEvent, 'settings/rpc-failed', { action, stage: 'editor-edit', ...errorFacts(error) }, 'warn');
    return failure('save-failed', 'The native configuration editor could not save these settings.');
  }
  reportSettings(onEvent, 'settings/rpc-completed', { action, outcome: 'saved' }, 'info');
  return { ok: true, value: { saved: true } };
}

export function createSettingsRpcHandler({ ctx, engine, version = PLUGIN_VERSION, onEvent }) {
  return async function handleSettingsRpc(endpoint, payload, signal, peer) {
    const action = SETTINGS_RPC_ACTIONS.includes(endpoint) ? endpoint : 'unknown';
    if (!isOwner(peer)) {
      reportSettings(onEvent, 'settings/rpc-failed', { action, stage: 'auth' }, 'warn');
      return failure('forbidden', 'Owner access is required to manage Think Brake settings.');
    }
    if (isAborted(signal)) {
      reportSettings(onEvent, 'settings/rpc-failed', { action, stage: 'aborted' }, 'debug');
      return failure('aborted', 'The settings request was cancelled.');
    }
    try {
      signal?.throwIfAborted?.();
    } catch {
      reportSettings(onEvent, 'settings/rpc-failed', { action, stage: 'aborted' }, 'debug');
      return failure('aborted', 'The settings request was cancelled.');
    }

    if (endpoint === 'status') {
      try {
        const value = uiSnapshot(engine?.config ?? {}, engine, version);
        reportSettings(onEvent, 'settings/rpc-completed', { action, outcome: 'ok' }, 'info');
        return { ok: true, value };
      } catch (error) {
        reportSettings(onEvent, 'settings/rpc-failed', { action, stage: 'snapshot', ...errorFacts(error) }, 'warn');
        return failure('status-failed', 'Think Brake could not read its current settings.');
      }
    }

    if (endpoint === 'save') {
      let patch;
      try {
        patch = savePatchFrom(payload);
        validateUiPatch(patch);
      } catch (error) {
        reportSettings(onEvent, 'settings/rpc-failed', { action, stage: 'validation' }, 'info');
        if (error instanceof SettingsValidationError) return failure('invalid', error.message);
        return failure('invalid', 'The settings patch is invalid.');
      }
      return editSettings(ctx, (current) => applyUiPatch(current, patch), { onEvent, action });
    }

    if (endpoint === 'reset') {
      const result = await editSettings(ctx, (current) => resetUiConfig(current), { onEvent, action });
      if (result.ok) result.value.reset = true;
      return result;
    }

    reportSettings(onEvent, 'settings/rpc-failed', { action, stage: 'dispatch' }, 'info');
    return failure('not-found', 'Unknown Think Brake settings action.');
  };
}

export function registerSettingsRpc(ctx, options = {}) {
  const { onEvent, retryDelays = SETTINGS_RPC_RETRY_DELAYS } = options;
  if (typeof ctx?.inject !== 'function') {
    reportSettings(onEvent, 'settings/rpc-unavailable', { reason: 'inject-missing' }, 'warn');
    return undefined;
  }
  const dependencies = [...SETTINGS_RPC_DEPENDENCIES];
  const handler = createSettingsRpcHandler({ ctx, ...options });
  reportSettings(onEvent, 'settings/rpc-waiting', { channel: RPC_CHANNEL, dependencies }, 'debug');
  return ctx.inject(dependencies, (scope) => {
    const rpc = scope?.connection?.rpc;
    if (typeof rpc?.handle !== 'function') {
      reportSettings(onEvent, 'settings/rpc-unavailable', { reason: 'rpc-handle-missing', dependencies }, 'warn');
      return undefined;
    }
    const delays = Array.isArray(retryDelays) ? retryDelays : [];
    let attempt = 0;
    let retryTimer = null;
    let disposed = false;
    const dispose = () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
    };
    const register = () => {
      retryTimer = null;
      if (disposed) return;
      attempt += 1;
      try {
        // Host RPC routes belong to the webserver and to this child scope. Waiting
        // for both services avoids a cold-start registration failure that would
        // otherwise stay latched on a failed fiber.
        rpc.handle(RPC_CHANNEL, handler);
        reportSettings(onEvent, 'settings/rpc-registered', { channel: RPC_CHANNEL, dependencies, attempt }, 'info');
      } catch (error) {
        const delay = delays[attempt - 1];
        const retryScheduled = Number.isFinite(delay) && delay >= 0 && !disposed;
        reportSettings(onEvent, 'settings/rpc-registration-failed', {
          channel: RPC_CHANNEL,
          dependencies,
          attempt,
          retryScheduled,
          ...errorFacts(error),
        }, 'error');
        if (retryScheduled) {
          retryTimer = setTimeout(register, delay);
          retryTimer.unref?.();
        } else {
          reportSettings(onEvent, 'settings/rpc-registration-exhausted', { channel: RPC_CHANNEL, dependencies, attempts: attempt }, 'error');
        }
      }
    };
    register();
    return dispose;
  });
}
