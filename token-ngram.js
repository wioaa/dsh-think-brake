export const DEFAULT_TOKEN_NGRAM_CONFIG = Object.freeze({
  enabled: false,
  mode: 'shadow',
  channels: Object.freeze(['reasoning']),
  tokenizer: 'lexical-v1',
  ngramSize: 4,
  windowTokens: 160,
  minTokens: 48,
  checkEveryTokens: 8,
  minOccurrences: 3,
  minRepeatedTokens: 48,
  minRepeatedRatio: 0.65,
});

const NGRAM_MODES = ['shadow', 'enforce'];
const NGRAM_CHANNELS = ['reasoning', 'visible'];

export function normalizeTokenNgramConfig(raw) {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('think-brake: config.tokenNgram must be an object');
  const fallback = DEFAULT_TOKEN_NGRAM_CONFIG;
  const channels = raw.channels ?? fallback.channels;
  if (!Array.isArray(channels) || channels.length === 0 || channels.some(channel => !NGRAM_CHANNELS.includes(channel))) {
    throw new TypeError('think-brake: tokenNgram.channels must be a non-empty array containing only "reasoning" or "visible"');
  }
  const mode = raw.mode ?? fallback.mode;
  if (!NGRAM_MODES.includes(mode)) throw new TypeError('think-brake: tokenNgram.mode must be "shadow" or "enforce"');
  const tokenizer = raw.tokenizer ?? fallback.tokenizer;
  if (tokenizer !== 'lexical-v1') throw new TypeError('think-brake: tokenNgram.tokenizer must be "lexical-v1"');
  const cfg = {
    enabled: boolean(raw, 'enabled', fallback.enabled),
    mode,
    channels: Object.freeze([...new Set(channels)]),
    tokenizer,
    ngramSize: integer(raw, 'ngramSize', fallback.ngramSize, 2, 12),
    windowTokens: integer(raw, 'windowTokens', fallback.windowTokens, 8, 4096),
    minTokens: integer(raw, 'minTokens', fallback.minTokens, 1, 4096),
    checkEveryTokens: integer(raw, 'checkEveryTokens', fallback.checkEveryTokens, 1, 4096),
    minOccurrences: integer(raw, 'minOccurrences', fallback.minOccurrences, 2, 64),
    minRepeatedTokens: integer(raw, 'minRepeatedTokens', fallback.minRepeatedTokens, 2, 4096),
    minRepeatedRatio: ratio(raw, 'minRepeatedRatio', fallback.minRepeatedRatio),
  };
  if (cfg.minTokens < cfg.ngramSize) throw new TypeError('think-brake: tokenNgram.minTokens must be at least ngramSize');
  if (cfg.minTokens > cfg.windowTokens) throw new TypeError('think-brake: tokenNgram.minTokens must not exceed windowTokens');
  if (cfg.checkEveryTokens > cfg.windowTokens) throw new TypeError('think-brake: tokenNgram.checkEveryTokens must not exceed windowTokens');
  if (cfg.minRepeatedTokens > cfg.windowTokens) throw new TypeError('think-brake: tokenNgram.minRepeatedTokens must not exceed windowTokens');
  return Object.freeze(cfg);
}

export class TokenNgramMonitor {
  constructor(config) {
    this.config = normalizeTokenNgramConfig(config);
    this.states = new Map();
  }

  stateOf(channel) {
    if (!this.config.enabled || !this.config.channels.includes(channel)) return null;
    let state = this.states.get(channel);
    if (!state) {
      state = {
        carry: '',
        tokens: [],
        totalTokens: 0,
        sinceCheck: 0,
        checked: false,
        reportedTrigger: false,
        checks: 0,
        wouldTriggerChecks: 0,
        maxRepeatedRatio: 0,
        minUniqueRatio: null,
        maxLongestRepeatedTokens: 0,
        maxOccurrences: 0,
      };
      this.states.set(channel, state);
    }
    return state;
  }

  push(text, channel = 'reasoning') {
    const state = this.stateOf(channel);
    if (!state || typeof text !== 'string' || text.length === 0) return [];
    const changes = [];
    for (const char of text) {
      if (isCjk(char)) {
        this.flushCarry(state, channel, changes);
        this.addToken(state, channel, char.toLowerCase(), changes);
      } else if (WORD_CHAR.test(char)) {
        state.carry += char;
        if (state.carry.length >= MAX_TOKEN_CHARS) this.flushCarry(state, channel, changes);
      } else {
        this.flushCarry(state, channel, changes);
      }
    }
    return changes;
  }

  flushCarry(state, channel, changes) {
    if (!state.carry) return;
    const token = state.carry.toLowerCase();
    state.carry = '';
    this.addToken(state, channel, token, changes);
  }

  addToken(state, channel, token, changes) {
    const cfg = this.config;
    state.tokens.push(token);
    if (state.tokens.length > cfg.windowTokens) state.tokens.shift();
    state.totalTokens += 1;
    state.sinceCheck += 1;
    if (state.tokens.length < cfg.minTokens) return;
    if (!state.checked || state.sinceCheck >= cfg.checkEveryTokens) {
      state.sinceCheck = 0;
      changes.push(this.evaluate(state, channel));
    }
  }

  evaluate(state, channel) {
    const cfg = this.config;
    const n = cfg.ngramSize;
    const window = state.tokens;
    const grams = window.length - n + 1;
    const counts = new Map();
    for (let index = 0; index < grams; index += 1) {
      const key = window.slice(index, index + n).join('\u0001');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    let maxOccurrences = 0;
    for (const count of counts.values()) if (count > maxOccurrences) maxOccurrences = count;
    let repeatedPositions = 0;
    let currentRun = 0;
    let longestRun = 0;
    for (let index = 0; index < grams; index += 1) {
      const count = counts.get(window.slice(index, index + n).join('\u0001')) ?? 1;
      if (count >= cfg.minOccurrences) {
        repeatedPositions += 1;
        currentRun += 1;
        if (currentRun > longestRun) longestRun = currentRun;
      } else {
        currentRun = 0;
      }
    }
    const uniqueRatio = counts.size / grams;
    const repeatedRatio = repeatedPositions / grams;
    const longestRepeatedTokens = longestRun > 0 ? longestRun + n - 1 : 0;
    const wouldTrigger = maxOccurrences >= cfg.minOccurrences
      && longestRepeatedTokens >= cfg.minRepeatedTokens
      && repeatedRatio >= cfg.minRepeatedRatio;
    state.checked = true;
    state.checks += 1;
    state.maxRepeatedRatio = Math.max(state.maxRepeatedRatio, repeatedRatio);
    state.minUniqueRatio = state.minUniqueRatio === null ? uniqueRatio : Math.min(state.minUniqueRatio, uniqueRatio);
    state.maxLongestRepeatedTokens = Math.max(state.maxLongestRepeatedTokens, longestRepeatedTokens);
    state.maxOccurrences = Math.max(state.maxOccurrences, maxOccurrences);
    let trigger = false;
    if (wouldTrigger) {
      state.wouldTriggerChecks += 1;
      if (!state.reportedTrigger) {
        state.reportedTrigger = true;
        trigger = true;
      }
    }
    return {
      trigger,
      features: {
        channel,
        seenTokens: state.totalTokens,
        windowTokens: window.length,
        ngramSize: n,
        grams,
        uniqueGrams: counts.size,
        uniqueRatio: round(uniqueRatio),
        repeatedPositions,
        repeatedRatio: round(repeatedRatio),
        maxOccurrences,
        longestRepeatedTokens,
        minOccurrences: cfg.minOccurrences,
        wouldTrigger,
      },
    };
  }

  finish() {
    if (!this.config.enabled) return [];
    const changes = [];
    for (const [channel, state] of this.states) {
      this.flushCarry(state, channel, changes);
      if (state.tokens.length >= this.config.minTokens && (!state.checked || state.sinceCheck > 0)) {
        state.sinceCheck = 0;
        changes.push(this.evaluate(state, channel));
      }
    }
    return changes;
  }

  summary() {
    const cfg = this.config;
    let totalTokens = 0;
    let checks = 0;
    let wouldTriggerChecks = 0;
    let maxRepeatedRatio = 0;
    let minUniqueRatio = null;
    let maxLongestRepeatedTokens = 0;
    let maxOccurrences = 0;
    for (const state of this.states.values()) {
      totalTokens += state.totalTokens;
      checks += state.checks;
      wouldTriggerChecks += state.wouldTriggerChecks;
      maxRepeatedRatio = Math.max(maxRepeatedRatio, state.maxRepeatedRatio);
      minUniqueRatio = state.minUniqueRatio === null ? minUniqueRatio : minUniqueRatio === null ? state.minUniqueRatio : Math.min(minUniqueRatio, state.minUniqueRatio);
      maxLongestRepeatedTokens = Math.max(maxLongestRepeatedTokens, state.maxLongestRepeatedTokens);
      maxOccurrences = Math.max(maxOccurrences, state.maxOccurrences);
    }
    return {
      enabled: cfg.enabled,
      mode: cfg.mode,
      tokenizer: cfg.tokenizer,
      totalTokens,
      checks,
      wouldTriggerChecks,
      maxRepeatedRatio: round(maxRepeatedRatio),
      minUniqueRatio: minUniqueRatio === null ? null : round(minUniqueRatio),
      maxLongestRepeatedTokens,
      maxOccurrences,
    };
  }
}

const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
const WORD_CHAR = /[\p{L}\p{N}_]/u;
const MAX_TOKEN_CHARS = 64;

function isCjk(char) {
  return CJK_CHAR.test(char);
}

function round(value) {
  return Math.round(value * 10_000) / 10_000;
}

function boolean(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (typeof value !== 'boolean') throw new TypeError(`think-brake: tokenNgram.${key} must be a boolean`);
  return value;
}

function integer(raw, key, fallback, min, max) {
  const value = raw[key] ?? fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`think-brake: tokenNgram.${key} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function ratio(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new TypeError(`think-brake: tokenNgram.${key} must be in (0, 1]`);
  }
  return value;
}
