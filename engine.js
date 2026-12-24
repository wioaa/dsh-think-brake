import { normalizeConfig, WRITE_LIKE_TOOL_NAME } from './config.js';
import { DegenerationDetector } from './detector.js';
import { TokenNgramMonitor } from './token-ngram.js';

export const AUTO = 'auto';
export const REMIND = 'remind';
export const OFF = 'off';
export const MODES = Object.freeze([AUTO, REMIND, OFF]);

export const LEVEL_OK = 0;
export const LEVEL_SOFT = 1;
export const LEVEL_HARD = 2;

const THINK_BRAKE_INFO = Object.freeze({ name: 'ThinkBrake' });

const FINAL_FOLLOWUP = [
  '[Think Brake] The previous model call was interrupted because this turn exceeded its reasoning budget.',
  'This closing turn is final-answer only: all tools are unavailable and no more exploration is allowed.',
  'Using only the evidence already gathered, answer the user\'s original request now in a concise final response.',
  'State clearly what is verified and what remains incomplete or unverified.',
].join(' ');

const FINAL_STEER = [
  '[Think Brake — final answer only]',
  'Exploration is over and tools are disabled for this closing turn.',
  'Do not call tools or continue investigating. Give the user a concise, useful final answer based on what is already known, and explicitly name anything that could not be verified.',
].join(' ');

const SOFT_STEER = [
  '[Think Brake — soft budget reached]',
  'This turn is investing too much effort in exploration. Stop opening new investigation threads and stop repeating calls.',
  'Reuse the evidence already gathered, make only the single most decisive remaining check if it is truly necessary, then act or answer.',
].join(' ');

const DEGENERATION_STEER = [
  '[Think Brake — degenerate output detected]',
  'Your generation is repeating, producing mostly empty lines, or writing stop markers while continuing.',
  'Stop that pattern now. Do not repeat the preceding text or markers. Continue only with new, substantive content, or finish with one concise answer.',
].join(' ');

const HARD_STEER = [
  '[Think Brake — hard budget reached]',
  'The exploration budget for this turn is exhausted. Do not perform further read-only investigation or repeat a tool call with identical arguments; those calls will be rejected.',
  'From now on, only do work that directly completes the task (writing/editing files or necessary build and verification commands), then give a concise final answer.',
  'If anything remains blocked, say what is verified and what is not.',
].join(' ');

export class BrakeEngine {
  constructor(config, options = {}) {
    this.config = normalizeConfig(config);
    this.observer = typeof options.onEvent === 'function' ? options.onEvent : null;
    this.states = new Map();
    this.history = [];
    this.totals = emptyTotals();
  }

  emit(event, fields = {}, level = 'info') {
    if (!this.observer) return;
    try { this.observer(event, fields, level); } catch (_) { /* diagnostics must never break a turn */ }
  }

  loadMetrics(data) {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data.turns)) {
      this.history = data.turns
        .filter(turn => turn && typeof turn === 'object' && Number.isFinite(turn.turn))
        .slice(-this.config.maxHistory)
        .map(turn => ({ ...turn }));
    }
    const totals = data.totals && typeof data.totals === 'object' ? data.totals : {};
    const merged = emptyTotals();
    for (const key of Object.keys(merged)) {
      if (Number.isFinite(totals[key])) merged[key] = totals[key];
    }
    this.totals = merged;
  }

  exportMetrics(now = Date.now()) {
    return {
      version: 1,
      updatedAt: now,
      totals: { ...this.totals },
      turns: this.history.slice(-this.config.maxHistory),
    };
  }

  ensureAgent(agent, now = Date.now()) {
    let state = this.states.get(agent);
    if (!state) {
      state = {
        sessionId: agent.session?.id,
        modeOverride: null,
        turn: null,
        awaitingForcedFinal: false,
        awaitingSince: 0,
        forcedReason: null,
        forcedDetail: null,
        recoveryAttempts: 0,
        lastTurn: 0,
        effects: [],
      };
      this.states.set(agent, state);
      state.turn = null;
      void now;
    }
    return state;
  }

  disposeAgent(agent, now = Date.now()) {
    const state = this.states.get(agent);
    if (!state) return;
    if (state.turn) this.closeTurn(agent, state, { kind: 'disposed' }, now, true);
    this.states.delete(agent);
  }

  modeOf(agent) {
    const state = this.ensureAgent(agent);
    return state.modeOverride ?? this.config.mode;
  }

  getTurn(agent) {
    return this.ensureAgent(agent).turn;
  }

  getSnapshot(agent) {
    const state = this.ensureAgent(agent);
    const turn = state.turn;
    return {
      mode: state.modeOverride ?? this.config.mode,
      turn: turn ? this.publicTurn(turn) : null,
    };
  }

  publicTurn(turn) {
    const limits = this.effectiveLimits(turn);
    return {
      turn: turn.turn,
      tier: turn.tier,
      steps: turn.steps,
      toolCalls: turn.toolCalls,
      shellCalls: turn.shellCalls,
      reasoningChars: turn.reasoningChars,
      outputChars: turn.outputChars,
      currentStepReasoning: turn.currentStepReasoning,
      maxStepReasoning: turn.maxStepReasoning,
      degenerationTriggered: turn.degenerationTriggered,
      degenerationReason: turn.degenerationReason,
      recoveryAttempt: turn.recoveryAttempt,
      softHits: turn.softHits,
      hardHits: turn.hardHits,
      blocks: turn.blocks,
      forcedFinal: turn.startedAsFinal && turn.forcedFinal,
      finalOutcome: turn.startedAsFinal ? turn.finalOutcome : null,
      elapsedMs: Math.max(0, (turn.endedAt ?? Date.now()) - turn.startedAt),
      limits,
    };
  }

  drainingEffects(agent) {
    const state = this.ensureAgent(agent);
    const effects = state.effects;
    state.effects = [];
    if (!state.turn || this.modeOfState(state) === OFF) return [];
    return effects.filter(effect => effect.type === 'injectSteering' && effect.turn === state.turn.turn);
  }

  queueEffect(agent, effect) {
    this.ensureAgent(agent).effects.push(effect);
  }

  steeringText(agent) {
    const state = this.states.get(agent);
    if (!state || !state.turn) return '';
    if ((state.modeOverride ?? this.config.mode) === OFF) return '';
    if (state.turn.forcedFinal && !state.turn.startedAsFinal) return '';
    if (state.turn.degenerationTriggered) return DEGENERATION_STEER;
    return state.turn.activeSteerText ?? '';
  }

  maxTokensForRequest(agent) {
    const state = this.states.get(agent);
    const turn = state?.turn;
    if (!turn || !turn.forcedFinal) return undefined;
    return this.config.finalMaxTokens;
  }

  shouldRejectPreStep(agent, turnNumber, now = Date.now()) {
    void now;
    const state = this.states.get(agent);
    const turn = state?.turn;
    if (!turn || turn.turn !== turnNumber || !turn.forcedFinal) return false;
    return turn.steps >= this.config.finalMaxSteps;
  }

  setMode(agent, mode, now = Date.now()) {
    if (!MODES.includes(mode)) return { ok: false, text: `未知模式「${mode}」。可用：auto、remind、off。` };
    const state = this.ensureAgent(agent, now);
    state.modeOverride = mode;
    const labels = {
      auto: this.config.budgetEnabled ? '自动（退化截断 + 预算拦截）' : '自动（退化检测与截断）',
      remind: '仅提醒',
      off: '关闭',
    };
    if (state.turn) {
      if (mode === OFF) {
        state.turn.level = LEVEL_OK;
        state.turn.lastSteerLevel = LEVEL_OK;
        state.turn.activeSteerText = '';
      } else {
        state.turn.lastSteerLevel = LEVEL_OK;
        state.turn.steersIssued = 0;
        this.evaluateBudget(agent, state, state.turn, now, mode === AUTO);
      }
    }
    const result = { ok: true, text: `思考刹车已切换为：${labels[mode]}。`, mode };
    /*
     * Degeneration stays latched after a remind-mode hit. Switching to auto must
     * honour that evidence instead of leaving a cancelled-only path unreachable.
     */
    if (mode === AUTO && state.turn?.degenerationTriggered && !state.turn.cancelRequested
      && !state.turn.requestCutoffRequested) {
      result.forceFinal = {
        reason: state.turn.degenerationReason,
        detail: state.turn.degenerationDetail,
      };
    }
    this.emit('mode/changed', {
      sessionId: state.sessionId,
      turn: state.turn?.turn ?? null,
      mode,
      latchedDegeneration: Boolean(state.turn?.degenerationTriggered),
      schedulesForceFinal: Boolean(result.forceFinal),
    });
    return result;
  }

  parseCommand(agent, rawInput, now = Date.now()) {
    const state = this.ensureAgent(agent, now);
    const input = String(rawInput ?? '').trim().toLowerCase();
    const [verb = 'status'] = input.split(/\s+/u);
    if (verb === 'status') return { ok: true, text: this.formatStatus(agent, now) };
    if (verb === 'on' || verb === 'auto' || verb === 'resume') return this.setMode(agent, AUTO, now);
    if (verb === 'remind' || verb === 'remind-only') return this.setMode(agent, REMIND, now);
    if (verb === 'off' || verb === 'disable') return this.setMode(agent, OFF, now);
    if (verb === 'history') return { ok: true, text: this.formatHistory() };
    if (verb === 'now' || verb === 'stop' || verb === 'finish') {
      const turn = state.turn;
      if (!turn) return { ok: false, text: '当前没有正在进行的回合，无需立即收口。' };
      if (turn.forcedFinal || state.awaitingForcedFinal) return { ok: false, text: '当前回合已经处于强制终答阶段。' };
      return {
        ok: true,
        text: '已请求立即中断当前思考，并仅用已有证据生成一次有界终答。',
        forceFinal: { reason: 'user-now', detail: '用户通过 /think now 要求立即收口' },
      };
    }
    return { ok: false, text: '用法：/think [auto|remind|off|status|now|history]' };
  }

  formatStatus(agent, now = Date.now()) {
    const state = this.ensureAgent(agent, now);
    const mode = state.modeOverride ?? this.config.mode;
    const modeLabels = { auto: '自动', remind: '仅提醒', off: '关闭' };
    const ngram = this.config.tokenNgram;
    const ngramLabel = ngram.enabled ? `词法近似·${ngram.mode === 'enforce' ? '强制执行' : '影子校准'}` : '关闭（默认）';
    const turn = state.turn;
    if (!turn) {
      return `思考刹车：${modeLabels[mode]}（${mode}）｜当前空闲｜累计 ${this.totals.turns} 回合，拦截 ${this.totals.blocks} 次，强制终答 ${this.totals.forcedFinals} 次；Token N-gram：${ngramLabel}。`;
    }
    const limits = this.effectiveLimits(turn);
    const elapsed = Math.max(0, now - turn.startedAt);
    const base = `思考刹车：${modeLabels[mode]}（${mode}）｜回合 ${turn.turn}，档位 ${turn.tier}${turn.forcedFinal ? '，最终回答' : ''}｜`;
    if (turn.forcedFinal) {
      return `${base}步骤 ${turn.steps}/${this.config.finalMaxSteps}，终答状态 ${turn.finalOutcome ?? '进行中'}，已耗时 ${(elapsed / 1000).toFixed(1)} 秒；Token N-gram：${ngramLabel}。`;
    }
    if (!this.config.budgetEnabled) {
      const detector = this.config.detector;
      return `${base}步骤 ${turn.steps}，工具调用 ${turn.toolCalls}，已生成 ${turn.outputChars} 字符${detector.enabled ? `；退化检测开启（重复唯一率 ≤ ${detector.repeatMaxUniqueRatio}、空白比例 ≥ ${1 - detector.whitespaceMaxNonWhitespaceRatio}、终止标记）` : '；退化检测关闭'}；Token N-gram：${ngramLabel}；累计退化命中 ${this.totals.degenerationHits} 次。`;
    }
    return `${base}步骤 ${turn.steps}/${limits.hardSteps}（软限 ${limits.softSteps}），工具调用 ${turn.toolCalls}/${limits.hardToolCalls}（软限 ${limits.softToolCalls}），推理 ${turn.reasoningChars} 字（单步硬预算 ${limits.hardReasoningChars}），拦截 ${turn.blocks} 次，已耗时 ${(elapsed / 1000).toFixed(1)} 秒；Token N-gram：${ngramLabel}。`;
  }

  formatHistory() {
    if (this.history.length === 0) return '思考刹车历史：还没有已结束的回合记录。';
    const rows = this.history.slice(-5).map((row) => {
      const status = row.forcedFinal ? `终答:${row.finalOutcome ?? 'unknown'}` : row.outcome ?? row.reason ?? 'unknown';
      return `#${row.turn} ${row.tier} 步${row.steps}/调${row.toolCalls}/拦${row.blocks} ${status}`;
    });
    return `最近回合：${rows.join('；')}。累计 ${this.totals.turns} 回合，拦截 ${this.totals.blocks} 次，估算节省 ${this.totals.estimatedSavedSteps} 步。`;
  }

  effectiveLimits(turn) {
    const cfg = this.config;
    const factor = turn.tier === 'complex'
      ? cfg.complexMultiplier
      : turn.tier === 'short'
        ? cfg.shortMultiplier
        : 1;
    const softSteps = turn.tier === 'short' ? cfg.shortSoftSteps : Math.max(1, Math.round(cfg.softSteps * factor));
    const hardSteps = turn.tier === 'short' ? cfg.shortHardSteps : Math.max(softSteps + 1, Math.round(cfg.hardSteps * factor));
    const toolFactor = factor * (turn.shellCalls > 0 ? cfg.shellGrace : 1);
    const softToolCalls = Math.max(1, Math.round(cfg.softToolCalls * toolFactor));
    const hardToolCalls = Math.max(softToolCalls + 1, Math.round(cfg.hardToolCalls * toolFactor));
    const hardReasoningChars = Math.max(1, Math.round(cfg.reasoningCharBudget * factor));
    const softReasoningChars = Math.max(1, Math.round(hardReasoningChars * cfg.reasoningSoftRatio));
    return {
      softSteps,
      hardSteps,
      softToolCalls,
      hardToolCalls,
      softReasoningChars,
      hardReasoningChars,
      softTurnMs: cfg.softTurnMs > 0 ? Math.round(cfg.softTurnMs * factor) : Number.POSITIVE_INFINITY,
      hardTurnMs: cfg.hardTurnMs > 0 ? Math.round(cfg.hardTurnMs * factor) : Number.POSITIVE_INFINITY,
    };
  }

  classifyPrompt(text) {
    const trimmed = String(text ?? '').trim();
    const hasComplexTrait = this.config.complexTraitPattern.test(trimmed);
    const tier = hasComplexTrait
      ? 'complex'
      : trimmed.length <= this.config.shortPromptChars
        ? 'short'
        : 'normal';
    return { tier, hasComplexTrait, chars: trimmed.length };
  }

  initialModeFromPrompt(text) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return null;
    if (this.config.stopPhrases.some(pattern => pattern.test(trimmed))) return OFF;
    if (this.config.resumePhrases.some(pattern => pattern.test(trimmed))) return AUTO;
    return null;
  }

  beginTurn(agent, turnNumber, now, options = {}) {
    const state = this.ensureAgent(agent, now);
    const forced = options.forced === true;
    if (!forced) state.recoveryAttempts = 0;
    const turn = {
      sessionId: state.sessionId,
      turn: turnNumber,
      startedAt: now,
      endedAt: null,
      promptChars: 0,
      promptPreview: '',
      promptClassified: false,
      hasComplexTrait: false,
      tier: 'normal',
      steps: 0,
      toolCalls: 0,
      shellCalls: 0,
      writeUsed: false,
      reasoningChars: 0,
      outputChars: 0,
      detector: new DegenerationDetector(this.config.detector),
      tokenNgram: this.config.tokenNgram.enabled ? new TokenNgramMonitor(this.config.tokenNgram) : null,
      degenerationTriggered: false,
      degenerationReason: null,
      degenerationDetail: null,
      recoveryAttempt: forced ? state.recoveryAttempts : 0,
      cutoffDetail: null,
      currentStepReasoning: 0,
      maxStepReasoning: 0,
      softHits: 0,
      hardHits: 0,
      level: LEVEL_OK,
      lastSteerLevel: LEVEL_OK,
      steersIssued: 0,
      activeSteerText: '',
      blocks: 0,
      blockedByTool: {},
      readOnlyBlocks: 0,
      repeatBlocks: 0,
      finalBlocks: 0,
      blockedAttempts: [],
      repeatCounts: new Map(),
      seenTokens: new Set(),
      attempt: null,
      requestCutoffRequested: false,
      turnHardFired: false,
      finalTimedOut: false,
      cancelRequested: false,
      forcedFinal: forced,
      startedAsFinal: forced,
      forcedReason: forced ? state.forcedReason : null,
      finalOutcome: null,
      finalOutcomeDetail: null,
      startedMidTurn: options.startedMidTurn === true,
    };
    if (forced) {
      turn.tier = 'complex';
      turn.level = LEVEL_HARD;
      turn.activeSteerText = typeof state.forcedReason === 'string' && state.forcedReason.startsWith('degeneration-')
        ? DEGENERATION_STEER
        : FINAL_STEER;
      turn.promptClassified = true;
    }
    this.emit('turn/started', {
      sessionId: state.sessionId,
      turn: turn.turn,
      tier: turn.tier,
      forcedFinal: forced,
      recoveryAttempt: turn.recoveryAttempt,
      startedMidTurn: turn.startedMidTurn,
    });
    state.turn = turn;
    state.lastTurn = Math.max(state.lastTurn, turnNumber);
    if (forced) {
      state.awaitingForcedFinal = false;
      state.forcedReason = null;
      state.forcedDetail = null;
    }
    return turn;
  }

  ensureTurn(agent, turnNumber, stepNumber, now, fromStepStart = false) {
    const state = this.ensureAgent(agent, now);
    if (!state.turn || (turnNumber !== undefined && state.turn.turn !== turnNumber)) {
      if (state.turn) this.closeTurn(agent, state, { kind: 'superseded' }, now, true);
      const consumeForced = state.awaitingForcedFinal && now - state.awaitingSince <= this.config.finalFollowupWaitMs;
      if (!consumeForced && state.awaitingForcedFinal) {
        state.awaitingForcedFinal = false;
        state.forcedReason = null;
        state.forcedDetail = null;
      }
      const turn = this.beginTurn(agent, turnNumber ?? state.lastTurn + 1, now, {
        forced: consumeForced,
        startedMidTurn: !fromStepStart && stepNumber !== undefined,
      });
      if (!fromStepStart && stepNumber !== undefined) turn.steps = 1;
    }
    return state.turn;
  }

  onSessionEvent(agent, event, now = Date.now()) {
    const state = this.ensureAgent(agent, now);
    const type = event?.type;
    const data = event?.data ?? {};
    if (type === 'turn/start') {
      if (state.turn) this.closeTurn(agent, state, { kind: 'superseded' }, now, true);
      const consumeForced = state.awaitingForcedFinal && now - state.awaitingSince <= this.config.finalFollowupWaitMs;
      if (!consumeForced && state.awaitingForcedFinal) {
        state.awaitingForcedFinal = false;
        state.forcedReason = null;
        state.forcedDetail = null;
      }
      this.beginTurn(agent, data.turn, now, { forced: consumeForced });
      return;
    }
    if (type === 'step/start') {
      const turn = this.ensureTurn(agent, data.turn, data.step, now, true);
      turn.steps += 1;
      turn.currentStepReasoning = 0;
      turn.attempt = null;
      this.emit('step/started', { sessionId: state.sessionId, turn: turn.turn, step: data.step, steps: turn.steps, reasoningChars: turn.reasoningChars, recoveryAttempt: turn.recoveryAttempt }, 'debug');
      if (!turn.forcedFinal && this.modeOfState(state) !== OFF) {
        this.evaluateBudget(agent, state, turn, now, this.modeOfState(state) === AUTO);
      }
      return;
    }
    if (type === 'user/message') {
      const message = data;
      if (message?.source?.kind !== 'user') return null;
      const text = textOfMessage(message);
      if (state.turn?.promptClassified) {
        const naturalMode = this.initialModeFromPrompt(text);
        return naturalMode === null ? null : this.activateNaturalMode(agent, state, naturalMode, now);
      }
      // A GUI turn may deliver several human-authored messages; the first one owns the turn's task tier.
      const turn = state.turn ?? this.ensureTurn(agent, undefined, undefined, now, true);
      return this.applyPrompt(agent, state, turn, text, now);
    }
    if (type === 'turn/end') {
      if (!state.turn || state.turn.turn !== data.turn) return;
      this.closeTurn(agent, state, data.reason, now, false);
    }
  }

  applyPrompt(agent, state, turn, text, now) {
    const prompt = String(text ?? '').trim();
    turn.promptChars = prompt.length;
    turn.promptPreview = prompt.slice(0, 120);
    turn.promptClassified = true;
    const classification = this.classifyPrompt(prompt);
    turn.hasComplexTrait = classification.hasComplexTrait;
    turn.tier = classification.tier;
    const naturalMode = turn.forcedFinal ? null : this.initialModeFromPrompt(prompt);
    const activation = this.activateNaturalMode(agent, state, naturalMode, now);
    this.emit('prompt/classified', {
      sessionId: state.sessionId,
      turn: turn.turn,
      promptChars: turn.promptChars,
      tier: turn.tier,
      complexTrait: turn.hasComplexTrait,
      naturalMode,
      mode: this.modeOfState(state),
    }, 'debug');
    if (naturalMode === null && this.modeOfState(state) !== OFF) {
      this.evaluateBudget(agent, state, turn, now, this.modeOfState(state) === AUTO);
    }
    return activation;
  }

  activateNaturalMode(agent, state, naturalMode, now) {
    if (naturalMode === null) return null;
    const activated = this.setMode(agent, naturalMode, now);
    return activated.forceFinal ? activated : null;
  }

  modeOfState(state) {
    return state.modeOverride ?? this.config.mode;
  }

  onAssistantFrame(agent, frame, now = Date.now()) {
    const state = this.ensureAgent(agent, now);
    if (!frame || typeof frame !== 'object') return null;
    if (frame.type === 'start') {
      const turn = this.ensureTurn(agent, frame.turn, frame.step, now, false);
      turn.attempt = {
        attemptId: frame.attemptId,
        turn: frame.turn,
        step: frame.step,
        startedAt: now,
        timedOut: false,
      };
      return null;
    }
    if (frame.type === 'end') {
      const turn = state.turn;
      if (turn?.attempt && turn.attempt.attemptId === frame.attemptId) turn.attempt = null;
      return null;
    }
    if (frame.type !== 'chunk') return null;
    const chunk = frame.chunk;
    if (!chunk || typeof chunk.text !== 'string' || chunk.text.length === 0) return null;
    const reasoning = chunk.type === 'reasoning-delta';
    const visible = chunk.type === 'text-delta';
    if (!reasoning && !visible) return null;
    const current = state.turn;
    const turnNumber = frame.turn ?? current?.attempt?.turn ?? current?.turn;
    const step = frame.step ?? current?.attempt?.step;
    const turn = this.ensureTurn(agent, turnNumber, step, now, false);
    if (frame.turn !== undefined && turn.turn !== frame.turn) return null;
    const length = chunk.text.length;
    turn.outputChars += length;
    if (reasoning) {
      turn.reasoningChars += length;
      turn.currentStepReasoning += length;
      turn.maxStepReasoning = Math.max(turn.maxStepReasoning, turn.currentStepReasoning);
    }
    const mode = this.modeOfState(state);
    if (mode === OFF) return null;
    const limits = this.effectiveLimits(turn);
    if (this.config.budgetEnabled && !turn.forcedFinal) {
      this.evaluateBudget(agent, state, turn, now, mode === AUTO);
      if (mode === AUTO && !turn.requestCutoffRequested && turn.currentStepReasoning >= limits.hardReasoningChars) {
        turn.requestCutoffRequested = true;
        turn.level = LEVEL_HARD;
        if (turn.hardHits === 0) turn.hardHits += 1;
        this.emit('reasoning/hard-threshold', { sessionId: state.sessionId, turn: turn.turn, currentStepReasoning: turn.currentStepReasoning, hardReasoningChars: limits.hardReasoningChars, hardHits: turn.hardHits }, 'warn');
        return {
          forceFinal: {
            reason: 'reasoning-budget',
            detail: `单步推理达到 ${turn.currentStepReasoning} 字，超过预算 ${limits.hardReasoningChars} 字`,
          },
        };
      }
    }
    if (turn.requestCutoffRequested || turn.degenerationTriggered) return null;
    const channel = reasoning ? 'reasoning' : 'visible';
    const hardHit = turn.detector.push(chunk.text, { channel });
    const tokenHit = this.observeTokenNgram(state, turn, chunk.text, channel, mode, Boolean(hardHit));
    const hit = hardHit ?? tokenHit;
    if (!hit) return null;
    return this.triggerDegeneration(state, turn, hit, channel, mode, hardHit ? 'hard-rule' : 'token-ngram');
  }

  observeTokenNgram(state, turn, text, channel, mode, shadowedByHard) {
    if (!turn.tokenNgram) return null;
    const enforce = this.config.tokenNgram.mode === 'enforce' && mode !== OFF;
    let hit = null;
    for (const change of turn.tokenNgram.push(text, channel)) {
      const { features, trigger } = change;
      const base = { sessionId: state.sessionId, turn: turn.turn, operatingMode: mode, ngramMode: this.config.tokenNgram.mode, ...features };
      this.emit('token-ngram/features', base, 'debug');
      if (!trigger) continue;
      const willEnforce = enforce && mode === AUTO && !shadowedByHard;
      this.emit('token-ngram/would-trigger', { ...base, enforced: willEnforce, late: false }, 'warn');
      if (enforce && !hit) {
        hit = {
          reason: 'degeneration-token-ngram',
          detail: `近似词法 token 序列高度重复：最近 ${features.windowTokens} 个 token 中 ${(features.repeatedRatio * 100).toFixed(1)}% 的 ${features.ngramSize}-gram 至少出现 ${features.minOccurrences} 次，最长重复段 ${features.longestRepeatedTokens} token`,
          metrics: { kind: 'lexical-token-ngram', tokenizer: this.config.tokenNgram.tokenizer, ...features },
        };
      }
    }
    return hit;
  }

  triggerDegeneration(state, turn, hit, channel, mode, source) {
    turn.degenerationTriggered = true;
    turn.degenerationReason = hit.reason;
    turn.degenerationDetail = hit.detail;
    turn.activeSteerText = DEGENERATION_STEER;
    this.emit('degeneration/detected', {
      sessionId: state.sessionId,
      turn: turn.turn,
      channel,
      reason: hit.reason,
      source,
      metrics: hit.metrics,
      mode,
      outputChars: turn.outputChars,
      reasoningChars: turn.reasoningChars,
      recoveryAttempt: turn.recoveryAttempt,
    }, 'warn');
    if (mode === AUTO) {
      turn.level = LEVEL_HARD;
      turn.requestCutoffRequested = true;
      return { forceFinal: { reason: hit.reason, detail: hit.detail, degeneration: hit.metrics } };
    }
    if (mode === REMIND) {
      if (this.config.injectSteeringMessages) {
        state.effects.push({ type: 'injectSteering', text: DEGENERATION_STEER, level: 'hard', turn: turn.turn });
        this.emit('steering/queued', { sessionId: state.sessionId, turn: turn.turn, level: 'hard', reason: 'degeneration', textChars: DEGENERATION_STEER.length }, 'debug');
      } else if (turn.softHits === 0) {
        turn.softHits = 1;
      }
    }
    return null;
  }

  onAttemptTimeout(agent, attemptId, now = Date.now()) {
    if (!this.config.budgetEnabled) return null;
    const state = this.states.get(agent);
    const turn = state?.turn;
    if (!turn || !turn.attempt || turn.attempt.attemptId !== attemptId) return null;
    if (turn.attempt.timedOut || turn.forcedFinal || turn.requestCutoffRequested) return null;
    if (this.modeOfState(state) !== AUTO) return null;
    turn.attempt.timedOut = true;
    turn.requestCutoffRequested = true;
    if (turn.level < LEVEL_HARD) {
      turn.level = LEVEL_HARD;
      turn.hardHits += 1;
    }
    turn.activeSteerText = HARD_STEER;
    this.emit('request/timed-out', { sessionId: state.sessionId, turn: turn.turn, attemptId, requestTimeoutMs: this.config.requestTimeoutMs, hardHits: turn.hardHits }, 'warn');
    return {
      forceFinal: {
        reason: 'request-timeout',
        detail: `单次模型请求超过 ${this.config.requestTimeoutMs}ms 上限`,
      },
    };
  }

  onTurnHardTimeout(agent, turnNumber, now = Date.now()) {
    if (!this.config.budgetEnabled) return null;
    const state = this.states.get(agent);
    const turn = state?.turn;
    if (!turn || turn.turn !== turnNumber || turn.forcedFinal || turn.turnHardFired) return null;
    if (this.modeOfState(state) !== AUTO) return null;
    const limits = this.effectiveLimits(turn);
    if (now + 25 < turn.startedAt + limits.hardTurnMs) return null;
    turn.turnHardFired = true;
    this.evaluateBudget(agent, state, turn, now, true);
    if (turn.level < LEVEL_HARD) {
      turn.level = LEVEL_HARD;
      turn.hardHits += 1;
      turn.activeSteerText = HARD_STEER;
    }
    this.emit('turn/timed-out', { sessionId: state.sessionId, turn: turn.turn, hardTurnMs: limits.hardTurnMs, hardHits: turn.hardHits }, 'warn');
    return {
      forceFinal: {
        reason: 'turn-timeout',
        detail: `本回合耗时超过 ${limits.hardTurnMs}ms 上限`,
      },
    };
  }

  onFinalTimeout(agent, turnNumber, now = Date.now()) {
    const state = this.states.get(agent);
    const turn = state?.turn;
    if (!turn || turn.turn !== turnNumber || !turn.forcedFinal || !turn.startedAsFinal
      || turn.finalTimedOut || turn.cancelRequested) return false;
    turn.finalTimedOut = true;
    turn.finalOutcome = 'timeout';
    turn.finalOutcomeDetail = `终答超过 ${this.config.finalTimeoutMs}ms`;
    this.emit('final/timeout', {
      sessionId: state?.sessionId,
      turn: turn.turn,
      recoveryAttempt: turn.recoveryAttempt,
      elapsedMs: Math.max(0, now - turn.startedAt),
    }, 'warn');
    return true;
  }

  evaluateBudget(agent, state, turn, now, allowHardState = true) {
    if (!this.config.budgetEnabled) return turn?.level ?? LEVEL_OK;
    if (!turn || turn.forcedFinal) return turn?.level ?? LEVEL_HARD;
    const limits = this.effectiveLimits(turn);
    const elapsed = now - turn.startedAt;
    const previousLevel = turn.level;
    const previousSteers = turn.steersIssued;
    let level = LEVEL_OK;
    if (turn.steps >= limits.hardSteps
      || turn.toolCalls >= limits.hardToolCalls
      || turn.currentStepReasoning >= limits.hardReasoningChars
      || elapsed >= limits.hardTurnMs) {
      level = LEVEL_HARD;
    } else if (turn.steps >= limits.softSteps
      || turn.toolCalls >= limits.softToolCalls
      || turn.currentStepReasoning >= limits.softReasoningChars
      || elapsed >= limits.softTurnMs) {
      level = LEVEL_SOFT;
    }
    if (level > turn.level) {
      if (level >= LEVEL_SOFT && turn.level < LEVEL_SOFT) turn.softHits += 1;
      if (level >= LEVEL_HARD && turn.level < LEVEL_HARD) turn.hardHits += 1;
    }
    turn.level = level;
    if (level === LEVEL_OK) {
      // A task-tier upgrade relaxes the budget; a later crossing can steer again within the cap.
      turn.lastSteerLevel = LEVEL_OK;
    }
    if (level > LEVEL_OK && level > turn.lastSteerLevel && turn.steersIssued < this.config.maxSteersPerTurn) {
      turn.lastSteerLevel = level;
      turn.steersIssued += 1;
      turn.activeSteerText = level >= LEVEL_HARD ? HARD_STEER : SOFT_STEER;
      if (this.config.injectSteeringMessages && this.modeOfState(state) !== OFF) {
        state.effects.push({
          type: 'injectSteering',
          text: turn.activeSteerText,
          level: level >= LEVEL_HARD ? 'hard' : 'soft',
          turn: turn.turn,
        });
        this.emit('steering/queued', { sessionId: state.sessionId, turn: turn.turn, level: level >= LEVEL_HARD ? 'hard' : 'soft', reason: 'budget', textChars: turn.activeSteerText.length }, 'debug');
      }
    }
    if (level !== previousLevel || turn.steersIssued !== previousSteers) {
      this.emit('budget/evaluated', {
        sessionId: state.sessionId,
        turn: turn.turn,
        previousLevel,
        level,
        tier: turn.tier,
        steps: turn.steps,
        toolCalls: turn.toolCalls,
        currentStepReasoning: turn.currentStepReasoning,
        elapsedMs: elapsed,
        softHits: turn.softHits,
        hardHits: turn.hardHits,
        steersIssued: turn.steersIssued,
      }, level > previousLevel ? 'info' : 'debug');
    }
    void agent;
    void allowHardState;
    return level;
  }

  guardTool(agent, exec, now = Date.now()) {
    const state = this.ensureAgent(agent, now);
    const turn = state.turn;
    if (!turn) return undefined;
    const name = String(exec?.name ?? '');
    const mode = this.modeOfState(state);
    const token = exec?.token ?? `${String(exec?.callId ?? '')}:${name}:${canonicalize(exec?.arguments)}`;
    let attemptCount = 0;
    if (!turn.seenTokens.has(token)) {
      turn.seenTokens.add(token);
      turn.toolCalls += 1;
      if (this.isShellTool(name)) turn.shellCalls += 1;
      if (this.isWriteTool(name) && !turn.writeUsed) {
        turn.writeUsed = true;
        if (turn.tier !== 'complex' && !turn.forcedFinal) {
          turn.tier = 'complex';
          turn.hasComplexTrait = true;
        }
      }
      const key = `${name}\u0000${canonicalize(exec?.arguments)}`;
      attemptCount = (turn.repeatCounts.get(key) ?? 0) + 1;
      turn.repeatCounts.set(key, attemptCount);
      turn.lastActivityAt = now;
    } else {
      const key = `${name}\u0000${canonicalize(exec?.arguments)}`;
      attemptCount = turn.repeatCounts.get(key) ?? 1;
    }

    if (turn.forcedFinal) {
      return this.denyTool(turn, name, exec, 'final', attemptCount, 'THINK_BRAKE_FINAL_ONLY',
        '思考刹车已进入最终回答阶段：所有工具均已禁用。请直接用已有证据回答用户；无法验证的部分请明确说明。');
    }
    if (mode === OFF) {
      this.emit('tool/decision', { sessionId: state.sessionId, turn: turn.turn, toolName: name, allowed: true, reason: 'mode-off', attemptCount }, 'debug');
      return undefined;
    }

    this.evaluateBudget(agent, state, turn, now, mode === AUTO);
    const readOnly = this.isReadOnlyTool(name);
    const write = this.isWriteTool(name);
    const shell = this.isShellTool(name);
    if (!this.config.budgetEnabled || mode !== AUTO || turn.level < LEVEL_HARD) {
      const reason = !this.config.budgetEnabled ? 'budget-disabled' : mode !== AUTO ? 'mode-not-auto' : 'below-hard-budget';
      this.emit('tool/decision', { sessionId: state.sessionId, turn: turn.turn, toolName: name, allowed: true, reason, attemptCount, readOnly, write, shell, level: turn.level }, 'debug');
      return undefined;
    }
    if (readOnly) {
      return this.denyTool(turn, name, exec, 'readonly', attemptCount, 'THINK_BRAKE_READONLY',
        `思考刹车：本回合探索预算已用尽，只读调查工具「${name}」已被拒绝。停止继续搜索，改用已有证据直接完成任务或给出最终答复；确有必要时只做写入/修改或构建验证。`);
    }
    if (attemptCount > this.config.repeatAllowance) {
      return this.denyTool(turn, name, exec, 'repeat', attemptCount, 'THINK_BRAKE_REPEAT',
        `思考刹车：已用尽完全相同的调用额度（同工具、同参数第 ${attemptCount} 次），本次「${name}」被拒绝。不要重复相同调用；请改变策略、使用已有结果，或直接给出最终答复。`);
    }
    this.emit('tool/decision', { sessionId: state.sessionId, turn: turn.turn, toolName: name, allowed: true, reason: 'hard-budget-write-or-control', attemptCount, readOnly, write, shell, level: turn.level }, 'info');
    return undefined;
  }

  denyTool(turn, name, exec, kind, attemptCount, code, reason) {
    turn.blocks += 1;
    if (kind === 'readonly') turn.readOnlyBlocks += 1;
    else if (kind === 'repeat') turn.repeatBlocks += 1;
    else turn.finalBlocks += 1;
    turn.blockedByTool[name] = (turn.blockedByTool[name] ?? 0) + 1;
    if (turn.blockedAttempts.length < this.config.maxBlockedAttempts) {
      turn.blockedAttempts.push({
        name,
        kind,
        code,
        attemptCount,
        argumentsPreview: previewValue(exec?.arguments, 160),
      });
    }
    this.emit('tool/decision', {
      sessionId: turn.sessionId ?? null,
      turn: turn.turn,
      toolName: name,
      allowed: false,
      kind,
      code,
      attemptCount,
      blocks: turn.blocks,
      readOnly: this.isReadOnlyTool(name),
      write: this.isWriteTool(name),
      shell: this.isShellTool(name),
    }, 'info');
    return { reason, info: { ...THINK_BRAKE_INFO, code } };
  }

  isReadOnlyTool(name) {
    const normalized = String(name ?? '').toLowerCase();
    return this.config.readOnlyTools.has(normalized) && !this.config.writeTools.has(normalized);
  }

  isWriteTool(name) {
    const normalized = String(name ?? '').toLowerCase();
    if (this.config.writeTools.has(normalized)) return true;
    if (this.config.readOnlyTools.has(normalized)) return false;
    return WRITE_LIKE_TOOL_NAME.test(normalized);
  }

  isShellTool(name) {
    return this.config.shellTools.has(String(name ?? '').toLowerCase());
  }

  beginForcedFinal(agent, reason, detail, now = Date.now()) {
    const state = this.ensureAgent(agent, now);
    const turn = state.turn;
    if (!turn || state.awaitingForcedFinal) return null;
    const degeneration = typeof reason === 'string' && reason.startsWith('degeneration-');
    if (turn.forcedFinal && !degeneration) return null;
    let recoveryAttempt = turn.recoveryAttempt ?? 0;
    let followup = true;
    if (degeneration) {
      const nextRecovery = state.recoveryAttempts + 1;
      if (nextRecovery > this.config.detector.maxRecoveryAttempts + 1) return null;
      state.recoveryAttempts = nextRecovery;
      recoveryAttempt = nextRecovery;
      followup = nextRecovery <= this.config.detector.maxRecoveryAttempts;
    } else {
      state.recoveryAttempts = 0;
      recoveryAttempt = 0;
    }
    const limits = this.effectiveLimits(turn);
    turn.forcedFinal = true;
    turn.cancelRequested = true;
    turn.requestCutoffRequested = true;
    turn.cutoffReason = reason;
    turn.cutoffDetail = detail;
    turn.recoveryAttempt = recoveryAttempt;
    turn.level = LEVEL_HARD;
    turn.activeSteerText = '';
    state.awaitingForcedFinal = followup;
    state.awaitingSince = followup ? now : 0;
    state.forcedReason = followup ? reason : null;
    state.forcedDetail = followup ? detail : null;
    this.emit('forced-final/began', {
      sessionId: state.sessionId,
      turn: turn.turn,
      reason,
      startedAsFinal: turn.startedAsFinal,
      recoveryAttempt,
      followup,
      steps: turn.steps,
      toolCalls: turn.toolCalls,
      reasoningChars: turn.reasoningChars,
      outputChars: turn.outputChars,
    });
    return {
      turn: turn.turn,
      reason,
      detail,
      followup,
      recoveryAttempt,
      steps: turn.steps,
      toolCalls: turn.toolCalls,
      reasoningChars: turn.reasoningChars,
      outputChars: turn.outputChars,
      cutoffInfo: degeneration ? turn.degenerationDetail : null,
      limit: limits.hardReasoningChars,
    };
  }

  abortForcedFinal(agent) {
    const state = this.states.get(agent);
    if (!state) return;
    state.awaitingForcedFinal = false;
    state.awaitingSince = 0;
    state.forcedReason = null;
    state.forcedDetail = null;
    if (state.turn) {
      state.turn.forcedFinal = false;
      state.turn.cancelRequested = false;
      state.turn.cutoffReason = null;
      state.turn.cutoffDetail = null;
      state.turn.requestCutoffRequested = false;
    }
    this.emit('forced-final/aborted', { sessionId: state.sessionId, turn: state.turn?.turn ?? null });
  }

  onFinalFollowupSent(agent, now = Date.now()) {
    const state = this.states.get(agent);
    if (!state) return;
    state.awaitingSince = now;
  }

  finishTokenNgram(state, turn) {
    if (!turn.tokenNgram || this.modeOfState(state) === OFF) return;
    for (const change of turn.tokenNgram.finish()) {
      const base = {
        sessionId: state.sessionId,
        turn: turn.turn,
        operatingMode: this.modeOfState(state),
        ngramMode: this.config.tokenNgram.mode,
        ...change.features,
      };
      this.emit('token-ngram/features', { ...base, late: true }, 'debug');
      if (change.trigger) this.emit('token-ngram/would-trigger', { ...base, enforced: false, late: true }, 'warn');
    }
  }

  closeTurn(agent, state, reason, now, incomplete) {
    const turn = state.turn;
    if (!turn) return null;
    state.turn = null;
    state.effects = [];
    turn.endedAt = now;
    this.finishTokenNgram(state, turn);
    if (turn.attempt) turn.attempt = null;
    if (reason?.kind === 'completed') state.recoveryAttempts = 0;
    const finalTurn = turn.startedAsFinal && turn.forcedFinal;
    if (turn.forcedFinal && turn.startedAsFinal) {
      if (turn.finalOutcome === null) {
        const kind = reason?.kind;
        if (kind === 'completed') turn.finalOutcome = 'answered';
        else if (kind === 'aborted' || kind === 'disposed' || kind === 'superseded') turn.finalOutcome = 'not-answered';
        else turn.finalOutcome = kind ?? 'not-answered';
      }
    }
    const baseline = turn.tier === 'short' ? 8 : turn.tier === 'complex' ? 60 : 25;
    const estimatedSavedSteps = turn.softHits > 0 ? Math.max(0, baseline - turn.steps) : 0;
    const record = {
      id: `${state.sessionId ?? 'session'}:${turn.turn}:${now}`,
      sessionId: state.sessionId,
      turn: turn.turn,
      startedAt: turn.startedAt,
      endedAt: now,
      durationMs: Math.max(0, now - turn.startedAt),
      tier: turn.tier,
      promptChars: turn.promptChars,
      promptPreview: turn.promptPreview,
      steps: turn.steps,
      toolCalls: turn.toolCalls,
      shellCalls: turn.shellCalls,
      writeUsed: turn.writeUsed,
      reasoningChars: turn.reasoningChars,
      outputChars: turn.outputChars,
      maxStepReasoning: turn.maxStepReasoning,
      degenerationTriggered: turn.degenerationTriggered,
      degenerationReason: turn.degenerationReason,
      recoveryAttempt: turn.recoveryAttempt ?? 0,
      softHits: turn.softHits,
      hardHits: turn.hardHits,
      blocks: turn.blocks,
      blockedByTool: { ...turn.blockedByTool },
      readOnlyBlocks: turn.readOnlyBlocks,
      repeatBlocks: turn.repeatBlocks,
      finalBlocks: turn.finalBlocks,
      blockedAttempts: turn.blockedAttempts.map(item => ({ ...item })),
      forcedFinal: finalTurn,
      forcedReason: finalTurn ? turn.forcedReason : null,
      cutoffReason: turn.cutoffReason ?? null,
      cutoffTriggered: turn.cutoffReason !== undefined && turn.cutoffReason !== null,
      finalOutcome: finalTurn ? turn.finalOutcome : null,
      finalOutcomeDetail: finalTurn ? turn.finalOutcomeDetail : null,
      outcome: reasonName(reason),
      incomplete: incomplete === true,
      usedBrake: turn.softHits > 0 || turn.hardHits > 0 || turn.blocks > 0 || turn.cutoffReason != null || finalTurn,
      estimatedSavedSteps,
    };
    if (turn.tokenNgram) record.tokenNgram = turn.tokenNgram.summary();
    this.history.push(record);
    this.emit('turn/closed', {
      sessionId: state.sessionId,
      turn: turn.turn,
      outcome: record.outcome,
      incomplete: record.incomplete,
      tier: turn.tier,
      steps: turn.steps,
      toolCalls: turn.toolCalls,
      blocks: turn.blocks,
      forcedFinal: finalTurn,
      finalOutcome: record.finalOutcome,
      recoveryAttempt: record.recoveryAttempt,
      softHits: record.softHits,
      hardHits: record.hardHits,
      degenerationHits: record.degenerationTriggered ? 1 : 0,
      estimatedSavedSteps,
      ...(record.tokenNgram ? { tokenNgram: record.tokenNgram } : {}),
    });
    if (this.history.length > this.config.maxHistory) {
      this.history.splice(0, this.history.length - this.config.maxHistory);
    }
    this.totals.turns += 1;
    this.totals.steps += record.steps;
    this.totals.toolCalls += record.toolCalls;
    this.totals.reasoningChars += record.reasoningChars;
    this.totals.softHits += record.softHits;
    this.totals.hardHits += record.hardHits;
    this.totals.degenerationHits += record.degenerationTriggered ? 1 : 0;
    this.totals.blocks += record.blocks;
    this.totals.forcedFinals += finalTurn ? 1 : 0;
    this.totals.estimatedSavedSteps += estimatedSavedSteps;
    if (finalTurn) {
      this.totals.finalAnswers += turn.finalOutcome === 'answered' ? 1 : 0;
    }
    return record;
  }
}

export function buildFinalFollowupMessage() {
  return FINAL_FOLLOWUP;
}

export function buildDegenerationFollowupMessage({ reason, attempt = 1, maxAttempts = 2 } = {}) {
  const cause = {
    'degeneration-repetition': 'it kept repeating the same content',
    'degeneration-whitespace': 'it degenerated into mostly empty lines or whitespace',
    'degeneration-stop-marker': 'it wrote stop/final-style markers repeatedly or on a standalone line but kept generating instead of stopping',
    'degeneration-token-ngram': 'its approximate lexical token sequence kept repeating in a tight loop',
  }[reason] ?? 'it degenerated into repetitive or empty output';
  return [
    `[Think Brake] The previous generation was interrupted because ${cause}.`,
    'Discard the degenerate continuation. Do not repeat the preceding text, do not flood blank lines, and do not emit stopped/final markers while continuing.',
    attempt > 1
      ? `This is recovery attempt ${attempt} of ${maxAttempts}; the earlier recovery also degenerated. Reply with one short, concrete final answer now.`
      : 'This closing turn is final-answer only: all tools are unavailable and no more exploration is allowed.',
    'Using only the evidence already gathered, answer the user\'s original request directly and concisely. If no useful answer can be produced, say in one sentence that the output was stopped.',
  ].join(' ');
}

export function buildFinalSteer() {
  return FINAL_STEER;
}

export function canonicalize(value) {
  return JSON.stringify(sortJson(value));
}

function sortJson(value) {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value !== null && typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item !== undefined) result[key] = sortJson(item);
    }
    return result;
  }
  return value;
}

function previewValue(value, maxChars) {
  let rendered;
  try {
    rendered = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    rendered = String(value);
  }
  if (typeof rendered !== 'string') rendered = String(rendered);
  return rendered.length > maxChars ? `${rendered.slice(0, maxChars - 1)}…` : rendered;
}

function textOfMessage(message) {
  if (!Array.isArray(message?.content)) return '';
  return message.content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

function reasonName(reason) {
  if (!reason || typeof reason !== 'object') return 'unknown';
  if (reason.kind === 'aborted' && reason.reason && typeof reason.reason === 'object') {
    const inner = reason.reason.kind === 'hook'
      ? `hook:${reason.reason.reason}`
      : reason.reason.kind ?? 'aborted';
    return `aborted:${inner}`;
  }
  return typeof reason.kind === 'string' ? reason.kind : 'unknown';
}

function emptyTotals() {
  return {
    turns: 0,
    steps: 0,
    toolCalls: 0,
    reasoningChars: 0,
    softHits: 0,
    hardHits: 0,
    degenerationHits: 0,
    blocks: 0,
    forcedFinals: 0,
    finalAnswers: 0,
    estimatedSavedSteps: 0,
  };
}
