import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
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
