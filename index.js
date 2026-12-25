import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BrakeEngine, buildFinalFollowupMessage, buildDegenerationFollowupMessage, AUTO } from './engine.js';
import { MetricsStore } from './metrics.js';
import { EventLogger } from './logger.js';
import { PLUGIN_VERSION, registerSettingsRpc } from './settings.js';

export const name = 'think-brake';
export const inject = ['agents', 'commands', 'tools'];
const LOGGED_COMMAND_VERBS = new Set(['status', 'on', 'auto', 'resume', 'remind', 'remind-only', 'off', 'disable', 'history', 'now', 'stop', 'finish']);

export function apply(ctx, rawConfig = {}) {
  let trace = null;
  const engine = new BrakeEngine(rawConfig, {
    onEvent: (event, fields, level) => trace?.event(event, fields, level),
  });
  const config = engine.config;
  const homeDir = config.metricsDir || process.env.DSH_HOME || join(homedir(), '.dsh');
  const store = new MetricsStore({
    homeDir,
    metricsDir: config.metricsDir,
    maxHistory: config.maxHistory,
  });
  const loaded = store.load();
  if (loaded) engine.loadMetrics(loaded);
  trace = new EventLogger({
    directory: config.logDir || store.directory,
    enabled: config.loggingEnabled,
    level: config.logLevel,
    maxBytes: config.logMaxBytes,
    maxFiles: config.logMaxFiles,
    onError: message => warn(message),
  });
  trace.event('plugin/loaded', {
    version: PLUGIN_VERSION,
    mode: config.mode,
    budgetEnabled: config.budgetEnabled,
    detector: {
      enabled: config.detector.enabled,
      minObserveChars: config.detector.minObserveChars,
      checkEveryChars: config.detector.checkEveryChars,
      repeatWindowChars: config.detector.repeatWindowChars,
      repeatMinChars: config.detector.repeatMinChars,
      repeatNGramChars: config.detector.repeatNGramChars,
      repeatMaxUniqueRatio: config.detector.repeatMaxUniqueRatio,
      repeatMinOccurrences: config.detector.repeatMinOccurrences,
      repeatCoverageWindowChars: config.detector.repeatCoverageWindowChars,
      repeatCoverageCheckEveryChars: config.detector.repeatCoverageCheckEveryChars,
      repeatCoverageMinChars: config.detector.repeatCoverageMinChars,
      repeatCoverageMinRepeatedRatio: config.detector.repeatCoverageMinRepeatedRatio,
      repeatCoverageMinOccurrences: config.detector.repeatCoverageMinOccurrences,
      longRepeatWindowChars: config.detector.longRepeatWindowChars,
      longRepeatMinMatchChars: config.detector.longRepeatMinMatchChars,
      whitespaceWindowChars: config.detector.whitespaceWindowChars,
      whitespaceMinChars: config.detector.whitespaceMinChars,
      whitespaceMaxNonWhitespaceRatio: config.detector.whitespaceMaxNonWhitespaceRatio,
      whitespaceMinNewlines: config.detector.whitespaceMinNewlines,
      whitespaceMinBlankChars: config.detector.whitespaceMinBlankChars,
      stopMarkerWindowChars: config.detector.stopMarkerWindowChars,
      stopMarkerCount: config.detector.stopMarkers.size,
      stopMarkerMinRepeats: config.detector.stopMarkerMinRepeats,
      stopMarkerContinueChars: config.detector.stopMarkerContinueChars,
      maxRecoveryAttempts: config.detector.maxRecoveryAttempts,
    },
    tokenNgram: {
      enabled: config.tokenNgram.enabled,
      mode: config.tokenNgram.mode,
      channels: config.tokenNgram.channels,
      tokenizer: config.tokenNgram.tokenizer,
      ngramSize: config.tokenNgram.ngramSize,
      windowTokens: config.tokenNgram.windowTokens,
      minTokens: config.tokenNgram.minTokens,
      checkEveryTokens: config.tokenNgram.checkEveryTokens,
      minOccurrences: config.tokenNgram.minOccurrences,
      minRepeatedTokens: config.tokenNgram.minRepeatedTokens,
      minRepeatedRatio: config.tokenNgram.minRepeatedRatio,
    },
    recovery: {
      finalTimeoutMs: config.finalTimeoutMs,
      finalMaxTokens: config.finalMaxTokens,
      finalMaxSteps: config.finalMaxSteps,
      finalFollowupWaitMs: config.finalFollowupWaitMs,
    },
    logging: {
      enabled: config.loggingEnabled,
      level: config.logLevel,
      maxBytes: config.logMaxBytes,
      maxFiles: config.logMaxFiles,
    },
    tools: {
      readOnly: config.readOnlyTools.size,
      write: config.writeTools.size,
      shell: config.shellTools.size,
    },
    injectSteeringMessages: config.injectSteeringMessages,
    metricsFile: store.filePath,
    logFile: trace.filePath,
    restoredTurns: engine.history.length,
  });

  const fibers = new Map();
  const finalRestrictions = new Map();
  const timerRecords = new Map();
  const knownAgents = new Set();
  let disposed = false;
  let dirty = false;
  let lastPersistError = '';

  function warn(message, error) {
    const suffix = error ? `: ${error?.message ?? String(error)}` : '';
    try {
      ctx.logger?.warn?.(`[think-brake] ${message}${suffix}`);
    } catch (_) { /* logging must never break a turn */ }
  }

  function persist(now = Date.now()) {
    if (disposed) return false;
    try {
      store.save(engine.exportMetrics(now));
      dirty = false;
      lastPersistError = '';
      trace?.event('metrics/persisted', { path: store.filePath, turns: engine.totals.turns, bytes: Buffer.byteLength(JSON.stringify(engine.exportMetrics(now))) });
      return true;
    } catch (error) {
      const rendered = String(error?.message ?? error);
      if (rendered !== lastPersistError) {
        lastPersistError = rendered;
        warn(`could not write metrics to ${store.filePath}`, error);
      }
      trace?.event('metrics/persist-failed', { path: store.filePath, code: error?.code ?? 'ERROR', message: rendered.slice(0, 240) }, 'error');
      return false;
    }
  }

  function getTimerRecord(agent) {
    let record = timerRecords.get(agent);
    if (!record) {
      record = { sessionId: agent.session?.id, attempt: null, turnHard: null, final: null };
      timerRecords.set(agent, record);
    }
    return record;
  }

  function clearAttemptTimer(record, reason = 'cleared') {
    if (record.attempt) {
      clearTimeout(record.attempt.handle);
      trace?.event('timer/cleared', { timer: 'attempt', sessionId: record.sessionId, turn: record.attempt.turn, attemptId: record.attempt.id, reason });
    }
    record.attempt = null;
  }

  function clearTurnHardTimer(record, reason = 'cleared') {
    if (record.turnHard) {
      clearTimeout(record.turnHard.handle);
      trace?.event('timer/cleared', { timer: 'turn-hard', sessionId: record.sessionId, turn: record.turnHard.turn, reason });
    }
    record.turnHard = null;
  }

  function clearFinalTimer(record, reason = 'cleared') {
    if (record.final) {
      clearTimeout(record.final.handle);
      trace?.event('timer/cleared', { timer: 'final-deadline', sessionId: record.sessionId, turn: record.final.turn, reason });
    }
    record.final = null;
  }

  function clearAgentTimers(agent, reason = 'agent-cleanup') {
    const record = timerRecords.get(agent);
    if (!record) return;
    clearAttemptTimer(record, reason);
    clearTurnHardTimer(record, reason);
    clearFinalTimer(record, reason);
  }

  function flushEffects(agent) {
    const effects = engine.drainingEffects(agent);
    if (effects.length > 0) {
      trace?.event('steering/flushed', { sessionId: agent.session?.id, turn: effects[0].turn, count: effects.length }, 'debug');
    }
    for (const effect of effects) {
      if (effect.type !== 'injectSteering' || disposed) continue;
      try {
        const label = effect.level === 'hard' ? 'Think Brake hard-budget steering' : 'Think Brake soft-budget steering';
        agent.inject(makeNotice(effect.text, label));
        trace?.event('steering/injected', { sessionId: agent.session?.id, turn: effect.turn, level: effect.level, textChars: effect.text.length });
      } catch (error) {
        warn('could not inject steering message', error);
        trace?.event('steering/inject-failed', { sessionId: agent.session?.id, turn: effect.turn, level: effect.level, message: String(error?.message ?? error).slice(0, 240) }, 'error');
      }
    }
  }

  function forceFinal(agent, request) {
    if (disposed) return false;
    const sessionId = agent.session?.id;
    const begun = engine.beginForcedFinal(agent, request.reason, request.detail, Date.now());
    if (!begun) {
      trace?.event('forced-final/ignored', { sessionId, reason: request.reason }, 'debug');
      return false;
    }
    const discarded = engine.drainingEffects(agent);
    if (discarded.length > 0) {
      trace?.event('steering/discarded', { sessionId, turn: begun.turn, count: discarded.length, reason: 'forced-final' }, 'debug');
    }
    clearAgentTimers(agent, 'forced-final');
    liftFinalRestriction(agent);
    trace?.event('cancel/requested', { sessionId, turn: begun.turn, reason: request.reason, code: `think-brake: ${request.reason}` });
    try {
      agent.cancel({ kind: 'hook', reason: `think-brake: ${request.reason}` });
    } catch (error) {
      engine.abortForcedFinal(agent);
      warn('could not cancel over-budget request', error);
      trace?.event('cancel/failed', { sessionId, turn: begun.turn, reason: request.reason, message: String(error?.message ?? error).slice(0, 240) }, 'error');
      return false;
    }
    if (begun.followup !== false) {
      try {
        const degeneration = typeof request.reason === 'string' && request.reason.startsWith('degeneration-');
        const text = degeneration
          ? buildDegenerationFollowupMessage({
              reason: request.reason,
              attempt: begun.recoveryAttempt,
              maxAttempts: config.detector.maxRecoveryAttempts,
            })
          : buildFinalFollowupMessage();
        const summary = degeneration ? 'Think Brake stopped degenerate output and queued a bounded recovery answer' : 'Think Brake forced a bounded final answer';
        agent.followup(makeNotice(text, summary));
        engine.onFinalFollowupSent(agent, Date.now());
        trace?.event('followup/queued', { sessionId, turn: begun.turn, reason: request.reason, recoveryAttempt: begun.recoveryAttempt, textChars: text.length, recoveryAnswer: degeneration });
      } catch (error) {
        engine.abortForcedFinal(agent);
        warn('could not queue the forced final turn', error);
        trace?.event('followup/failed', { sessionId, turn: begun.turn, reason: request.reason, recoveryAttempt: begun.recoveryAttempt, message: String(error?.message ?? error).slice(0, 240) }, 'error');
      }
    } else {
      trace?.event('followup/suppressed', { sessionId, turn: begun.turn, reason: request.reason, recoveryAttempt: begun.recoveryAttempt, maxAttempts: config.detector.maxRecoveryAttempts }, 'warn');
    }
    syncTimers(agent);
    return true;
  }

  function processResult(agent, result) {
    if (result?.forceFinal) {
      forceFinal(agent, result.forceFinal);
      return;
    }
    flushEffects(agent);
  }

  function liftFinalRestriction(agent) {
    const lift = finalRestrictions.get(agent);
    if (!lift) return;
    finalRestrictions.delete(agent);
    try {
      lift();
      trace?.event('restriction/lifted', { sessionId: agent.session?.id });
    } catch (error) {
      warn('could not restore tools after the final turn', error);
      trace?.event('restriction/lift-failed', { sessionId: agent.session?.id, message: String(error?.message ?? error).slice(0, 240) }, 'error');
    }
  }

  function syncFinalRestriction(agent) {
    if (disposed) return;
    const turn = engine.getTurn(agent);
    if (!turn || !turn.startedAsFinal || !turn.forcedFinal) {
      liftFinalRestriction(agent);
      return;
    }
    if (finalRestrictions.has(agent)) return;
    try {
      const lift = agent.ctx.tools.restrict({ allow: [] });
      if (typeof lift === 'function') finalRestrictions.set(agent, lift);
      trace?.event('restriction/applied', {
        sessionId: agent.session?.id,
        turn: turn.turn,
        requestedTools: 0,
        liftRegistered: typeof lift === 'function',
        note: 'PTC run_code may stay advertised; guard denies execution',
      });
    } catch (error) {
      warn('could not hide tools for the final turn; the tool guard remains active', error);
      trace?.event('restriction/failed', { sessionId: agent.session?.id, turn: turn.turn, message: String(error?.message ?? error).slice(0, 240) }, 'error');
    }
  }

  function syncTimers(agent) {
    if (disposed) return;
    const record = getTimerRecord(agent);
    const turn = engine.getTurn(agent);
    const mode = engine.modeOf(agent);
    const now = Date.now();

    const attempt = turn?.attempt;
    if (!config.budgetEnabled || !attempt || attempt.timedOut || turn.forcedFinal || turn.requestCutoffRequested
      || mode !== AUTO || config.requestTimeoutMs <= 0) {
      clearAttemptTimer(record, 'not-needed');
    } else if (!record.attempt || record.attempt.id !== attempt.attemptId) {
      clearAttemptTimer(record, 'reschedule');
      const attemptId = attempt.attemptId;
      const due = attempt.startedAt + config.requestTimeoutMs;
      const delay = Math.max(0, due - now);
      const handle = setTimeout(() => {
        const current = timerRecords.get(agent);
        if (current?.attempt?.id === attemptId) current.attempt = null;
        trace?.event('timer/fired', { timer: 'attempt', sessionId: agent.session?.id, turn: turn.turn, attemptId, lateMs: Math.max(0, Date.now() - due) });
        if (disposed) return;
        processResult(agent, engine.onAttemptTimeout(agent, attemptId, Date.now()));
        syncTimers(agent);
      }, delay);
      record.attempt = { id: attemptId, handle, turn: turn.turn };
      trace?.event('timer/armed', { timer: 'attempt', sessionId: agent.session?.id, turn: turn.turn, attemptId, delayMs: delay, dueAt: new Date(due).toISOString() });
    }

    const limits = turn && !turn.forcedFinal ? engine.effectiveLimits(turn) : null;
    const hardDue = config.budgetEnabled && turn && limits && mode === AUTO && !turn.forcedFinal && !turn.turnHardFired
      && Number.isFinite(limits.hardTurnMs) && config.hardTurnMs > 0
      ? turn.startedAt + limits.hardTurnMs
      : null;
    if (hardDue === null) {
      clearTurnHardTimer(record, 'not-needed');
    } else if (!record.turnHard || record.turnHard.turn !== turn.turn || record.turnHard.due !== hardDue) {
      clearTurnHardTimer(record, 'reschedule');
      const turnNumber = turn.turn;
      const delay = Math.max(0, hardDue - now);
      const handle = setTimeout(() => {
        const current = timerRecords.get(agent);
        if (current?.turnHard?.turn === turnNumber) current.turnHard = null;
        trace?.event('timer/fired', { timer: 'turn-hard', sessionId: agent.session?.id, turn: turnNumber, lateMs: Math.max(0, Date.now() - hardDue) });
        if (disposed) return;
        const result = engine.onTurnHardTimeout(agent, turnNumber, Date.now());
        if (result) processResult(agent, result);
        syncTimers(agent);
      }, delay);
      record.turnHard = { turn: turnNumber, due: hardDue, handle };
      trace?.event('timer/armed', { timer: 'turn-hard', sessionId: agent.session?.id, turn: turnNumber, delayMs: delay, dueAt: new Date(hardDue).toISOString() });
    }

    const needsFinalDeadline = turn && turn.startedAsFinal && turn.forcedFinal && !turn.finalTimedOut && !turn.cancelRequested;
    if (!needsFinalDeadline) {
      clearFinalTimer(record, turn?.cancelRequested ? 'turn-cancelled' : 'not-needed');
    } else if (!record.final || record.final.turn !== turn.turn) {
      clearFinalTimer(record, 'reschedule');
      const turnNumber = turn.turn;
      const due = turn.startedAt + config.finalTimeoutMs;
      const delay = Math.max(0, due - now);
      const handle = setTimeout(() => {
        const current = timerRecords.get(agent);
        if (current?.final?.turn === turnNumber) current.final = null;
        const firedAt = Date.now();
        trace?.event('timer/fired', { timer: 'final-deadline', sessionId: agent.session?.id, turn: turnNumber, lateMs: Math.max(0, firedAt - due) });
        if (disposed) return;
        const handled = engine.onFinalTimeout(agent, turnNumber, firedAt);
        if (handled) {
          trace?.event('cancel/requested', { sessionId: agent.session?.id, turn: turnNumber, reason: 'final-timeout', code: 'think-brake: final-timeout' });
          try {
            agent.cancel({ kind: 'hook', reason: 'think-brake: final-timeout' });
          } catch (error) {
            warn('could not cancel a timed-out final answer', error);
            trace?.event('cancel/failed', { sessionId: agent.session?.id, turn: turnNumber, reason: 'final-timeout', message: String(error?.message ?? error).slice(0, 240) }, 'error');
          }
        }
        syncTimers(agent);
      }, delay);
      record.final = { turn: turnNumber, handle };
      trace?.event('timer/armed', { timer: 'final-deadline', sessionId: agent.session?.id, turn: turnNumber, delayMs: delay, dueAt: new Date(due).toISOString() });
    }
  }

  function installAgent(agent) {
    if (disposed || !agent || fibers.has(agent)) return;
    knownAgents.add(agent);
    engine.ensureAgent(agent);
    getTimerRecord(agent);
    try {
      const fiber = agent.ctx.inject(['systemPrompt'], (scope) => {
        scope.systemPrompt.section({
          name: 'think-brake:steering',
          order: 3100,
          text: () => engine.steeringText(agent),
          retirement: 'Think Brake steering instructions for the previous turn no longer apply.',
        });
      });
      fibers.set(agent, fiber);
      trace?.event('agent/installed', { sessionId: agent.session?.id, knownAgents: knownAgents.size, systemPrompt: true });
    } catch (error) {
      warn(`could not attach system prompt section for session ${agent.session?.id ?? 'unknown'}`, error);
      trace?.event('agent/install-failed', { sessionId: agent.session?.id, message: String(error?.message ?? error).slice(0, 240) }, 'error');
    }
  }

  function releaseAgent(agent, disposeFiber) {
    trace?.event('agent/releasing', { sessionId: agent.session?.id, disposeFiber });
    clearAgentTimers(agent, 'agent-release');
    liftFinalRestriction(agent);
    engine.disposeAgent(agent, Date.now());
    timerRecords.delete(agent);
    knownAgents.delete(agent);
    dirty = true;
    persist();
    const fiber = fibers.get(agent);
    fibers.delete(agent);
    if (disposeFiber && fiber && typeof fiber.dispose === 'function') {
      try { void Promise.resolve(fiber.dispose()).catch(error => warn('section disposal failed', error)); }
      catch (error) { warn('section disposal failed', error); }
    }
  }

  async function commandHandler(invocation) {
    const agent = invocation.agent;
    const now = Date.now();
    const token = String(invocation.rawInput ?? '').trim().toLowerCase().split(/\s+/u)[0] || 'status';
    const verb = LOGGED_COMMAND_VERBS.has(token) ? token : 'other';
    const result = engine.parseCommand(agent, invocation.rawInput, now);
    if (result.forceFinal) {
      if (!forceFinal(agent, result.forceFinal)) {
        trace?.event('command/completed', { sessionId: agent.session?.id, verb, ok: false, reason: 'force-final-rejected' }, 'warn');
        return { kind: 'error', text: '无法启动强制终答：回合可能已经结束或正在结束。' };
      }
    } else {
      flushEffects(agent);
    }
    syncTimers(agent);
    trace?.event('command/completed', { sessionId: agent.session?.id, verb, ok: result.ok !== false, mode: result.mode ?? engine.modeOf(agent), requestedForceFinal: Boolean(result.forceFinal) });
    if (result.ok === false) return { kind: 'error', text: result.text };
    return { kind: 'success', text: result.text };
  }

  function registerCommand(commandName, description) {
    ctx.effect(() => ctx.commands.register({
      name: commandName,
      description,
      recordInput: false,
      handler: commandHandler,
    }), `think-brake command ${commandName}`);
  }

  registerCommand('think', 'Control Think Brake: /think on|off|remind|status|now|history');
  registerCommand('stop-thinking', 'Alias for /think: stop overthinking; use "now" to force a bounded final answer');

  ctx.effect(() => ctx.tools.guard((exec) => {
    if (!exec?.agent || disposed) return undefined;
    try {
      const denial = engine.guardTool(exec.agent, exec, Date.now());
      flushEffects(exec.agent);
      return denial;
    } catch (error) {
      warn('tool guard failed open', error);
      trace?.event('guard/failed-open', { sessionId: exec.agent?.session?.id, toolName: String(exec?.name ?? ''), message: String(error?.message ?? error).slice(0, 240) }, 'error');
      return undefined;
    }
  }), 'think-brake tool guard');

  ctx.on('agent/request', async (payload, next) => {
    const base = await next();
    const cap = engine.maxTokensForRequest(payload.agent);
    if (cap === undefined || !base || typeof base !== 'object') return base;
    const requested = base.maxTokens;
    const maxTokens = typeof requested === 'number' ? Math.min(requested, cap) : cap;
    trace?.event('request/tokens-capped', { sessionId: payload.agent?.session?.id, turn: payload.turn ?? null, requested: typeof requested === 'number' ? requested : null, cappedTo: maxTokens, cap }, 'debug');
    return {
      ...base,
      maxTokens,
    };
  });

  ctx.on('agent/pre-step', async (payload, next) => {
    if (engine.shouldRejectPreStep(payload.agent, payload.turn, Date.now())) {
      trace?.event('pre-step/rejected', { sessionId: payload.agent?.session?.id, turn: payload.turn }, 'warn');
      return { kind: 'reject' };
    }
    return next();
  });

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (disposed || !agent) return;
    const result = engine.onAssistantFrame(agent, frame, Date.now());
    if (frame) {
      const turn = engine.getTurn(agent);
      trace?.event('stream/frame', {
        sessionId: agent.session?.id,
        frameType: frame.type ?? null,
        chunkType: frame.chunk?.type ?? null,
        textChars: typeof frame.chunk?.text === 'string' ? frame.chunk.text.length : 0,
        turn: turn?.turn ?? frame.turn ?? null,
        step: frame.step ?? null,
        detectorHit: turn?.degenerationTriggered === true,
        degenerationReason: turn?.degenerationTriggered ? turn.degenerationReason : null,
        forceFinal: Boolean(result?.forceFinal),
        forceFinalReason: result?.forceFinal?.reason ?? null,
      }, 'debug');
    }
    processResult(agent, result);
    syncTimers(agent);
  });

  ctx.on('session/event', (session, event) => {
    if (disposed) return;
    const agent = ctx.agents.get(session.id);
    if (!agent) return;
    if (!fibers.has(agent)) installAgent(agent);
    const now = Date.now();
    trace?.event('session/event', { sessionId: session.id, type: event?.type ?? null, turn: event?.data?.turn ?? null, step: event?.data?.step ?? null, reasonKind: event?.reason?.kind ?? null }, 'debug');
    const result = engine.onSessionEvent(agent, event, now);
    if (result) processResult(agent, result);
    flushEffects(agent);
    syncFinalRestriction(agent);
    if (event.type === 'turn/end') {
      dirty = true;
      persist(now);
    }
    syncTimers(agent);
  });

  ctx.on('agent/created', ({ agent }) => {
    installAgent(agent);
    syncTimers(agent);
  });

  ctx.on('agent/disposed', ({ agent }) => {
    releaseAgent(agent, false);
  });

  for (const agent of ctx.agents.list()) installAgent(agent);

  registerSettingsRpc(ctx, { engine, version: PLUGIN_VERSION, onEvent: (event, fields, level) => trace?.event(event, fields, level) });

  const persistInterval = setInterval(() => {
    if (!disposed && dirty) persist();
  }, 10_000);
  persistInterval.unref?.();

  ctx.effect(() => async () => {
    if (disposed) return;
    clearInterval(persistInterval);
    const now = Date.now();
    let hadActiveTurn = false;
    for (const agent of [...knownAgents]) {
      hadActiveTurn ||= Boolean(engine.getTurn(agent));
      clearAgentTimers(agent, 'plugin-dispose');
      liftFinalRestriction(agent);
      engine.disposeAgent(agent, now);
    }
    for (const agent of [...timerRecords.keys()]) timerRecords.delete(agent);
    for (const fiber of fibers.values()) {
      try { await fiber?.dispose?.(); } catch (error) { warn('plugin unload section disposal failed', error); }
    }
    fibers.clear();
    timerRecords.clear();
    trace?.event('plugin/disposing', { activeAgents: knownAgents.size, hadActiveTurn, dirty, turns: engine.totals.turns });
    knownAgents.clear();
    if (dirty || hadActiveTurn) {
      dirty = true;
      persist(now);
    }
    disposed = true;
  }, 'think-brake lifecycle');
}

function makeNotice(text, summary) {
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'think-brake', form: 'notice', summary },
  };
  return deepFreeze(message);
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}
