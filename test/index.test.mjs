import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, name, inject } from '../index.js';

function makeHarness() {
  const handlers = new Map();
  const cleanups = [];
  const commands = new Map();
  const guards = [];
  const sections = [];
  const agentMap = new Map();
  const ctx = {
    agents: {
      list: () => [...agentMap.values()],
      get: id => agentMap.get(id),
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition);
        return () => commands.delete(definition.name);
      },
      definitions: commands,
    },
    tools: {
      guard(callback) {
        guards.push(callback);
        return () => {
          const index = guards.indexOf(callback);
          if (index >= 0) guards.splice(index, 1);
        };
      },
    },
    logger: {
      warnings: [],
      warn(message) { this.warnings.push(message); },
    },
    on(type, callback) {
      if (!handlers.has(type)) handlers.set(type, []);
      handlers.get(type).push(callback);
      return () => {
        const list = handlers.get(type) ?? [];
        const index = list.indexOf(callback);
        if (index >= 0) list.splice(index, 1);
      };
    },
    effect(callback) {
      const result = callback();
      if (typeof result === 'function') cleanups.push(result);
      return result;
    },
    emitSync(type, ...args) {
      for (const callback of [...(handlers.get(type) ?? [])]) callback(...args);
    },
    async dispose() {
      for (const cleanup of cleanups.reverse()) await cleanup();
    },
    guards,
    sections,
    _handlers: handlers,
  };
  return ctx;
}

function makeAgent(ctx, id) {
  const agent = {
    session: { id },
    cancelCalls: [],
    followups: [],
    injected: [],
    restrictions: [],
    restrictionLifts: 0,
    fiberDisposed: false,
  };
  agent.cancel = cause => { agent.cancelCalls.push(cause); };
  agent.followup = message => { agent.followups.push(message); };
  agent.inject = message => { agent.injected.push(message); };
  agent.ctx = {
    tools: {
      restrict(filter) {
        agent.restrictions.push(filter);
        return () => { agent.restrictionLifts += 1; };
      },
    },
    inject(dependencies, callback) {
      assert.deepEqual(dependencies, ['systemPrompt']);
      let sectionDisposer = null;
      callback({
        systemPrompt: {
          section(definition) {
            sectionDisposer = () => { definition.disposed = true; };
            ctx.sections.push({ agent, definition });
            return { dispose: sectionDisposer };
          },
        },
      });
      return {
        dispose() {
          agent.fiberDisposed = true;
          sectionDisposer?.();
        },
      };
    },
  };
  return agent;
}

const human = (text, id = 'u1') => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
});
const sessionOf = agent => ({ id: agent.session.id });
const guard = (ctx, agent, toolName, args = {}) => ctx.guards[0]({
  agent,
  name: toolName,
  arguments: args,
  callId: `call-${Math.random()}`,
  token: Symbol(toolName),
});

function startTurn(ctx, agent, turn, prompt) {
  const session = sessionOf(agent);
  ctx.emitSync('session/event', session, { type: 'turn/start', data: { turn } });
  if (prompt) ctx.emitSync('session/event', session, { type: 'user/message', data: human(prompt) });
}

function step(ctx, agent, turn, stepNumber) {
  ctx.emitSync('session/event', sessionOf(agent), { type: 'step/start', data: { turn, step: stepNumber } });
}

function endTurn(ctx, agent, turn, reason = { kind: 'completed' }) {
  ctx.emitSync('session/event', sessionOf(agent), { type: 'turn/end', data: { turn, reason } });
}

function frame(ctx, agent, value) {
  ctx.emitSync('agent/assistant-stream', { agent, frame: value });
}

async function wait(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

test('exports the expected plugin identity and registers commands, guard and sections per agent', async () => {
  assert.equal(name, 'think-brake');
  assert.deepEqual(inject, ['agents', 'commands', 'tools']);
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const existing = makeAgent(ctx, 'existing');
    ctx.agents.list = () => [existing];
    ctx.agents.get = id => (id === 'existing' ? existing : undefined);
    apply(ctx, { budgetEnabled: true, detector: { enabled: false }, metricsDir: dir });
    assert.ok(ctx.commands.definitions.has('think'));
    assert.ok(ctx.commands.definitions.has('stop-thinking'));
    assert.equal(ctx.guards.length, 1);
    assert.equal(ctx.sections.length, 1);
    assert.equal(ctx.sections[0].definition.name, 'think-brake:steering');
    assert.equal(ctx.sections[0].definition.order, 3100);
    assert.equal(ctx.sections[0].definition.text(), '');

    const later = makeAgent(ctx, 'later');
    ctx.agents.list = () => [existing, later];
    ctx.agents.get = id => (id === 'existing' ? existing : id === 'later' ? later : undefined);
    ctx.emitSync('agent/created', { agent: later });
    assert.equal(ctx.sections.length, 2);
    await ctx.dispose();
    assert.equal(existing.fiberDisposed, true);
    assert.equal(later.fiberDisposed, true);
    assert.equal(ctx.guards.length, 0);
    assert.deepEqual(ctx.logger.warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('end-to-end host wiring: sections, steering injection, hard guard, persistence and cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-flow');
    ctx.agents.list = () => [agent];
    ctx.agents.get = id => (id === 's-flow' ? agent : undefined);
    apply(ctx, { budgetEnabled: true, detector: { enabled: false }, metricsDir: dir, injectSteeringMessages: true });
    const section = ctx.sections[0].definition;

    startTurn(ctx, agent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    for (let i = 1; i <= 12; i += 1) step(ctx, agent, 1, i);
    assert.match(section.text(), /soft budget reached/);
    assert.equal(agent.injected.length, 1);
    assert.equal(agent.injected[0].source.kind, 'think-brake');
    assert.equal(agent.injected[0].source.form, 'notice');
    assert.equal(Object.isFrozen(agent.injected[0]), true);
    assert.equal(guard(ctx, agent, 'grep', { pattern: 'x' }), undefined);

    for (let i = 13; i <= 24; i += 1) step(ctx, agent, 1, i);
    assert.match(section.text(), /hard budget reached/);
    assert.equal(agent.injected.length, 2);
    const denial = guard(ctx, agent, 'grep', { pattern: 'x' });
    assert.equal(denial.info.name, 'ThinkBrake');
    assert.equal(denial.info.code, 'THINK_BRAKE_READONLY');
    assert.equal(agent.cancelCalls.length, 0);

    endTurn(ctx, agent, 1);
    assert.equal(section.text(), '');
    assert.deepEqual(agent.restrictions, []);
    const saved = JSON.parse(readFileSync(join(dir, 'metrics.json'), 'utf8'));
    assert.equal(saved.turns.length, 1);
    assert.equal(saved.totals.blocks, 1);
    assert.equal(saved.totals.turns, 1);
    assert.equal(saved.turns[0].blocks, 1);
    assert.equal(typeof saved.updatedAt, 'number');
    await ctx.dispose();
    assert.equal(agent.fiberDisposed, true);
    assert.equal(agent.cancelCalls.length, 0);
    assert.deepEqual(ctx.logger.warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a long reasoning stream cancels once, queues one final followup, then caps tokens and rejects tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-reasoning');
    ctx.agents.list = () => [agent];
    ctx.agents.get = id => (id === 's-reasoning' ? agent : undefined);
    apply(ctx, { budgetEnabled: true, detector: { enabled: false }, metricsDir: dir });
    const section = ctx.sections[0].definition;

    startTurn(ctx, agent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(ctx, agent, 1, 1);
    frame(ctx, agent, { type: 'start', attemptId: 'req-1', revision: 0, turn: 1, step: 1 });
    for (let i = 1; i <= 8; i += 1) {
      frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '思'.repeat(1000) } });
      assert.equal(agent.cancelCalls.length, 0);
    }
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '思'.repeat(1000) } });
    assert.equal(agent.cancelCalls.length, 1);
    assert.deepEqual(agent.cancelCalls[0], { kind: 'hook', reason: 'think-brake: reasoning-budget' });
    assert.equal(agent.followups.length, 1);
    const followup = agent.followups[0];
    assert.equal(followup.role, 'user');
    assert.equal(followup.source.kind, 'think-brake');
    assert.equal(followup.source.form, 'notice');
    assert.match(followup.content[0].text, /final-answer only/);
    assert.equal(Object.isFrozen(followup), true);
    assert.equal(Object.isFrozen(followup.content[0]), true);
    assert.equal(section.text(), '');
    assert.equal(guard(ctx, agent, 'write_file', { path: 'a', content: 'b' }).info.code, 'THINK_BRAKE_FINAL_ONLY');

    frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: 'more' } });
    assert.equal(agent.cancelCalls.length, 1);
    assert.equal(agent.followups.length, 1);
    endTurn(ctx, agent, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: reasoning-budget' } });
    assert.equal(agent.followups.length, 1);

    startTurn(ctx, agent, 2);
    assert.match(section.text(), /final answer only/);
    assert.deepEqual(agent.restrictions, [{ allow: [] }]);
    assert.equal(agent.restrictionLifts, 0);
    const request = ctx._handlers?.get?.('agent/request');
    assert.ok(request);
    const next = async () => ({ provider: 'mock', model: 'mock-model', maxTokens: 8000 });
    const capped = await request[0]({ agent, turn: 2, step: 1 }, next);
    assert.equal(capped.maxTokens, 4096);
    assert.equal(capped.provider, 'mock');
    const lower = await request[0]({ agent, turn: 2, step: 1 }, async () => ({ maxTokens: 1000 }));
    assert.equal(lower.maxTokens, 1000);

    const preStep = ctx._handlers.get('agent/pre-step')[0];
    let innerCalled = 0;
    const first = await preStep({ agent, turn: 2 }, async () => { innerCalled += 1; return { kind: 'enter' }; });
    assert.deepEqual(first, { kind: 'enter' });
    assert.equal(innerCalled, 1);
    step(ctx, agent, 2, 1);
    const second = await preStep({ agent, turn: 2 }, async () => { innerCalled += 1; return { kind: 'enter' }; });
    assert.deepEqual(second, { kind: 'reject' });
    assert.equal(innerCalled, 1);
    const deniedFinal = guard(ctx, agent, 'bash', { command: 'echo hi' });
    assert.equal(deniedFinal.info.code, 'THINK_BRAKE_FINAL_ONLY');
    assert.equal(agent.followups.length, 1);

    endTurn(ctx, agent, 2);
    assert.equal(section.text(), '');
    assert.equal(agent.restrictionLifts, 1);
    const saved = JSON.parse(readFileSync(join(dir, 'metrics.json'), 'utf8'));
    assert.equal(saved.turns.length, 2);
    assert.equal(saved.turns[0].cutoffTriggered, true);
    assert.equal(saved.turns[0].forcedFinal, false);
    assert.equal(saved.turns[1].forcedFinal, true);
    assert.equal(saved.turns[1].finalOutcome, 'answered');
    assert.equal(saved.totals.forcedFinals, 1);
    assert.equal(saved.totals.finalAnswers, 1);
    await ctx.dispose();
    assert.deepEqual(ctx.logger.warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('user /think now cancels an active turn and /think off disables automatic guards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-commands');
    ctx.agents.get = id => (id === 's-commands' ? agent : undefined);
    apply(ctx, { budgetEnabled: true, detector: { enabled: false }, metricsDir: dir, hardSteps: 4, softSteps: 2 });
    const handler = ctx.commands.definitions.get('think').handler;

    const idle = await handler({ agent, rawInput: 'now' });
    assert.equal(idle.kind, 'error');
    assert.equal(agent.cancelCalls.length, 0);

    startTurn(ctx, agent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(ctx, agent, 1, 1);
    step(ctx, agent, 1, 2);
    assert.equal(guard(ctx, agent, 'grep', { pattern: 'x' }), undefined);
    const status = await handler({ agent, rawInput: 'status' });
    assert.equal(status.kind, 'success');
    assert.match(status.text, /步骤 2\/4/);

    const off = await handler({ agent, rawInput: 'off' });
    assert.equal(off.kind, 'success');
    for (let i = 3; i <= 10; i += 1) step(ctx, agent, 1, i);
    assert.equal(guard(ctx, agent, 'grep', { pattern: 'x' }), undefined);

    const now = await handler({ agent, rawInput: 'now' });
    assert.equal(now.kind, 'success');
    assert.equal(agent.cancelCalls.length, 1);
    assert.deepEqual(agent.cancelCalls[0], { kind: 'hook', reason: 'think-brake: user-now' });
    assert.equal(agent.followups.length, 1);
    assert.match(agent.followups[0].content[0].text, /final-answer only/);
    const again = await handler({ agent, rawInput: 'now' });
    assert.equal(again.kind, 'error');
    assert.equal(agent.cancelCalls.length, 1);
    endTurn(ctx, agent, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: user-now' } });
    const alias = ctx.commands.definitions.get('stop-thinking');
    assert.equal(alias.recordInput, false);
    await ctx.dispose();
    assert.equal(existsSync(join(dir, 'metrics.json')), true);
    assert.deepEqual(ctx.logger.warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real timers enforce request timeout, then the forced-final deadline without a second followup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-timers');
    ctx.agents.get = id => (id === 's-timers' ? agent : undefined);
    ctx._handlers = new Map();
    const originalOn = ctx.on;
    ctx.on = (type, callback) => {
      if (!ctx._handlers.has(type)) ctx._handlers.set(type, []);
      ctx._handlers.get(type).push(callback);
      return originalOn(type, callback);
    };
    apply(ctx, { budgetEnabled: true, detector: { enabled: false }, metricsDir: dir, requestTimeoutMs: 25, finalTimeoutMs: 35, softTurnMs: 0, hardTurnMs: 5000 });
    const handler = ctx.commands.definitions.get('think').handler;

    startTurn(ctx, agent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(ctx, agent, 1, 1);
    frame(ctx, agent, { type: 'start', attemptId: 'slow-request', revision: 0, turn: 1, step: 1 });
    await wait(55);
    assert.equal(agent.cancelCalls.length, 1);
    assert.deepEqual(agent.cancelCalls[0], { kind: 'hook', reason: 'think-brake: request-timeout' });
    assert.equal(agent.followups.length, 1);
    endTurn(ctx, agent, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: request-timeout' } });

    startTurn(ctx, agent, 2);
    step(ctx, agent, 2, 1);
    await wait(70);
    assert.equal(agent.cancelCalls.length, 2);
    assert.deepEqual(agent.cancelCalls[1], { kind: 'hook', reason: 'think-brake: final-timeout' });
    assert.equal(agent.followups.length, 1);
    endTurn(ctx, agent, 2, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: final-timeout' } });
    const saved = JSON.parse(readFileSync(join(dir, 'metrics.json'), 'utf8'));
    assert.equal(saved.turns[1].finalOutcome, 'timeout');
    assert.equal(saved.totals.finalAnswers, 0);

    const off = await handler({ agent, rawInput: 'off' });
    assert.equal(off.kind, 'success');
    endTurn(ctx, agent, 3);
    await ctx.dispose();
    assert.deepEqual(ctx.logger.warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guard and hooks fail open when internal state throws, and agent disposal cleans timers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-dispose');
    ctx.agents.get = id => (id === 's-dispose' ? agent : undefined);
    apply(ctx, { budgetEnabled: true, detector: { enabled: false }, metricsDir: dir });
    startTurn(ctx, agent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(ctx, agent, 1, 1);

    const throwingExec = { agent, name: 'grep' };
    Object.defineProperty(throwingExec, 'arguments', {
      get() { throw new Error('synthetic guard failure'); },
    });
    assert.equal(ctx.guards[0](throwingExec), undefined);
    assert.equal(ctx.logger.warnings.length, 1);
    assert.match(ctx.logger.warnings[0], /guard failed open/);

    ctx.emitSync('agent/disposed', { agent });
    assert.equal(ctx.sections[0].definition.text(), '');
    const saved = JSON.parse(readFileSync(join(dir, 'metrics.json'), 'utf8'));
    assert.equal(saved.turns.at(-1).incomplete, true);
    assert.equal(saved.turns.at(-1).outcome, 'disposed');
    await ctx.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('default auto detects degenerate output, cancels it, withdraws tools and queues one recovery answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-degenerate-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-degenerate');
    ctx.agents.list = () => [agent];
    ctx.agents.get = id => (id === 's-degenerate' ? agent : undefined);
    apply(ctx, { metricsDir: dir });
    const section = ctx.sections[0].definition;

    startTurn(ctx, agent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(ctx, agent, 1, 1);
    frame(ctx, agent, { type: 'start', attemptId: 'deg-1', revision: 0, turn: 1, step: 1 });
    for (let i = 0; i < 8; i += 1) {
      frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: 'I should inspect every possibility before answering. '.repeat(10) } });
      if (agent.cancelCalls.length > 0) break;
    }
    assert.equal(agent.cancelCalls.length, 1);
    assert.deepEqual(agent.cancelCalls[0], { kind: 'hook', reason: 'think-brake: degeneration-repetition' });
    assert.equal(agent.followups.length, 1);
    const notice = agent.followups[0].content[0].text;
    assert.match(notice, /previous generation was interrupted/);
    assert.match(notice, /kept repeating the same content/);
    assert.match(notice, /Do not repeat/);
    assert.equal(section.text(), '');
    assert.equal(guard(ctx, agent, 'write_file', { path: 'a', content: 'b' }).info.code, 'THINK_BRAKE_FINAL_ONLY');

    frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: 'more repetition '.repeat(20) } });
    assert.equal(agent.cancelCalls.length, 1);
    assert.equal(agent.followups.length, 1);
    endTurn(ctx, agent, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: degeneration-repetition' } });

    startTurn(ctx, agent, 2);
    assert.match(section.text(), /degenerate output detected/);
    assert.deepEqual(agent.restrictions, [{ allow: [] }]);
    const request = ctx._handlers.get('agent/request')[0];
    const capped = await request({ agent, turn: 2, step: 1 }, async () => ({ provider: 'mock', model: 'mock-model', maxTokens: 8000 }));
    assert.equal(capped.maxTokens, 4096);
    assert.equal(guard(ctx, agent, 'bash', { command: 'echo hi' }).info.code, 'THINK_BRAKE_FINAL_ONLY');

    frame(ctx, agent, { type: 'start', attemptId: 'deg-2', revision: 0, turn: 2, step: 1 });
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'text-delta', index: 1, text: '\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n' } });
    assert.equal(agent.cancelCalls.length, 1, 'normal recovery text is not cut');
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'text-delta', index: 1, text: '已确认：普通回答会完整输出。' } });
    endTurn(ctx, agent, 2);

    assert.equal(section.text(), '');
    assert.equal(agent.restrictionLifts, 1);
    const saved = JSON.parse(readFileSync(join(dir, 'metrics.json'), 'utf8'));
    assert.equal(saved.turns.length, 2);
    assert.equal(saved.turns[0].cutoffReason, 'degeneration-repetition');
    assert.equal(saved.turns[0].degenerationTriggered, true);
    assert.equal(saved.turns[0].forcedFinal, false);
    assert.equal(saved.turns[1].forcedFinal, true);
    assert.equal(saved.turns[1].finalOutcome, 'answered');
    assert.equal(saved.turns[1].recoveryAttempt, 1);
    assert.equal(saved.totals.degenerationHits, 1);
    await ctx.dispose();
    assert.deepEqual(ctx.logger.warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a degenerate recovery turn never lets its old final deadline cancel the next recovery notice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-recovery-deadline');
    agent.inbox = [];
    const enqueue = agent.followup;
    agent.followup = message => {
      agent.inbox.push(message);
      enqueue(message);
    };
    agent.cancel = cause => {
      agent.cancelCalls.push(cause);
      agent.inbox = [];
    };
    ctx.agents.get = id => (id === 's-recovery-deadline' ? agent : undefined);
    apply(ctx, { metricsDir: dir, finalTimeoutMs: 35 });
    const repeated = 'I should inspect every possibility before answering. '.repeat(50);

    startTurn(ctx, agent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(ctx, agent, 1, 1);
    frame(ctx, agent, { type: 'start', attemptId: 'r1', turn: 1, step: 1 });
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: repeated } });
    assert.equal(agent.cancelCalls.length, 1);
    assert.equal(agent.inbox.length, 1, 'first recovery notice queued');
    endTurn(ctx, agent, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: degeneration-repetition' } });

    agent.inbox.length = 0;
    startTurn(ctx, agent, 2);
    step(ctx, agent, 2, 1);
    frame(ctx, agent, { type: 'start', attemptId: 'r2', turn: 2, step: 1 });
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'text-delta', text: repeated } });
    assert.equal(agent.cancelCalls.length, 2, 'recovery turn degenerates and is cancelled');
    assert.equal(agent.followups.length, 2, 'second recovery notice queued');
    assert.equal(agent.inbox.length, 1, 'second recovery notice is pending');
    await wait(75);
    assert.equal(agent.cancelCalls.length, 2, 'stale deadline must not cancel again');
    assert.equal(agent.inbox.length, 1, 'stale deadline must not clear the queued recovery notice');
    endTurn(ctx, agent, 2, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: degeneration-repetition' } });
    await wait(30);
    assert.equal(agent.cancelCalls.length, 2);
    assert.equal(agent.inbox.length, 1);
    assert.equal(ctx.logger.warnings.length, 0);
    await ctx.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('switching a latched remind turn to auto through the command cancels and queues one recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-remind-auto');
    ctx.agents.get = id => (id === 's-remind-auto' ? agent : undefined);
    apply(ctx, { metricsDir: dir, mode: 'remind' });
    const handler = ctx.commands.definitions.get('think').handler;
    const repeated = 'I should inspect every possibility before answering. '.repeat(50);

    startTurn(ctx, agent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(ctx, agent, 1, 1);
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: repeated } });
    assert.equal(agent.cancelCalls.length, 0);
    assert.equal(agent.followups.length, 0);
    const switched = await handler({ agent, rawInput: 'auto' });
    assert.equal(switched.kind, 'success');
    assert.equal(agent.cancelCalls.length, 1);
    assert.deepEqual(agent.cancelCalls[0], { kind: 'hook', reason: 'think-brake: degeneration-repetition' });
    assert.equal(agent.followups.length, 1);
    assert.match(agent.followups[0].content[0].text, /kept repeating the same content/);
    const repeatedCommand = await handler({ agent, rawInput: 'auto' });
    assert.equal(repeatedCommand.kind, 'success');
    assert.equal(agent.cancelCalls.length, 1);
    assert.equal(agent.followups.length, 1);
    assert.equal(ctx.logger.warnings.length, 0);
    await ctx.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('budget and degeneration steering effects are injected immediately while the turn is still active', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const budgetCtx = makeHarness();
    const budgetAgent = makeAgent(budgetCtx, 's-immediate-budget');
    budgetCtx.agents.get = id => (id === 's-immediate-budget' ? budgetAgent : undefined);
    apply(budgetCtx, { budgetEnabled: true, detector: { enabled: false }, injectSteeringMessages: true, logLevel: 'debug', metricsDir: join(dir, 'budget') });
    startTurn(budgetCtx, budgetAgent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(budgetCtx, budgetAgent, 1, 1);
    frame(budgetCtx, budgetAgent, { type: 'start', attemptId: 'budget-1', turn: 1, step: 1 });
    for (let i = 0; i < 5; i += 1) {
      frame(budgetCtx, budgetAgent, { type: 'chunk', turn: 1, step: 1, chunk: { type: 'reasoning-delta', text: '思'.repeat(1000) } });
    }
    assert.equal(budgetAgent.injected.length, 1, 'soft-budget steering is visible on the triggering frame');
    assert.match(budgetAgent.injected[0].content[0].text, /soft budget reached/);
    endTurn(budgetCtx, budgetAgent, 1);
    assert.equal(budgetAgent.injected.length, 1, 'closing the turn must not deliver a delayed notice');
    await budgetCtx.dispose();
    const budgetEvents = readFileSync(join(dir, 'budget', 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(budgetEvents.find(entry => entry.event === 'steering/flushed')?.count, 1);
    assert.equal(budgetEvents.find(entry => entry.event === 'steering/injected')?.sessionId, 's-immediate-budget');

    const remindCtx = makeHarness();
    const remindAgent = makeAgent(remindCtx, 's-immediate-remind');
    remindCtx.agents.get = id => (id === 's-immediate-remind' ? remindAgent : undefined);
    apply(remindCtx, { mode: 'remind', injectSteeringMessages: true, logLevel: 'debug', metricsDir: join(dir, 'remind') });
    startTurn(remindCtx, remindAgent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(remindCtx, remindAgent, 1, 1);
    frame(remindCtx, remindAgent, { type: 'chunk', turn: 1, step: 1, chunk: { type: 'reasoning-delta', text: 'I should inspect every possibility before answering. '.repeat(50) } });
    assert.equal(remindAgent.injected.length, 1, 'remind steering is visible on the detection frame');
    assert.match(remindAgent.injected[0].content[0].text, /degenerate output detected/);
    assert.equal(remindAgent.cancelCalls.length, 0);
    endTurn(remindCtx, remindAgent, 1);
    assert.equal(remindAgent.injected.length, 1);
    await remindCtx.dispose();
    const remindEvents = readFileSync(join(dir, 'remind', 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(remindEvents.find(entry => entry.event === 'steering/flushed')?.turn, 1);
    assert.equal(remindEvents.find(entry => entry.event === 'steering/injected')?.sessionId, 's-immediate-remind');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('visible stop markers cut but the same stop words in reasoning allow tool calls to continue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const reasoningCtx = makeHarness();
    const reasoningAgent = makeAgent(reasoningCtx, 's-reasoning-markers');
    reasoningCtx.agents.get = id => (id === 's-reasoning-markers' ? reasoningAgent : undefined);
    apply(reasoningCtx, { metricsDir: dir });
    startTurn(reasoningCtx, reasoningAgent, 1, '请核对终止词检测并修改对应实现。'.repeat(5));
    step(reasoningCtx, reasoningAgent, 1, 1);
    frame(reasoningCtx, reasoningAgent, { type: 'start', attemptId: 'dev-1', turn: 1, step: 1 });
    const continuation = Array.from({ length: 5 }, (_, i) => `Next step ${i}: edit the validator variant ${String.fromCharCode(0x4e00 + i * 733)} and rerun the focused regression suite in directory ${i * 19}.`).join(' ');
    const development = `I will compare the final branches.\nfinal\n${continuation}`;
    frame(reasoningCtx, reasoningAgent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: development } });
    assert.equal(reasoningAgent.cancelCalls.length, 0);
    assert.equal(reasoningAgent.followups.length, 0);
    const edit = guard(reasoningCtx, reasoningAgent, 'str_replace_editor', { command: 'str_replace', path: 'a.js', old_str: 'x', new_str: 'y' });
    assert.equal(edit, undefined, 'normal edit tool stays available after reasoning cites final');
    assert.equal(reasoningCtx.guards[0]({ agent: reasoningAgent, name: 'run_code', arguments: { code: 'x' }, callId: 'ptc-check' }), undefined);
    await reasoningCtx.dispose();

    const visibleCtx = makeHarness();
    const visibleAgent = makeAgent(visibleCtx, 's-visible-markers');
    visibleCtx.agents.get = id => (id === 's-visible-markers' ? visibleAgent : undefined);
    apply(visibleCtx, { metricsDir: join(dir, 'visible') });
    startTurn(visibleCtx, visibleAgent, 1, '请核对终止词检测并修改对应实现。'.repeat(5));
    step(visibleCtx, visibleAgent, 1, 1);
    frame(visibleCtx, visibleAgent, { type: 'chunk', chunk: { type: 'text-delta', text: development } });
    assert.equal(visibleAgent.cancelCalls.length, 1);
    assert.equal(visibleAgent.followups.length, 1);
    const denied = guard(visibleCtx, visibleAgent, 'edit', { path: 'a.js' });
    assert.equal(denied.info.code, 'THINK_BRAKE_FINAL_ONLY');
    await visibleCtx.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('structured operational log captures a full recovery chain without leaking prompt or model text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-audit-log');
    ctx.agents.get = id => (id === 's-audit-log' ? agent : undefined);
    const logDir = join(dir, 'logs');
    apply(ctx, { metricsDir: dir, logDir, logLevel: 'debug', logMaxBytes: 512 * 1024, logMaxFiles: 2 });
    const promptSecret = 'PRIVATE-PROMPT-MARKER';
    const outputSecret = 'SENSITIVE-MODEL-OUTPUT';
    const commandSecret = 'PRIVATE-COMMAND-SUFFIX';
    startTurn(ctx, agent, 1, `${promptSecret} 请说明一下日常生活中的一些现象，并给出你的看法。`.repeat(3));
    step(ctx, agent, 1, 1);
    frame(ctx, agent, { type: 'start', attemptId: 'audit-1', turn: 1, step: 1 });
    const rejectedCommand = await ctx.commands.definitions.get('think').handler({ agent, rawInput: `${commandSecret} extra` });
    assert.equal(rejectedCommand.kind, 'error');
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: `${outputSecret} should inspect every possibility before answering. `.repeat(20) } });
    assert.equal(agent.cancelCalls.length, 1);
    endTurn(ctx, agent, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: degeneration-repetition' } });
    startTurn(ctx, agent, 2);
    step(ctx, agent, 2, 1);
    frame(ctx, agent, { type: 'start', attemptId: 'audit-2', turn: 2, step: 1 });
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'text-delta', text: `${outputSecret} concise recovered answer` } });
    endTurn(ctx, agent, 2);
    await ctx.dispose();

    const path = join(logDir, 'events.jsonl');
    assert.equal(existsSync(path), true);
    const raw = readFileSync(path, 'utf8');
    assert.equal(raw.includes(promptSecret), false, 'prompt text is never logged');
    assert.equal(raw.includes(outputSecret), false, 'model output text is never logged');
    assert.equal(raw.includes(commandSecret), false, 'unrecognized command arguments are never logged');
    const entries = raw.trim().split('\n').map(line => JSON.parse(line));
    assert.ok(entries.every((entry, index) => entry.seq === index + 1 && typeof entry.ts === 'string' && typeof entry.event === 'string'));
    const names = new Set(entries.map(entry => entry.event));
    for (const required of ['plugin/loaded', 'turn/started', 'stream/frame', 'degeneration/detected', 'forced-final/began', 'cancel/requested', 'followup/queued', 'timer/armed', 'restriction/applied', 'metrics/persisted', 'turn/closed', 'plugin/disposing']) {
      assert.equal(names.has(required), true, `missing ${required}`);
    }
    const detected = entries.find(entry => entry.event === 'degeneration/detected');
    assert.equal(detected.sessionId, 's-audit-log');
    assert.equal(detected.turn, 1);
    assert.equal(detected.channel, 'reasoning');
    assert.equal(detected.reason, 'degeneration-repetition');

    const commandEntry = entries.find(entry => entry.event === 'command/completed');
    assert.equal(commandEntry.verb, 'other', 'unknown command tokens are replaced with a fixed label');
    assert.equal(commandEntry.ok, false);
    const detectedFrame = entries.find(entry => entry.event === 'stream/frame' && entry.detectorHit === true);
    assert.equal(detectedFrame.sessionId, 's-audit-log');
    assert.equal(detectedFrame.turn, 1);
    assert.equal(detectedFrame.forceFinal, true);
    assert.equal(detectedFrame.forceFinalReason, 'degeneration-repetition');
    const recoveredFrame = entries.find(entry => entry.event === 'stream/frame' && entry.turn === 2 && entry.chunkType === 'text-delta');
    assert.equal(recoveredFrame.detectorHit, false);
    assert.equal(recoveredFrame.forceFinal, false);
    const loaded = entries.find(entry => entry.event === 'plugin/loaded');
    assert.equal(loaded.version, '0.5.1');
    assert.equal(loaded.detector.repeatCoverageMinOccurrences, 3);
    assert.equal(loaded.detector.maxRecoveryAttempts, 2);
    assert.equal(loaded.recovery.finalMaxTokens, 4096);
    assert.equal(loaded.logging.level, 'debug');
    assert.equal(loaded.logging.maxFiles, 2);
    assert.ok(loaded.tools.readOnly > 0);
    assert.equal(loaded.sessionId, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unwritable structured log location is fail-open and does not prevent recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const blocker = join(dir, 'blocked-log-path');
    writeFileSync(blocker, 'not a directory');
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-log-failure');
    ctx.agents.get = id => (id === 's-log-failure' ? agent : undefined);
    apply(ctx, { metricsDir: join(dir, 'metrics'), logDir: blocker });
    startTurn(ctx, agent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(ctx, agent, 1, 1);
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'I should inspect every possibility before answering. '.repeat(50) } });
    assert.equal(agent.cancelCalls.length, 1);
    assert.equal(agent.followups.length, 1);
    assert.equal(ctx.logger.warnings.length, 1, 'repeated log failures are warned once within the throttle window');
    assert.match(ctx.logger.warnings[0], /could not write structured log/);
    endTurn(ctx, agent, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: degeneration-repetition' } });
    await ctx.dispose();
    const metrics = JSON.parse(readFileSync(join(dir, 'metrics', 'metrics.json'), 'utf8'));
    assert.equal(metrics.turns[0].degenerationTriggered, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const LEXICAL_LOOP = 'We should inspect every possibility before answering and verify the result carefully. ';
const LEXICAL_VARIANT = Array.from({ length: 6 }, (_, index) => LEXICAL_LOOP
  .replace('We should', index % 2 === 0 ? 'We should' : 'we SHOULD')
  .replace('every', index % 2 === 0 ? 'every' : 'EVERY')
  .replace('.', ['.', '!', '?', ';', ',', '.'][index])).join('  ');

test('token N-gram shadow mode records bounded calibration logs and metrics without cancelling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-token-shadow-live');
    ctx.agents.get = id => (id === 's-token-shadow-live' ? agent : undefined);
    apply(ctx, {
      detector: { enabled: false },
      tokenNgram: { enabled: true, mode: 'shadow' },
      metricsDir: dir,
      logLevel: 'debug',
    });
    startTurn(ctx, agent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(ctx, agent, 1, 1);
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: LEXICAL_VARIANT } });
    assert.equal(agent.cancelCalls.length, 0, 'shadow calibration never cancels');
    assert.equal(agent.followups.length, 0);
    assert.equal(agent.restrictions.length, 0);
    endTurn(ctx, agent, 1);
    await ctx.dispose();

    const metrics = JSON.parse(readFileSync(join(dir, 'metrics.json'), 'utf8'));
    const row = metrics.turns[0];
    assert.equal(row.degenerationTriggered, false);
    assert.equal(row.forcedFinal, false);
    assert.equal(row.tokenNgram.enabled, true);
    assert.equal(row.tokenNgram.mode, 'shadow');
    assert.equal(row.tokenNgram.tokenizer, 'lexical-v1');
    assert.equal(row.tokenNgram.totalTokens, 72);
    assert.equal(row.tokenNgram.wouldTriggerChecks > 0, true);
    assert.equal(row.tokenNgram.maxRepeatedRatio >= 0.65, true);
    assert.equal(row.tokenNgram.maxLongestRepeatedTokens >= 48, true);
    assert.equal(metrics.totals.degenerationHits, 0);
    assert.equal(metrics.totals.forcedFinals, 0);
    assert.equal(metrics.totals.softHits, 0);
    assert.equal(metrics.totals.hardHits, 0);
    assert.equal(metrics.totals.estimatedSavedSteps, 0);

    const raw = readFileSync(join(dir, 'events.jsonl'), 'utf8');
    const entries = raw.trim().split('\n').map(line => JSON.parse(line));
    const loaded = entries.find(entry => entry.event === 'plugin/loaded');
    assert.equal(loaded.tokenNgram.enabled, true);
    assert.equal(loaded.tokenNgram.mode, 'shadow');
    assert.equal(loaded.tokenNgram.tokenizer, 'lexical-v1');
    assert.equal(loaded.tokenNgram.channels[0], 'reasoning');
    assert.equal(loaded.tokenNgram.minRepeatedTokens, 48);
    const features = entries.filter(entry => entry.event === 'token-ngram/features');
    assert.equal(features.length > 0, true);
    assert.equal(features.at(-1).channel, 'reasoning');
    assert.equal(typeof features.at(-1).repeatedRatio, 'number');
    assert.equal(typeof features.at(-1).seenTokens, 'number');
    const warned = entries.find(entry => entry.event === 'token-ngram/would-trigger');
    assert.equal(warned.enforced, false);
    assert.equal(warned.late, false);
    assert.equal(warned.ngramMode, 'shadow');
    assert.equal(warned.operatingMode, 'auto');
    assert.equal(warned.wouldTrigger, true);
    assert.equal(warned.repeatedRatio >= 0.65, true);
    assert.equal(warned.channel, 'reasoning');
    assert.equal(entries.some(entry => entry.event === 'degeneration/detected'), false);
    assert.equal(entries.some(entry => entry.event === 'cancel/requested'), false);
    assert.equal(entries.some(entry => entry.event === 'followup/queued'), false);
    assert.equal(raw.includes('possibility'), false, 'feature logs contain counts, never token text');
    assert.equal(raw.includes('carefully'), false, 'feature logs contain counts, never token text');
    const closed = entries.find(entry => entry.event === 'turn/closed');
    assert.equal(closed.tokenNgram.mode, 'shadow');
    assert.equal(closed.tokenNgram.wouldTriggerChecks > 0, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit token N-gram enforcement cancels, queues bounded recovery and retains hard tool guards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-token-enforce-live');
    ctx.agents.get = id => (id === 's-token-enforce-live' ? agent : undefined);
    apply(ctx, {
      detector: { enabled: false },
      tokenNgram: { enabled: true, mode: 'enforce' },
      metricsDir: join(dir, 'enforce'),
      logLevel: 'debug',
    });
    startTurn(ctx, agent, 1, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
    step(ctx, agent, 1, 1);
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: LEXICAL_VARIANT } });
    assert.equal(agent.cancelCalls.length, 1);
    assert.deepEqual(agent.cancelCalls[0], { kind: 'hook', reason: 'think-brake: degeneration-token-ngram' });
    assert.equal(agent.followups.length, 1);
    assert.match(agent.followups[0].content[0].text, /lexical token sequence kept repeating/);
    endTurn(ctx, agent, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: degeneration-token-ngram' } });

    startTurn(ctx, agent, 2);
    assert.equal(agent.restrictions.length >= 1, true);
    assert.deepEqual(agent.restrictions[0], { allow: [] });
    step(ctx, agent, 2, 1);
    const denied = guard(ctx, agent, 'str_replace_editor', { command: 'str_replace', path: 'a.js', old_str: 'x', new_str: 'y' });
    assert.equal(denied.info.code, 'THINK_BRAKE_FINAL_ONLY');
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'text-delta', text: 'Recovered concise answer using the verified evidence.' } });
    endTurn(ctx, agent, 2);
    await ctx.dispose();

    const metrics = JSON.parse(readFileSync(join(dir, 'enforce', 'metrics.json'), 'utf8'));
    assert.equal(metrics.turns.length, 2);
    assert.equal(metrics.turns[0].degenerationTriggered, true);
    assert.equal(metrics.turns[0].degenerationReason, 'degeneration-token-ngram');
    assert.equal(metrics.turns[0].forcedFinal, false);
    assert.equal(metrics.turns[0].tokenNgram.wouldTriggerChecks > 0, true);
    assert.equal(metrics.turns[1].forcedFinal, true);
    assert.equal(metrics.turns[1].recoveryAttempt, 1);
    assert.equal(metrics.turns[1].finalOutcome, 'answered');
    assert.equal(metrics.totals.degenerationHits, 1);
    assert.equal(metrics.totals.forcedFinals, 1);
    assert.equal(metrics.totals.finalAnswers, 1);
    assert.equal(metrics.totals.softHits, 0);
    assert.equal(metrics.totals.hardHits, 0);
    assert.equal(metrics.totals.estimatedSavedSteps, 0);

    const entries = readFileSync(join(dir, 'enforce', 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const warned = entries.find(entry => entry.event === 'token-ngram/would-trigger');
    assert.equal(warned.enforced, true);
    assert.equal(warned.ngramMode, 'enforce');
    assert.equal(entries.find(entry => entry.event === 'cancel/requested')?.reason, 'degeneration-token-ngram');
    const detected = entries.find(entry => entry.event === 'degeneration/detected');
    assert.equal(detected.source, 'token-ngram');
    assert.equal(detected.metrics.kind, 'lexical-token-ngram');
    assert.equal(entries.some(entry => entry.event === 'tool/decision' && entry.allowed === false && entry.code === 'THINK_BRAKE_FINAL_ONLY'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a natural-language resume message cancels a token N-gram remind latch through real session-event wiring', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-index-'));
  try {
    const ctx = makeHarness();
    const agent = makeAgent(ctx, 's-token-natural-live');
    ctx.agents.get = id => (id === 's-token-natural-live' ? agent : undefined);
    apply(ctx, {
      mode: 'remind',
      detector: { enabled: false },
      tokenNgram: { enabled: true, mode: 'enforce' },
      metricsDir: join(dir, 'natural'),
      logLevel: 'debug',
    });
    const initialPrompt = '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5);
    startTurn(ctx, agent, 1, initialPrompt);
    step(ctx, agent, 1, 1);
    frame(ctx, agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: LEXICAL_VARIANT } });
    assert.equal(agent.cancelCalls.length, 0, 'remind mode first records the token N-gram hit without cancelling');
    assert.equal(agent.followups.length, 0);
    ctx.emitSync('session/event', sessionOf(agent), { type: 'user/message', data: human('恢复刹车') });
    assert.equal(agent.cancelCalls.length, 1);
    assert.deepEqual(agent.cancelCalls[0], { kind: 'hook', reason: 'think-brake: degeneration-token-ngram' });
    assert.equal(agent.followups.length, 1);
    assert.match(agent.followups[0].content[0].text, /lexical token sequence kept repeating/);
    endTurn(ctx, agent, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: degeneration-token-ngram' } });
    await ctx.dispose();

    const entries = readFileSync(join(dir, 'natural', 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const warned = entries.find(entry => entry.event === 'token-ngram/would-trigger');
    assert.equal(warned.enforced, false, 'the initial remind-mode detection only warned');
    assert.equal(warned.operatingMode, 'remind');
    assert.equal(entries.find(entry => entry.event === 'mode/changed' && entry.mode === 'auto')?.schedulesForceFinal, true);
    assert.equal(entries.find(entry => entry.event === 'prompt/classified').promptChars, initialPrompt.length);
    assert.equal(entries.filter(entry => entry.event === 'prompt/classified').length, 1, 'the command phrase is not reclassified as the user task');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
