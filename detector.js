export const DEFAULT_STOP_MARKERS = Object.freeze([
  'stopped',
  'final',
  'stop',
  'halted',
  'halt',
  'finished',
  '最终答案',
  '最终回答',
  '停止',
  '结束',
  '完毕',
  '[END]',
  '[STOP]',
  '<END>',
  '</final>',
  '<|endoftext|>',
  'FINAL_ANSWER',
  '=== END ===',
]);

export const DEFAULT_DETECTOR_CONFIG = Object.freeze({
  enabled: true,
  minObserveChars: 96,
  checkEveryChars: 12,
  repeatWindowChars: 2000,
  repeatMinChars: 240,
  repeatNGramChars: 24,
  repeatMaxUniqueRatio: 0.38,
  repeatMinOccurrences: 4,
  repeatCoverageWindowChars: 16384,
  repeatCoverageCheckEveryChars: 256,
  repeatCoverageMinChars: 480,
  repeatCoverageMinRepeatedRatio: 0.65,
  repeatCoverageMinOccurrences: 3,
  longRepeatWindowChars: 32768,
  longRepeatMinMatchChars: 160,
  whitespaceWindowChars: 320,
  whitespaceMinChars: 64,
  whitespaceMaxNonWhitespaceRatio: 0.08,
  whitespaceMinNewlines: 24,
  whitespaceMinBlankChars: 96,
  stopMarkerWindowChars: 2000,
  stopMarkers: DEFAULT_STOP_MARKERS,
  stopMarkerMinRepeats: 3,
  stopMarkerContinueChars: 96,
  maxRecoveryAttempts: 2,
});

export function normalizeDetectorConfig(raw) {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('think-brake: config.detector must be an object');
  const cfg = {
    enabled: bool(raw, 'enabled', true),
    minObserveChars: positiveInt(raw, 'minObserveChars', 96),
    checkEveryChars: positiveInt(raw, 'checkEveryChars', 12),
    repeatWindowChars: positiveInt(raw, 'repeatWindowChars', 2000),
    repeatMinChars: positiveInt(raw, 'repeatMinChars', 240),
    repeatNGramChars: positiveInt(raw, 'repeatNGramChars', 24),
    repeatMaxUniqueRatio: positiveRatio(raw, 'repeatMaxUniqueRatio', 0.38),
    repeatMinOccurrences: positiveInt(raw, 'repeatMinOccurrences', 4),
    repeatCoverageWindowChars: positiveInt(raw, 'repeatCoverageWindowChars', 16384),
    repeatCoverageCheckEveryChars: positiveInt(raw, 'repeatCoverageCheckEveryChars', 256),
    repeatCoverageMinChars: positiveInt(raw, 'repeatCoverageMinChars', 480),
    repeatCoverageMinRepeatedRatio: positiveRatio(raw, 'repeatCoverageMinRepeatedRatio', 0.65),
    repeatCoverageMinOccurrences: atLeastTwo(raw, 'repeatCoverageMinOccurrences', 3),
    longRepeatWindowChars: positiveInt(raw, 'longRepeatWindowChars', 32768),
    longRepeatMinMatchChars: positiveInt(raw, 'longRepeatMinMatchChars', 160),
    whitespaceWindowChars: positiveInt(raw, 'whitespaceWindowChars', 320),
    whitespaceMinChars: positiveInt(raw, 'whitespaceMinChars', 64),
    whitespaceMaxNonWhitespaceRatio: ratio(raw, 'whitespaceMaxNonWhitespaceRatio', 0.08),
    whitespaceMinNewlines: positiveInt(raw, 'whitespaceMinNewlines', 24),
    whitespaceMinBlankChars: positiveInt(raw, 'whitespaceMinBlankChars', 96),
    stopMarkerWindowChars: positiveInt(raw, 'stopMarkerWindowChars', 2000),
    stopMarkers: markerList(raw, 'stopMarkers', DEFAULT_STOP_MARKERS),
    stopMarkerMinRepeats: positiveInt(raw, 'stopMarkerMinRepeats', 3),
    stopMarkerContinueChars: positiveInt(raw, 'stopMarkerContinueChars', 96),
    maxRecoveryAttempts: nonNegativeInt(raw, 'maxRecoveryAttempts', 2),
  };
  if (cfg.repeatMinChars < cfg.repeatNGramChars + 20) throw new TypeError('think-brake: detector.repeatMinChars must exceed repeatNGramChars by at least 20');
  if (cfg.repeatCoverageMinChars > cfg.repeatCoverageWindowChars) throw new TypeError('think-brake: detector.repeatCoverageMinChars must not exceed repeatCoverageWindowChars');
  if (cfg.longRepeatMinMatchChars > cfg.longRepeatWindowChars) throw new TypeError('think-brake: detector.longRepeatMinMatchChars must not exceed longRepeatWindowChars');
  if (cfg.whitespaceMinBlankChars > cfg.whitespaceWindowChars) throw new TypeError('think-brake: detector.whitespaceMinBlankChars must not exceed whitespaceWindowChars');
  return cfg;
}

export class DegenerationDetector {
  constructor(config) {
    this.config = config?.repeatWindowChars && config?.stopMarkers instanceof Set
      ? config
      : normalizeDetectorConfig(config);
    this.windowChars = Math.max(
      this.config.repeatWindowChars,
      this.config.repeatCoverageWindowChars,
      this.config.longRepeatWindowChars,
      this.config.whitespaceWindowChars,
      this.config.stopMarkerWindowChars,
    );
    this.longPeriodMin = Math.ceil(this.config.longRepeatMinMatchChars / 2);
    this.longPeriodMax = Math.floor(this.config.longRepeatWindowChars / 3);
    this.longProbeLength = Math.min(32, Math.max(1, this.longPeriodMin));
    this.longHashMultiplier = 16777619;
    this.longHashPower = modularPower(this.longHashMultiplier, this.longProbeLength);
    this.longRingSize = this.longPeriodMax + 1;
    this.longRing = this.longPeriodMax >= this.longPeriodMin ? new Int32Array(this.longRingSize) : null;
    this.longIndex = new Map();
    this.wordMarkers = [...this.config.stopMarkers].filter(marker => /^[\p{L}\p{N}_]+$/u.test(marker));
    this.sentinelMarkers = [...this.config.stopMarkers].filter(marker => !/^[\p{L}\p{N}_]+$/u.test(marker));
    this.wordPatterns = new Map(this.wordMarkers.map(marker => [
      marker,
      new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(marker)}(?![\\p{L}\\p{N}_])`, 'giu'),
    ]));
    const standalone = this.wordMarkers.map(escapeRegExp).join('|');
    this.standalonePattern = standalone
      ? new RegExp(`(?:^|\\n)[ \\t]*(?:${standalone})[ \\t]*[.!?。！？:：;；]*[ \\t]*(?=\\r|\\n|$)`, 'giu')
      : null;
    this.repeatedMarkerLines = [];
    if (this.config.stopMarkerMinRepeats > 1) {
      for (const marker of this.wordMarkers) {
        const word = escapeRegExp(marker);
        const separator = '(?:[ \\t]*[,.!，。！、…—-][ \\t]*|[ \\t]+)';
        this.repeatedMarkerLines.push({
          marker,
          pattern: new RegExp(`(?:^|\\n)[ \\t]*((?:${word}${separator}){${this.config.stopMarkerMinRepeats - 1},}${word})[ \\t]*[.!?。！？]*[ \\t]*(?=\\r|\\n|$)`, 'giu'),
        });
      }
    }
    this.sentinelPattern = this.sentinelMarkers.length > 0
      ? new RegExp(`(?:^|\\n)[ \\t]*(?:${this.sentinelMarkers.map(escapeRegExp).join('|')})[ \\t]*(?=\\r|\\n|$)`, 'giu')
      : null;
    this.reset();
  }

  reset() {
    this.totalChars = 0;
    this.tail = '';
    this.visibleTail = '';
    this.lastHeavyCheck = 0;
    this.lastCoverageCheck = 0;
    this.longHash = 0;
    this.longIndex.clear();
    this.longRing?.fill(0);
    this.hit = null;
  }

  push(text, options = {}) {
    if (!this.config.enabled || this.hit || typeof text !== 'string' || text.length === 0) return this.hit;
    const channel = options?.channel === 'reasoning' ? 'reasoning' : 'visible';
    const history = this.tail + text;
    this.totalChars += text.length;
    this.tail = history.slice(-this.windowChars);
    if (channel !== 'reasoning') this.visibleTail = (this.visibleTail + text).slice(-this.windowChars);
    this.hit = this.evaluate(channel);
    if (!this.hit) this.hit = this.scanLongPeriodicRepetition(history, history.length - text.length);
    if (!this.hit && this.totalChars - this.lastCoverageCheck >= this.config.repeatCoverageCheckEveryChars) {
      this.lastCoverageCheck = this.totalChars;
      this.hit = this.checkRepeatedCoverage();
    }
    return this.hit;
  }

  evaluate(channel = 'visible') {
    const whitespaceHit = this.checkWhitespace();
    if (whitespaceHit) return whitespaceHit;
    // Reasoning routinely quotes stop words while planning code changes; marker
    // rules only apply to the user-visible answer stream.
    if (channel !== 'reasoning') {
      const markerHit = this.checkStopMarkers();
      if (markerHit) return markerHit;
    }
    if (this.totalChars - this.lastHeavyCheck >= this.config.checkEveryChars || this.tail.length >= this.config.repeatMinChars && this.lastHeavyCheck === 0) {
      this.lastHeavyCheck = this.totalChars;
      const repeatHit = this.checkRepetition();
      if (repeatHit) return repeatHit;
    }
    return null;
  }

  checkWhitespace() {
    const cfg = this.config;
    const window = this.tail.slice(-cfg.whitespaceWindowChars);
    if (window.length < cfg.whitespaceMinChars) return null;
    let lineBreaks = 0;
    let whitespaceChars = 0;
    let nonWhitespace = 0;
    for (let i = 0; i < window.length; i += 1) {
      const ch = window[i];
      if (ch === '\n' || ch === '\r') lineBreaks += 1;
      if (/\s/u.test(ch)) whitespaceChars += 1;
      else nonWhitespace += 1;
    }
    const ratio = nonWhitespace / window.length;
    if (ratio <= cfg.whitespaceMaxNonWhitespaceRatio
      && (lineBreaks >= cfg.whitespaceMinNewlines || whitespaceChars >= cfg.whitespaceMinBlankChars)) {
      return {
        reason: 'degeneration-whitespace',
        detail: `输出空白退化：最近 ${window.length} 字符中有 ${whitespaceChars} 个空白字符（${lineBreaks} 个换行）、仅 ${nonWhitespace} 个非空白字符`,
        metrics: { windowChars: window.length, newlines: lineBreaks, lineBreaks, whitespaceChars, nonWhitespace },
      };
    }
    return null;
  }

  checkStopMarkers() {
    const cfg = this.config;
    const window = this.visibleTail.slice(-cfg.stopMarkerWindowChars);
    if (!window) return null;
    if (this.sentinelPattern) {
      this.sentinelPattern.lastIndex = 0;
      for (const match of window.matchAll(this.sentinelPattern)) {
        const after = window.length - (match.index + match[0].length);
        if (after >= cfg.stopMarkerContinueChars) {
          return {
            reason: 'degeneration-stop-marker',
            detail: `输出出现终止标记「${match[0]}」后仍继续生成 ${after} 字符`,
            metrics: { marker: match[0], charsAfter: after, kind: 'sentinel' },
          };
        }
      }
    }
    if (this.standalonePattern) {
      this.standalonePattern.lastIndex = 0;
      for (const match of window.matchAll(this.standalonePattern)) {
        const after = window.length - (match.index + match[0].length);
        if (after >= cfg.stopMarkerContinueChars) {
          const marker = match[0].replace(/\s+/g, ' ').trim();
          return {
            reason: 'degeneration-stop-marker',
            detail: `输出把「${marker.slice(0, 40)}」作为独立行写出后仍继续生成 ${after} 字符`,
            metrics: { marker, charsAfter: after, kind: 'standalone' },
          };
        }
      }
    }
    for (const { marker, pattern } of this.repeatedMarkerLines) {
      pattern.lastIndex = 0;
      for (const match of window.matchAll(pattern)) {
        const after = window.length - (match.index + match[0].length);
        const body = match[1];
        if (after < cfg.stopMarkerContinueChars) continue;
        const wordPattern = this.wordPatterns.get(marker);
        wordPattern.lastIndex = 0;
        const repeats = [...body.matchAll(wordPattern)].length;
        return {
          reason: 'degeneration-stop-marker',
          detail: `输出在 ${body.length} 字符内把同一个终止词「${marker}」连续写出 ${repeats} 次，却没有停下`,
          metrics: { marker, repeats, span: body.length, charsAfter: after, kind: 'cluster' },
        };
      }
    }
    return null;
  }

  checkRepetition() {
    const cfg = this.config;
    const window = this.tail.slice(-cfg.repeatWindowChars);
    if (window.length < cfg.repeatMinChars) return null;
    const normalized = window.toLowerCase().replace(/\s+/gu, ' ').trim();
    if (normalized.length < cfg.repeatMinChars) return null;
    const n = cfg.repeatNGramChars;
    const total = normalized.length - n + 1;
    const counts = new Map();
    for (let i = 0; i < total; i += 1) {
      const gram = normalized.slice(i, i + n);
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
    let maxOccurrences = 0;
    for (const count of counts.values()) if (count > maxOccurrences) maxOccurrences = count;
    const uniqueRatio = counts.size / total;
    if (uniqueRatio <= cfg.repeatMaxUniqueRatio && maxOccurrences >= cfg.repeatMinOccurrences) {
      return {
        reason: 'degeneration-repetition',
        detail: `输出高度重复：最近 ${normalized.length} 字符的 ${n} 字片段唯一率仅 ${(uniqueRatio * 100).toFixed(1)}%，同一片段最多重复 ${maxOccurrences} 次`,
        metrics: { windowChars: normalized.length, uniqueRatio, maxOccurrences, n },
      };
    }
    return null;
  }

  checkRepeatedCoverage() {
    const cfg = this.config;
    const normalized = this.tail.slice(-cfg.repeatCoverageWindowChars).toLowerCase().replace(/\s+/gu, ' ').trim();
    if (normalized.length < cfg.repeatCoverageMinChars) return null;
    if (isPeriodicPrefix(normalized)) return null;
    const n = cfg.repeatNGramChars;
    const total = normalized.length - n + 1;
    if (total <= 0) return null;
    const counts = new Map();
    for (let i = 0; i < total; i += 1) {
      const gram = normalized.slice(i, i + n);
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
    let repeatedPositions = 0;
    let maxOccurrences = 0;
    let currentRun = 0;
    let maxRun = 0;
    for (let i = 0; i < total; i += 1) {
      const count = counts.get(normalized.slice(i, i + n)) ?? 1;
      if (count > maxOccurrences) maxOccurrences = count;
      if (count >= cfg.repeatCoverageMinOccurrences) {
        repeatedPositions += 1;
        currentRun += 1;
        if (currentRun > maxRun) maxRun = currentRun;
      } else {
        currentRun = 0;
      }
    }
    if (maxOccurrences < cfg.repeatCoverageMinOccurrences) return null;
    const longestRepeatedChars = maxRun > 0 ? maxRun + n - 1 : 0;
    if (longestRepeatedChars < cfg.repeatCoverageMinChars) return null;
    const repeatedRatio = repeatedPositions / total;
    if (repeatedRatio < cfg.repeatCoverageMinRepeatedRatio) return null;
    return {
      reason: 'degeneration-repetition',
      detail: `输出大段内容反复出现：最近 ${normalized.length} 字符中 ${(repeatedRatio * 100).toFixed(1)}% 的 ${n} 字片段至少出现 ${cfg.repeatCoverageMinOccurrences} 次，最长重复段 ${longestRepeatedChars} 字符`,
      metrics: {
        windowChars: normalized.length,
        uniqueRatio: counts.size / total,
        maxOccurrences,
        repeatedRatio,
        longestRepeatedChars,
        minOccurrences: cfg.repeatCoverageMinOccurrences,
        n,
        kind: 'gap-tolerant-coverage',
      },
    };
  }

  scanLongPeriodicRepetition(history, oldTailLength) {
    if (!this.longRing) return null;
    const cfg = this.config;
    const probeLength = this.longProbeLength;
    const minPeriod = this.longPeriodMin;
    const maxPeriod = this.longPeriodMax;
    const chunkLength = history.length - oldTailLength;
    const chunkStart = this.totalChars - chunkLength;
    for (let offset = 0; offset < chunkLength; offset += 1) {
      const pos = chunkStart + offset + 1;
      const historyEnd = oldTailLength + offset + 1;
      let hash = (Math.imul(this.longHash, this.longHashMultiplier) + history.charCodeAt(historyEnd - 1) + 1) >>> 0;
      if (historyEnd > probeLength) {
        const outgoing = history.charCodeAt(historyEnd - probeLength - 1);
        hash = (hash - Math.imul(outgoing + 1, this.longHashPower)) >>> 0;
      }
      this.longHash = hash;
      const expiredPos = pos - this.longRingSize;
      if (expiredPos >= 1) this.removeLongPosition(this.longRing[expiredPos % this.longRingSize] >>> 0, expiredPos);
      if (historyEnd >= probeLength) {
        const bucket = this.longIndex.get(hash);
        if (bucket) {
          for (const previous of bucket) {
            const period = pos - previous;
            if (period < minPeriod) break;
            if (period <= maxPeriod && this.isExactTriple(history, historyEnd, period)) {
              return {
                reason: 'degeneration-repetition',
                detail: `输出循环重复一个 ${period} 字符的块：末尾连续三个块逐字符完全相同`,
                metrics: { windowChars: period * 2, periodChars: period, matchedChars: period * 2, kind: 'periodic' },
              };
            }
          }
          bucket.push(pos);
        } else {
          this.longIndex.set(hash, [pos]);
        }
      }
      this.longRing[pos % this.longRingSize] = hash;
    }
    return null;
  }

  removeLongPosition(hash, pos) {
    const bucket = this.longIndex.get(hash);
    if (!bucket) return;
    const index = bucket.indexOf(pos);
    if (index >= 0) bucket.splice(index, 1);
    if (bucket.length === 0) this.longIndex.delete(hash);
  }

  isExactTriple(history, end, period) {
    if (end < period * 3) return false;
    for (let i = 1; i <= period; i += 1) {
      const third = history.charCodeAt(end - i);
      if (third !== history.charCodeAt(end - i - period) || third !== history.charCodeAt(end - i - period * 2)) return false;
    }
    return true;
  }
}

function isPeriodicPrefix(text) {
  const prefix = new Int32Array(text.length);
  for (let i = 1; i < text.length; i += 1) {
    let length = prefix[i - 1];
    while (length > 0 && text.charCodeAt(i) !== text.charCodeAt(length)) length = prefix[length - 1];
    if (text.charCodeAt(i) === text.charCodeAt(length)) length += 1;
    prefix[i] = length;
  }
  const period = text.length - prefix[text.length - 1];
  return period > 0 && period * 2 <= text.length;
}

function bool(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (typeof value !== 'boolean') throw new TypeError(`think-brake: detector.${key} must be a boolean`);
  return value;
}

function positiveInt(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`think-brake: detector.${key} must be a positive integer`);
  return value;
}

function nonNegativeInt(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`think-brake: detector.${key} must be a non-negative integer`);
  return value;
}

function atLeastTwo(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (!Number.isSafeInteger(value) || value < 2) throw new TypeError(`think-brake: detector.${key} must be an integer of at least 2`);
  return value;
}

function positiveRatio(raw, key, fallback) {
  const value = ratio(raw, key, fallback);
  if (value <= 0) throw new TypeError(`think-brake: detector.${key} must be in (0, 1]`);
  return value;
}

function ratio(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new TypeError(`think-brake: detector.${key} must be in [0, 1]`);
  return value;
}

function markerList(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (!Array.isArray(value) || value.length === 0 || value.some(marker => typeof marker !== 'string' || marker.trim() === '')) {
    throw new TypeError(`think-brake: detector.${key} must be a non-empty array of strings`);
  }
  return new Set(value.map(marker => marker.trim().toLowerCase()));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function modularPower(base, exponent) {
  let result = 1;
  let factor = base >>> 0;
  let power = exponent;
  while (power > 0) {
    if (power & 1) result = Math.imul(result, factor) >>> 0;
    factor = Math.imul(factor, factor) >>> 0;
    power >>>= 1;
  }
  return result;
}
