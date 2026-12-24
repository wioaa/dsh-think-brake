import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BrakeEngine, buildFinalFollowupMessage, buildDegenerationFollowupMessage, AUTO } from './engine.js';
import { MetricsStore } from './metrics.js';

export const name = 'think-brake';
export const inject = ['agents', 'commands', 'tools'];

export function apply(ctx, rawConfig = {}) {
  const engine = new BrakeEngine(rawConfig);
  const config = engine.config;
  const homeDir = config.metricsDir || process.env.DSH_HOME || join(homedir(), '.dsh');
  const store = new MetricsStore({
    homeDir,
    metricsDir: config.metricsDir,
    maxHistory: config.maxHistory,
  });
  const loaded = store.load();
  if (loaded) engine.loadMetrics(loaded);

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
      return true;
    } catch (error) {
      const rendered = String(error?.message ?? error);
      if (rendered !== lastPersistError) {
        lastPersistError = rendered;
        warn(`could not write metrics to ${store.filePath}`, error);
      }
      return false;
    }
  }

  function getTimerRecord(agent) {
    let record = timerRecords.get(agent);
    if (!record) {
      record = { attempt: null, turnHard: null, final: null };
      timerRecords.set(agent, record);
    }
    return record;
  }

  function clearAttemptTimer(record) {
    if (record.attempt) clearTimeout(record.attempt.handle);
    record.attempt = null;
  }

  function clearTurnHardTimer(record) {
    if (record.turnHard) clearTimeout(record.turnHard.handle);
    record.turnHard = null;
  }

  function clearFinalTimer(record) {
    if (record.final) clearTimeout(record.final.handle);
    record.final = null;
  }

  function clearAgentTimers(agent) {
    const record = timerRecords.get(agent);
    if (!record) return;
    clearAttemptTimer(record);
    clearTurnHardTimer(record);
    clearFinalTimer(record);
  }

  function flushEffects(agent) {
    for (const effect of engine.drainingEffects(agent)) {
      if (effect.type !== 'injectSteering' || disposed) continue;
      try {
        const label = effect.level === 'hard' ? 'Think Brake hard-budget steering' : 'Think Brake soft-budget steering';
        agent.inject(makeNotice(effect.text, label));
      } catch (error) {
        warn('could not inject steering message', error);
      }
    }
  }

  function forceFinal(agent, request) {
    if (disposed) return false;
    const begun = engine.beginForcedFinal(agent, request.reason, request.detail, Date.now());
    if (!begun) return false;
    clearAgentTimers(agent);
    liftFinalRestriction(agent);
    try {
      agent.cancel({ kind: 'hook', reason: `think-brake: ${request.reason}` });
    } catch (error) {
      engine.abortForcedFinal(agent);
      warn('could not cancel over-budget request', error);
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
      } catch (error) {
        engine.abortForcedFinal(agent);
        warn('could not queue the forced final turn', error);
      }
    }
    syncTimers(agent);
    return true;
  }

  function processResult(agent, result) {
    if (!result) return;
    flushEffects(agent);
    if (result.forceFinal) forceFinal(agent, result.forceFinal);
  }

  function liftFinalRestriction(agent) {
    const lift = finalRestrictions.get(agent);
    if (!lift) return;
    finalRestrictions.delete(agent);
    try { lift(); } catch (error) { warn('could not restore tools after the final turn', error); }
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
    } catch (error) {
      warn('could not hide tools for the final turn; the tool guard remains active', error);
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
      clearAttemptTimer(record);
    } else if (!record.attempt || record.attempt.id !== attempt.attemptId) {
      clearAttemptTimer(record);
      const attemptId = attempt.attemptId;
      const delay = Math.max(0, attempt.startedAt + config.requestTimeoutMs - now);
      const handle = setTimeout(() => {
        const current = timerRecords.get(agent);
        if (current?.attempt?.id === attemptId) current.attempt = null;
        if (disposed) return;
        processResult(agent, engine.onAttemptTimeout(agent, attemptId, Date.now()));
        syncTimers(agent);
      }, delay);
      record.attempt = { id: attemptId, handle };
    }

    const limits = turn && !turn.forcedFinal ? engine.effectiveLimits(turn) : null;
    const hardDue = config.budgetEnabled && turn && limits && mode === AUTO && !turn.forcedFinal && !turn.turnHardFired
      && Number.isFinite(limits.hardTurnMs) && config.hardTurnMs > 0
      ? turn.startedAt + limits.hardTurnMs
      : null;
    if (hardDue === null) {
      clearTurnHardTimer(record);
    } else if (!record.turnHard || record.turnHard.turn !== turn.turn || record.turnHard.due !== hardDue) {
      clearTurnHardTimer(record);
      const turnNumber = turn.turn;
      const delay = Math.max(0, hardDue - now);
      const handle = setTimeout(() => {
        const current = timerRecords.get(agent);
        if (current?.turnHard?.turn === turnNumber) current.turnHard = null;
        if (disposed) return;
        const result = engine.onTurnHardTimeout(agent, turnNumber, Date.now());
        if (result) processResult(agent, result);
        syncTimers(agent);
      }, delay);
      record.turnHard = { turn: turnNumber, due: hardDue, handle };
    }

    const needsFinalDeadline = turn && turn.startedAsFinal && turn.forcedFinal && !turn.finalTimedOut;
    if (!needsFinalDeadline) {
      clearFinalTimer(record);
    } else if (!record.final || record.final.turn !== turn.turn) {
      clearFinalTimer(record);
      const turnNumber = turn.turn;
      const delay = Math.max(0, turn.startedAt + config.finalTimeoutMs - now);
      const handle = setTimeout(() => {
        const current = timerRecords.get(agent);
        if (current?.final?.turn === turnNumber) current.final = null;
        if (disposed) return;
        if (engine.onFinalTimeout(agent, turnNumber, Date.now())) {
          try {
            agent.cancel({ kind: 'hook', reason: 'think-brake: final-timeout' });
          } catch (error) {
            warn('could not cancel a timed-out final answer', error);
          }
        }
        syncTimers(agent);
      }, delay);
      record.final = { turn: turnNumber, handle };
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
    } catch (error) {
      warn(`could not attach system prompt section for session ${agent.session?.id ?? 'unknown'}`, error);
    }
  }

  function releaseAgent(agent, disposeFiber) {
    clearAgentTimers(agent);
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
    const result = engine.parseCommand(agent, invocation.rawInput, now);
    flushEffects(agent);
    if (result.forceFinal) {
      if (!forceFinal(agent, result.forceFinal)) {
        return { kind: 'error', text: '无法启动强制终答：回合可能已经结束或正在结束。' };
      }
    }
    syncTimers(agent);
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
      return undefined;
    }
  }), 'think-brake tool guard');

  ctx.on('agent/request', async (payload, next) => {
    const base = await next();
    const cap = engine.maxTokensForRequest(payload.agent);
    if (cap === undefined || !base || typeof base !== 'object') return base;
    const requested = base.maxTokens;
    return {
      ...base,
      maxTokens: typeof requested === 'number' ? Math.min(requested, cap) : cap,
    };
  });

  ctx.on('agent/pre-step', async (payload, next) => {
    if (engine.shouldRejectPreStep(payload.agent, payload.turn, Date.now())) {
      return { kind: 'reject' };
    }
    return next();
  });

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (disposed || !agent) return;
    const result = engine.onAssistantFrame(agent, frame, Date.now());
    processResult(agent, result);
    syncTimers(agent);
  });

  ctx.on('session/event', (session, event) => {
    if (disposed) return;
    const agent = ctx.agents.get(session.id);
    if (!agent) return;
    if (!fibers.has(agent)) installAgent(agent);
    const now = Date.now();
    engine.onSessionEvent(agent, event, now);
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
      clearAgentTimers(agent);
      liftFinalRestriction(agent);
      engine.disposeAgent(agent, now);
    }
    for (const agent of [...timerRecords.keys()]) timerRecords.delete(agent);
    for (const fiber of fibers.values()) {
      try { await fiber?.dispose?.(); } catch (error) { warn('plugin unload section disposal failed', error); }
    }
    fibers.clear();
    timerRecords.clear();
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
