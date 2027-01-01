import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrakeEngine, buildFinalFollowupMessage } from '../engine.js';
import { normalizeConfig } from '../config.js';
import { MetricsStore } from '../metrics.js';

const T0 = 1_000_000;
const NORMAL_PROMPT = '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5);
const COMPLEX_PROMPT = '请修复这个报错并分析原因';
const SHORT_PROMPT = '你好';

const human = (text, id = 'user-1') => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
});

function makeEngine(overrides = {}) {
  return new BrakeEngine({ budgetEnabled: true, detector: { enabled: false }, ...overrides });
}

function beginTurn(engine, agent, prompt = NORMAL_PROMPT, now = T0, turn = 1) {
  engine.onSessionEvent(agent, { type: 'turn/start', data: { turn } }, now);
  engine.onSessionEvent(agent, { type: 'user/message', data: human(prompt) }, now);
}

function addSteps(engine, agent, count, now = T0, turn = 1, start = 1) {
  for (let i = 0; i < count; i += 1) {
    engine.onSessionEvent(agent, { type: 'step/start', data: { turn, step: start + i } }, now);
  }
}

function callTool(engine, agent, name, args = {}, { now = T0, token, callId } = {}) {
  return engine.guardTool(agent, {
    agent,
    name,
    arguments: args,
    token: token ?? Symbol('call-token'),
    callId: callId ?? `call-${Math.random()}`,
  }, now);
}

function closeTurn(engine, agent, now = T0, turn = 1, reason = { kind: 'completed' }) {
  engine.onSessionEvent(agent, { type: 'turn/end', data: { turn, reason } }, now);
}

test('normalizes defaults and rejects invalid budget configuration', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.mode, 'auto');
  assert.equal(cfg.budgetEnabled, false);
  assert.equal(cfg.detector.enabled, true);
  assert.equal(cfg.detector.repeatMaxUniqueRatio, 0.38);
  assert.ok(cfg.detector.stopMarkers.has('stopped'));
  assert.ok(cfg.detector.stopMarkers.has('final'));
  assert.equal(cfg.softSteps, 12);
  assert.equal(cfg.hardSteps, 24);
  assert.equal(cfg.reasoningCharBudget, 9000);
  assert.equal(cfg.repeatAllowance, 2);
  assert.ok(cfg.readOnlyTools.has('grep'));
  assert.ok(cfg.writeTools.has('edit'));
  assert.ok(cfg.shellTools.has('bash'));

  assert.throws(() => normalizeConfig({ softSteps: 24, hardSteps: 24 }), /softSteps must be smaller/);
  assert.throws(() => normalizeConfig({ mode: 'turbo' }), /mode/);
  assert.throws(() => normalizeConfig({ finalMaxTokens: 1.5 }), /positive integer/);
  assert.throws(() => normalizeConfig({ readOnlyTools: [] }), /must not be empty/);
  assert.throws(() => normalizeConfig({ metricsDir: 42 }), /must be a string/);
});

test('classifies short, normal and complex prompts into distinct effective limits', () => {
  const engine = makeEngine();
  const agent = { session: { id: 's-tier' } };

  beginTurn(engine, agent, SHORT_PROMPT);
  let turn = engine.getTurn(agent);
  assert.equal(turn.tier, 'short');
  assert.equal(turn.hasComplexTrait, false);
  assert.deepEqual(
    pick(engine.effectiveLimits(turn), ['softSteps', 'hardSteps', 'softToolCalls', 'hardToolCalls', 'hardReasoningChars']),
    { softSteps: 6, hardSteps: 12, softToolCalls: 10, hardToolCalls: 22, hardReasoningChars: 4500 },
  );
  closeTurn(engine, agent);

  beginTurn(engine, agent, NORMAL_PROMPT, T0, 2);
  turn = engine.getTurn(agent);
  assert.equal(turn.tier, 'normal');
  assert.deepEqual(
    pick(engine.effectiveLimits(turn), ['softSteps', 'hardSteps', 'softToolCalls', 'hardToolCalls', 'hardReasoningChars', 'softReasoningChars']),
    { softSteps: 12, hardSteps: 24, softToolCalls: 20, hardToolCalls: 44, hardReasoningChars: 9000, softReasoningChars: 4500 },
  );
  closeTurn(engine, agent, T0, 2);

  beginTurn(engine, agent, COMPLEX_PROMPT, T0, 3);
  turn = engine.getTurn(agent);
  assert.equal(turn.tier, 'complex');
  assert.equal(turn.hasComplexTrait, true);
  assert.deepEqual(
    pick(engine.effectiveLimits(turn), ['softSteps', 'hardSteps', 'softToolCalls', 'hardToolCalls', 'hardReasoningChars', 'softReasoningChars', 'softTurnMs', 'hardTurnMs']),
    { softSteps: 30, hardSteps: 60, softToolCalls: 50, hardToolCalls: 110, hardReasoningChars: 22500, softReasoningChars: 11250, softTurnMs: 750000, hardTurnMs: 1500000 },
  );
  closeTurn(engine, agent, T0, 3);
  assert.equal(engine.history.length, 3);
});

test('natural-language stop, resume and reminder commands switch only the session mode', () => {
  const engine = makeEngine();
  const a = { session: { id: 's-mode-a' } };
  const b = { session: { id: 's-mode-b' } };
  beginTurn(engine, a, '别压了');
  assert.equal(engine.modeOf(a), 'off');
  assert.equal(engine.modeOf(b), 'auto');

  closeTurn(engine, a);
  beginTurn(engine, a, '恢复压制', T0, 2);
  assert.equal(engine.modeOf(a), 'auto');

  const off = engine.parseCommand(a, 'off', T0);
  assert.equal(off.ok, true);
  assert.equal(engine.modeOf(a), 'off');
  const remind = engine.parseCommand(a, 'remind', T0);
  assert.equal(remind.ok, true);
  assert.equal(engine.modeOf(a), 'remind');
  engine.parseCommand(a, 'on', T0);
  assert.equal(engine.modeOf(a), 'auto');
  assert.match(engine.parseCommand(a, 'status', T0).text, /自动/);
});

test('soft and hard step thresholds steer progressively without exceeding the steering cap', () => {
  const engine = makeEngine({ injectSteeringMessages: true });
  const agent = { session: { id: 's-step-steer' } };
  beginTurn(engine, agent);

  addSteps(engine, agent, 11);
  let turn = engine.getTurn(agent);
  assert.equal(turn.level, 0);
  assert.equal(turn.softHits, 0);
  assert.equal(turn.activeSteerText, '');
  assert.deepEqual(engine.drainingEffects(agent), []);

  addSteps(engine, agent, 1, T0, 1, 12);
  turn = engine.getTurn(agent);
  assert.equal(turn.steps, 12);
  assert.equal(turn.level, 1);
  assert.equal(turn.softHits, 1);
  assert.equal(turn.steersIssued, 1);
  assert.match(turn.activeSteerText, /soft budget reached/);
  assert.equal(engine.drainingEffects(agent).length, 1);

  addSteps(engine, agent, 12, T0, 1, 13);
  turn = engine.getTurn(agent);
  assert.equal(turn.steps, 24);
  assert.equal(turn.level, 2);
  assert.equal(turn.softHits, 1);
  assert.equal(turn.hardHits, 1);
  assert.equal(turn.steersIssued, 2);
  assert.match(turn.activeSteerText, /hard budget reached/);
  assert.equal(engine.drainingEffects(agent)[0].level, 'hard');

  addSteps(engine, agent, 30, T0, 1, 25);
  turn = engine.getTurn(agent);
  assert.equal(turn.steersIssued, 2);
  assert.equal(turn.softHits, 1);
  assert.equal(turn.hardHits, 1);
  assert.deepEqual(engine.drainingEffects(agent), []);

  const capped = makeEngine({ injectSteeringMessages: true, maxSteersPerTurn: 0 });
  const cappedAgent = { session: { id: 's-cap' } };
  beginTurn(capped, cappedAgent);
  addSteps(capped, cappedAgent, 24);
  assert.equal(capped.getTurn(cappedAgent).activeSteerText, '');
  assert.equal(capped.getTurn(cappedAgent).steersIssued, 0);
  assert.deepEqual(capped.drainingEffects(cappedAgent), []);
});

test('read-only tools are blocked only after the hard threshold; soft steering leaves tools untouched', () => {
  const engine = makeEngine();
  const agent = { session: { id: 's-readonly' } };
  beginTurn(engine, agent);
  addSteps(engine, agent, 12);
  assert.equal(engine.getTurn(agent).level, 1);
  assert.equal(callTool(engine, agent, 'grep', { pattern: 'a' }), undefined);
  assert.equal(engine.getTurn(agent).blocks, 0);
  assert.equal(engine.getTurn(agent).toolCalls, 1);

  addSteps(engine, agent, 12, T0, 1, 13);
  assert.equal(engine.getTurn(agent).level, 2);
  for (const name of ['grep', 'read_file', 'web_search', 'glob']) {
    const denial = callTool(engine, agent, name, { pattern: name });
    assert.match(denial.reason, /只读调查工具/);
    assert.deepEqual(denial.info, { name: 'ThinkBrake', code: 'THINK_BRAKE_READONLY' });
  }
  const turn = engine.getTurn(agent);
  assert.equal(turn.blocks, 4);
  assert.equal(turn.readOnlyBlocks, 4);
  assert.equal(turn.blockedByTool.grep, 1);
  assert.equal(turn.toolCalls, 5);
  assert.equal(turn.blockedAttempts.length, 4);
  assert.ok(turn.blockedAttempts.every(item => item.kind === 'readonly'));
});

test('repeated identical calls are blocked from the third attempt onward at hard level only', () => {
  const engine = makeEngine();
  const agent = { session: { id: 's-repeat' } };
  beginTurn(engine, agent);
  const args = { command: 'git status --short' };

  assert.equal(callTool(engine, agent, 'bash', args), undefined);
  assert.equal(callTool(engine, agent, 'bash', args), undefined);
  assert.equal(callTool(engine, agent, 'bash', args), undefined, 'repeat allowance is not enforced before hard');

  addSteps(engine, agent, 24);
  assert.equal(engine.getTurn(agent).level, 2);
  const denied = callTool(engine, agent, 'bash', args);
  assert.match(denied.reason, /同工具、同参数第 4 次/);
  assert.equal(denied.info.code, 'THINK_BRAKE_REPEAT');
  assert.equal(engine.getTurn(agent).repeatBlocks, 1);

  assert.equal(callTool(engine, agent, 'bash', { command: 'git diff' }), undefined, 'different arguments are a different call');
  assert.equal(callTool(engine, agent, 'pwsh', args), undefined, 'same arguments on a different tool are distinct');
  assert.equal(callTool(engine, agent, 'bash', { command: 'git diff' }), undefined);
  const thirdDiff = callTool(engine, agent, 'bash', { command: 'git diff' });
  assert.equal(thirdDiff.info.code, 'THINK_BRAKE_REPEAT');

  const write = callTool(engine, agent, 'write_file', { path: 'a.txt', content: 'x' });
  assert.equal(write, undefined);
  assert.equal(engine.getTurn(agent).tier, 'complex');
});

test('parameter order is canonicalized when detecting identical calls', () => {
  const engine = makeEngine({ softSteps: 1000, hardSteps: 2000, softToolCalls: 1000, hardToolCalls: 2000 });
  const agent = { session: { id: 's-canonical' } };
  beginTurn(engine, agent);
  const first = { b: 2, a: { y: 1, x: 0 } };
  const second = { a: { x: 0, y: 1 }, b: 2 };
  assert.equal(callTool(engine, agent, 'bash', first), undefined);
  assert.equal(callTool(engine, agent, 'bash', second), undefined);
  engine.parseCommand(agent, 'off', T0);
  engine.parseCommand(agent, 'on', T0);
  const turn = engine.getTurn(agent);
  Object.assign(turn, { toolCalls: 2000, level: 2, steps: 2000 });
  const denial = callTool(engine, agent, 'bash', second);
  assert.equal(denial.info.code, 'THINK_BRAKE_REPEAT');
});

test('write tools upgrade a turn to the complex tier and relax stepped budgets', () => {
  const engine = makeEngine();
  const agent = { session: { id: 's-write' } };
  beginTurn(engine, agent);
  addSteps(engine, agent, 24);
  let turn = engine.getTurn(agent);
  assert.equal(turn.tier, 'normal');
  assert.equal(turn.level, 2);

  const denialBeforeWrite = callTool(engine, agent, 'grep', { q: 'thing' });
  assert.equal(denialBeforeWrite.info.code, 'THINK_BRAKE_READONLY');

  assert.equal(callTool(engine, agent, 'write_file', { path: 'x', content: 'y' }), undefined);
  turn = engine.getTurn(agent);
  assert.equal(turn.tier, 'complex');
  assert.equal(turn.writeUsed, true);
  assert.equal(turn.level, 0, 'complex soft step threshold is 30, so pressure relaxes at step 24');
  assert.equal(callTool(engine, agent, 'grep', { q: 'thing' }), undefined, 'read-only checks are allowed again at soft');
  assert.equal(turn.checks, undefined);

  addSteps(engine, agent, 6, T0, 1, 25);
  turn = engine.getTurn(agent);
  assert.equal(turn.steps, 30);
  assert.equal(turn.level, 1);
  assert.match(turn.activeSteerText, /soft budget reached/);
  assert.equal(callTool(engine, agent, 'read_file', { path: 'x' }), undefined);
});

test('a completed shell call gives the turn a larger tool-call budget through shellGrace', () => {
  const engine = makeEngine({
    softSteps: 10_000,
    hardSteps: 20_000,
    softTurnMs: 0,
    hardTurnMs: 0,
  });
  const agent = { session: { id: 's-shell' } };
  beginTurn(engine, agent);

  for (let i = 1; i <= 20; i += 1) {
    assert.equal(callTool(engine, agent, 'bash', { command: `echo ${i}` }), undefined);
  }
  let turn = engine.getTurn(agent);
  assert.equal(turn.toolCalls, 20);
  assert.equal(turn.shellCalls, 20);
  assert.equal(turn.level, 0);
  const limits = engine.effectiveLimits(turn);
  assert.equal(limits.softToolCalls, 32);
  assert.equal(limits.hardToolCalls, 70);

  for (let i = 21; i <= 32; i += 1) callTool(engine, agent, 'bash', { command: `echo ${i}` });
  turn = engine.getTurn(agent);
  assert.equal(turn.toolCalls, 32);
  assert.equal(turn.softHits, 1);
  assert.equal(turn.level, 1);

  for (let i = 33; i <= 70; i += 1) callTool(engine, agent, 'bash', { command: `echo ${i}` });
  turn = engine.getTurn(agent);
  assert.equal(turn.toolCalls, 70);
  assert.equal(turn.hardHits, 1);
  assert.equal(turn.level, 2);
});

test('single-step reasoning chunks trigger soft steering and a hard force-final with exactly one hit', () => {
  const engine = makeEngine({ injectSteeringMessages: true });
  const agent = { session: { id: 's-reasoning' } };
  beginTurn(engine, agent);
  engine.onSessionEvent(agent, { type: 'step/start', data: { turn: 1, step: 1 } }, T0);
  engine.onAssistantFrame(agent, { type: 'start', attemptId: 'a1', revision: 0, turn: 1, step: 1 }, T0);

  for (let i = 0; i < 4; i += 1) {
    assert.equal(engine.onAssistantFrame(agent, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '思'.repeat(1000) } }, T0), null);
  }
  assert.equal(engine.getTurn(agent).level, 0);
  assert.equal(engine.onAssistantFrame(agent, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '思'.repeat(1000) } }, T0), null);
  let turn = engine.getTurn(agent);
  assert.equal(turn.reasoningChars, 5000);
  assert.equal(turn.currentStepReasoning, 5000);
  assert.equal(turn.level, 1);
  assert.match(turn.activeSteerText, /soft budget reached/);

  for (let i = 0; i < 3; i += 1) {
    assert.equal(engine.onAssistantFrame(agent, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '思'.repeat(1000) } }, T0), null);
  }
  const cut = engine.onAssistantFrame(agent, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '思'.repeat(1000) } }, T0);
  assert.equal(cut.forceFinal.reason, 'reasoning-budget');
  assert.match(cut.forceFinal.detail, /9000/);
  turn = engine.getTurn(agent);
  assert.equal(turn.reasoningChars, 9000);
  assert.equal(turn.currentStepReasoning, 9000);
  assert.equal(turn.maxStepReasoning, 9000);
  assert.equal(turn.hardHits, 1);
  assert.equal(turn.softHits, 1);
  assert.equal(turn.forcedFinal, false, 'engine reports the request; index begins forced-final mode');

  assert.equal(engine.onAssistantFrame(agent, { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '思'.repeat(500) } }, T0), null);
  assert.equal(engine.getTurn(agent).reasoningChars, 9500);
  assert.equal(engine.getTurn(agent).hardHits, 1);
  assert.equal(engine.drainingEffects(agent).filter(e => e.level === 'hard').length, 1);
});

test('reasoning budget scales with tier, and an upgraded turn gets the larger complex budget', () => {
  const shortAgent = { session: { id: 's-short-budget' } };
  const shortEngine = makeEngine();
  beginTurn(shortEngine, shortAgent, SHORT_PROMPT);
  shortEngine.onSessionEvent(shortAgent, { type: 'step/start', data: { turn: 1, step: 1 } }, T0);
  shortEngine.onAssistantFrame(shortAgent, { type: 'start', attemptId: 'a', revision: 0, turn: 1, step: 1 }, T0);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(shortEngine.onAssistantFrame(shortAgent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: '字'.repeat(1000) } }, T0), null);
  }
  const shortCut = shortEngine.onAssistantFrame(shortAgent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: '字'.repeat(1000) } }, T0);
  assert.equal(shortCut.forceFinal.reason, 'reasoning-budget');

  const agent = { session: { id: 's-upgrade-budget' } };
  const engine = makeEngine();
  beginTurn(engine, agent, SHORT_PROMPT);
  engine.onSessionEvent(agent, { type: 'step/start', data: { turn: 1, step: 1 } }, T0);
  engine.onAssistantFrame(agent, { type: 'start', attemptId: 'a', revision: 0, turn: 1, step: 1 }, T0);
  assert.equal(engine.onAssistantFrame(agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: '字'.repeat(4000) } }, T0), null);
  assert.equal(engine.getTurn(agent).level, 1);
  assert.equal(callTool(engine, agent, 'edit_file', { path: 'a', oldText: 'x', newText: 'y' }), undefined);
  assert.equal(engine.getTurn(agent).tier, 'complex');
  assert.equal(engine.getTurn(agent).level, 0);
  assert.equal(engine.onAssistantFrame(agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: '字'.repeat(10000) } }, T0), null);
  assert.equal(engine.onAssistantFrame(agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: '字'.repeat(8000) } }, T0), null);
  assert.equal(engine.getTurn(agent).currentStepReasoning, 22000);
  const cut = engine.onAssistantFrame(agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: '字'.repeat(500) } }, T0);
  assert.equal(cut.forceFinal.reason, 'reasoning-budget');
  assert.equal(engine.getTurn(agent).currentStepReasoning, 22500);
});

test('remind mode steers and reports hits but never cuts or denies; off mode stays silent', () => {
  const remind = makeEngine({ mode: 'remind' });
  const agent = { session: { id: 's-remind' } };
  beginTurn(remind, agent);
  addSteps(remind, agent, 24);
  assert.equal(remind.getTurn(agent).level, 2);
  assert.match(remind.getTurn(agent).activeSteerText, /hard budget reached/);
  assert.equal(callTool(remind, agent, 'grep', { q: 1 }), undefined);
  assert.equal(callTool(remind, agent, 'bash', { command: 'x' }), undefined);
  assert.equal(callTool(remind, agent, 'bash', { command: 'x' }), undefined);
  assert.equal(callTool(remind, agent, 'bash', { command: 'x' }), undefined);
  assert.equal(remind.getTurn(agent).blocks, 0);
  assert.equal(remind.onTurnHardTimeout(agent, 1, T0 + 1_500_000), null);
  assert.equal(remind.getTurn(agent).turnHardFired, false);
  assert.equal(remind.parseCommand(agent, 'now', T0).forceFinal.reason, 'user-now', 'an explicit user now command still interrupts in remind mode');
  assert.equal(remind.onAttemptTimeout(agent, 'missing', T0), null);

  const off = makeEngine({ mode: 'off' });
  const offAgent = { session: { id: 's-off' } };
  beginTurn(off, offAgent);
  addSteps(off, offAgent, 40);
  off.onSessionEvent(offAgent, { type: 'step/start', data: { turn: 1, step: 41 } }, T0);
  off.onAssistantFrame(offAgent, { type: 'start', attemptId: 'a', revision: 0, turn: 1, step: 1 }, T0);
  assert.equal(off.onAssistantFrame(offAgent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'x'.repeat(100_000) } }, T0), null);
  assert.equal(off.getTurn(offAgent).activeSteerText, '');
  assert.equal(callTool(off, offAgent, 'grep', { q: 1 }), undefined);
  for (let i = 0; i < 6; i += 1) callTool(off, offAgent, 'bash', { command: 'same' });
  assert.equal(off.getTurn(offAgent).blocks, 0);
});

test('request timeout and monotonic hard turn timeout each produce one force-final request', () => {
  const engine = makeEngine();
  const agent = { session: { id: 's-request-timeout' } };
  beginTurn(engine, agent);
  engine.onSessionEvent(agent, { type: 'step/start', data: { turn: 1, step: 1 } }, T0);
  engine.onAssistantFrame(agent, { type: 'start', attemptId: 'req-1', revision: 0, turn: 1, step: 1 }, T0);
  assert.equal(engine.onAttemptTimeout(agent, 'wrong-id', T0 + 90_000), null);
  const timedOut = engine.onAttemptTimeout(agent, 'req-1', T0 + 90_000);
  assert.equal(timedOut.forceFinal.reason, 'request-timeout');
  assert.match(timedOut.forceFinal.detail, /90000/);
  assert.equal(engine.getTurn(agent).attempt.timedOut, true);
  assert.equal(engine.onAttemptTimeout(agent, 'req-1', T0 + 90_001), null);
  assert.equal(engine.getTurn(agent).hardHits, 1);

  const turnAgent = { session: { id: 's-turn-timeout' } };
  beginTurn(engine, turnAgent);
  assert.equal(engine.onTurnHardTimeout(turnAgent, 1, T0 + 600_000 - 1000), null);
  const turnTimedOut = engine.onTurnHardTimeout(turnAgent, 1, T0 + 600_000);
  assert.equal(turnTimedOut.forceFinal.reason, 'turn-timeout');
  assert.match(turnTimedOut.forceFinal.detail, /600000/);
  assert.equal(engine.onTurnHardTimeout(turnAgent, 1, T0 + 600_001), null);
  assert.equal(engine.getTurn(turnAgent).hardHits, 1);
});

test('complex turns extend the turn timeout but keep the fixed per-request timeout', () => {
  const requestEngine = makeEngine();
  const requestAgent = { session: { id: 's-complex-request' } };
  beginTurn(requestEngine, requestAgent, COMPLEX_PROMPT);
  requestEngine.onSessionEvent(requestAgent, { type: 'step/start', data: { turn: 1, step: 1 } }, T0);
  requestEngine.onAssistantFrame(requestAgent, { type: 'start', attemptId: 'r', revision: 0, turn: 1, step: 1 }, T0);
  const fired = requestEngine.onAttemptTimeout(requestAgent, 'r', T0 + 90_000);
  assert.equal(fired.forceFinal.reason, 'request-timeout');
  assert.match(fired.forceFinal.detail, /90000/);

  const turnEngine = makeEngine();
  const turnAgent = { session: { id: 's-complex-turn' } };
  beginTurn(turnEngine, turnAgent, COMPLEX_PROMPT);
  assert.equal(turnEngine.onTurnHardTimeout(turnAgent, 1, T0 + 600_000), null);
  const turnFired = turnEngine.onTurnHardTimeout(turnAgent, 1, T0 + 1_500_000);
  assert.equal(turnFired.forceFinal.reason, 'turn-timeout');
  assert.match(turnFired.forceFinal.detail, /1500000/);
});

test('now command requires an active turn and returns a force-final action', () => {
  const engine = makeEngine();
  const agent = { session: { id: 's-command-now' } };
  assert.equal(engine.parseCommand(agent, 'now', T0).forceFinal, undefined);
  beginTurn(engine, agent);
  const result = engine.parseCommand(agent, ' now ', T0);
  assert.equal(result.ok, true);
  assert.equal(result.forceFinal.reason, 'user-now');
  const begun = engine.beginForcedFinal(agent, result.forceFinal.reason, result.forceFinal.detail, T0);
  assert.equal(begun.turn, 1);
  assert.equal(engine.parseCommand(agent, 'now', T0).ok, false);
  assert.match(engine.parseCommand(agent, 'bogus', T0).text, /用法/);
});

test('forced final: closing turn is bounded, has no tools, and metrics attribute it correctly', () => {
  const engine = makeEngine({ injectSteeringMessages: true });
  const agent = { session: { id: 's-final' } };
  beginTurn(engine, agent);
  addSteps(engine, agent, 24);
  const cut = engine.beginForcedFinal(agent, 'user-now', 'impatient user', T0 + 1000);
  assert.equal(cut.turn, 1);
  assert.equal(cut.steps, 24);
  assert.equal(engine.maxTokensForRequest(agent), 4096);
  assert.equal(engine.steeringText(agent), '');

  const whileCancelling = callTool(engine, agent, 'read_file', { path: 'a' }, { now: T0 + 1001 });
  assert.equal(whileCancelling.info.code, 'THINK_BRAKE_FINAL_ONLY');
  assert.equal(callTool(engine, agent, 'write_file', { path: 'a', content: 'x' }, { now: T0 + 1001 }).info.code, 'THINK_BRAKE_FINAL_ONLY');
  assert.equal(callTool(engine, agent, 'bash', { command: 'echo hi' }, { now: T0 + 1001 }).info.code, 'THINK_BRAKE_FINAL_ONLY');
  assert.equal(engine.getTurn(agent).finalBlocks, 3);

  engine.onSessionEvent(agent, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: user-now' } } },
  }, T0 + 1050);
  const original = engine.history[0];
  assert.equal(original.forcedFinal, false);
  assert.equal(original.cutoffTriggered, true);
  assert.equal(original.cutoffReason, 'user-now');
  assert.equal(original.outcome, 'aborted:hook:think-brake: user-now');
  assert.equal(engine.maxTokensForRequest(agent), undefined);
  assert.equal(engine.totals.forcedFinals, 0);
  assert.equal(engine.totals.finalAnswers, 0);
  assert.equal(engine.getTurn(agent), null);
  assert.equal(engine.steeringText(agent), '');

  engine.onFinalFollowupSent(agent, T0 + 1060);
  engine.onSessionEvent(agent, { type: 'turn/start', data: { turn: 2 } }, T0 + 1100);
  engine.onSessionEvent(agent, { type: 'user/message', data: { id: 'n', role: 'user', content: [{ type: 'text', text: buildFinalFollowupMessage() }], source: { kind: 'think-brake', form: 'notice', summary: 'Think Brake' } } }, T0 + 1100);
  let finalTurn = engine.getTurn(agent);
  assert.equal(finalTurn.turn, 2);
  assert.equal(finalTurn.startedAsFinal, true);
  assert.equal(finalTurn.forcedFinal, true);
  assert.equal(finalTurn.forcedReason, 'user-now');
  assert.equal(finalTurn.tier, 'complex');
  assert.equal(finalTurn.softHits, 0, 'forced final must not fabricate budget pressure');
  assert.equal(finalTurn.hardHits, 0);
  assert.equal(finalTurn.steps, 0);
  assert.equal(finalTurn.promptChars, 0);
  assert.match(finalTurn.activeSteerText, /final answer only/);
  assert.equal(engine.maxTokensForRequest(agent), 4096);
  assert.equal(engine.shouldRejectPreStep(agent, 2, T0 + 1100), false);

  engine.onSessionEvent(agent, { type: 'step/start', data: { turn: 2, step: 1 } }, T0 + 1101);
  finalTurn = engine.getTurn(agent);
  assert.equal(finalTurn.steps, 1);
  assert.equal(finalTurn.level, 2);
  assert.equal(finalTurn.hardHits, 0, 'a forced final step is not a real hard-budget threshold hit');
  assert.equal(engine.shouldRejectPreStep(agent, 2, T0 + 1102), true);
  assert.equal(engine.shouldRejectPreStep(agent, 3, T0 + 1102), false);
  const denied = callTool(engine, agent, 'bash', { command: 'echo hi' }, { now: T0 + 1102 });
  assert.equal(denied.info.code, 'THINK_BRAKE_FINAL_ONLY');
  assert.equal(engine.getTurn(agent).finalBlocks, 1);

  closeTurn(engine, agent, T0 + 2000, 2, { kind: 'completed' });
  const finalRecord = engine.history[1];
  assert.equal(finalRecord.forcedFinal, true);
  assert.equal(finalRecord.finalOutcome, 'answered');
  assert.equal(finalRecord.forcedReason, 'user-now');
  assert.equal(engine.totals.forcedFinals, 1);
  assert.equal(engine.totals.finalAnswers, 1);
  assert.equal(engine.totals.turns, 2);

  assert.equal(engine.parseCommand(agent, 'history', T0 + 2100).text.includes('#2'), true);
});

test('a forced final turn still denies tools when the mode is switched off mid-flight', () => {
  const engine = makeEngine();
  const agent = { session: { id: 's-final-off' } };
  beginTurn(engine, agent);
  engine.beginForcedFinal(agent, 'reasoning-budget', 'x', T0);
  closeTurn(engine, agent, T0 + 10, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: reasoning-budget' } });
  engine.onFinalFollowupSent(agent, T0 + 11);
  engine.onSessionEvent(agent, { type: 'turn/start', data: { turn: 2 } }, T0 + 12);
  engine.onSessionEvent(agent, { type: 'step/start', data: { turn: 2, step: 1 } }, T0 + 13);
  engine.parseCommand(agent, 'off', T0 + 14);
  assert.equal(engine.steeringText(agent), '');
  const denial = callTool(engine, agent, 'read_file', { path: 'a' }, { now: T0 + 15 });
  assert.equal(denial.info.code, 'THINK_BRAKE_FINAL_ONLY');
});

test('forced-final timeout is reported once and cannot be re-armed', () => {
  const engine = makeEngine();
  const agent = { session: { id: 's-final-timeout' } };
  beginTurn(engine, agent);
  engine.beginForcedFinal(agent, 'request-timeout', 'x', T0);
  closeTurn(engine, agent, T0 + 10, 1, { kind: 'aborted', reason: { kind: 'aborted' } });
  engine.onFinalFollowupSent(agent, T0 + 11);
  engine.onSessionEvent(agent, { type: 'turn/start', data: { turn: 2 } }, T0 + 12);
  assert.equal(engine.onFinalTimeout(agent, 1, T0 + 13), false);
  assert.equal(engine.onFinalTimeout(agent, 2, T0 + 45_012), true);
  assert.equal(engine.onFinalTimeout(agent, 2, T0 + 45_013), false);
  closeTurn(engine, agent, T0 + 45_020, 2, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: final-timeout' } });
  const record = engine.history.at(-1);
  assert.equal(record.forcedFinal, true);
  assert.equal(record.finalOutcome, 'timeout');
  assert.match(record.finalOutcomeDetail, /45000ms/);
  assert.equal(engine.totals.finalAnswers, 0);
});

test('a real user turn arriving after forced-final queue expiry is not treated as final', () => {
  const engine = makeEngine({ finalFollowupWaitMs: 5000 });
  const agent = { session: { id: 's-expired-followup' } };
  beginTurn(engine, agent);
  engine.beginForcedFinal(agent, 'turn-timeout', 'x', T0);
  closeTurn(engine, agent, T0 + 10, 1, { kind: 'aborted', reason: { kind: 'aborted' } });
  engine.onSessionEvent(agent, { type: 'turn/start', data: { turn: 2 } }, T0 + 9000);
  engine.onSessionEvent(agent, { type: 'user/message', data: human('继续帮我处理', 'u2') }, T0 + 9000);
  const turn = engine.getTurn(agent);
  assert.equal(turn.startedAsFinal, false);
  assert.equal(turn.forcedFinal, false);
  assert.equal(turn.forcedReason, null);
  assert.equal(turn.tier, 'short');
  assert.equal(engine.maxTokensForRequest(agent), undefined);
});

test('followup within the queue window is consumed and a later user prompt is normal', () => {
  const engine = makeEngine({ finalFollowupWaitMs: 5000 });
  const agent = { session: { id: 's-two-turn' } };
  beginTurn(engine, agent);
  engine.beginForcedFinal(agent, 'turn-timeout', 'x', T0);
  closeTurn(engine, agent, T0 + 10, 1, { kind: 'aborted', reason: { kind: 'aborted' } });
  engine.onFinalFollowupSent(agent, T0 + 11);
  engine.onSessionEvent(agent, { type: 'turn/start', data: { turn: 2 } }, T0 + 100);
  closeTurn(engine, agent, T0 + 500, 2);
  engine.onSessionEvent(agent, { type: 'turn/start', data: { turn: 3 } }, T0 + 600);
  engine.onSessionEvent(agent, { type: 'user/message', data: human(COMPLEX_PROMPT, 'u3') }, T0 + 600);
  const turn = engine.getTurn(agent);
  assert.equal(turn.startedAsFinal, false);
  assert.equal(turn.forcedFinal, false);
  assert.equal(turn.tier, 'complex');
  assert.equal(engine.history[1].finalOutcome, 'answered');
});

test('mode off retracts steering, re-enabling reissues it, and mode does not leak across agents', () => {
  const engine = makeEngine();
  const a = { session: { id: 's-a' } };
  const b = { session: { id: 's-b' } };
  beginTurn(engine, a);
  beginTurn(engine, b);
  addSteps(engine, a, 12);
  addSteps(engine, b, 12);
  assert.match(engine.steeringText(a), /soft budget/);
  assert.match(engine.steeringText(b), /soft budget/);
  engine.parseCommand(a, 'off', T0);
  assert.equal(engine.steeringText(a), '');
  assert.match(engine.steeringText(b), /soft budget/);
  engine.parseCommand(a, 'on', T0);
  assert.match(engine.steeringText(a), /soft budget/);
  assert.equal(engine.getTurn(a).level, 1);
});

test('turn end closes state, retires steering, records outcomes and trims history while keeping totals', () => {
  const engine = makeEngine({ maxHistory: 2 });
  const agent = { session: { id: 's-history' } };
  beginTurn(engine, agent);
  closeTurn(engine, agent, T0 + 100);
  assert.equal(engine.steeringText(agent), '');
  assert.equal(engine.getTurn(agent), null);

  beginTurn(engine, agent, NORMAL_PROMPT, T0, 2);
  addSteps(engine, agent, 12, T0, 2);
  closeTurn(engine, agent, T0 + 200, 2, { kind: 'max-tokens' });
  assert.equal(engine.history.at(-1).outcome, 'max-tokens');
  assert.equal(engine.history.at(-1).softHits, 1);
  assert.ok(engine.history.at(-1).estimatedSavedSteps > 0);

  beginTurn(engine, agent, COMPLEX_PROMPT, T0, 3);
  closeTurn(engine, agent, T0 + 300, 3, { kind: 'completed' });
  assert.equal(engine.history.length, 2);
  assert.deepEqual(engine.history.map(row => row.turn), [2, 3]);
  assert.equal(engine.totals.turns, 3);
  assert.equal(engine.totals.softHits, 1);
  assert.ok(engine.totals.estimatedSavedSteps > 0);

  engine.disposeAgent(agent, T0 + 400);
  assert.equal(engine.getSnapshot(agent).turn, null);
});

test('metrics store round-trips history and totals through an atomic file write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'think-brake-test-'));
  try {
    const store = new MetricsStore({ homeDir: dir });
    assert.equal(store.load(), null);
    const engine = makeEngine();
    const agent = { session: { id: 's-store' } };
    beginTurn(engine, agent);
    addSteps(engine, agent, 24);
    callTool(engine, agent, 'grep', { pattern: 'x' });
    closeTurn(engine, agent, T0 + 500);
    store.save(engine.exportMetrics(T0 + 500));
    assert.equal(store.filePath, join(dir, 'think-brake', 'metrics.json'));

    const parsed = JSON.parse(readFileSync(store.filePath, 'utf8'));
    assert.equal(parsed.version, 1);
    assert.equal(parsed.turns.length, 1);
    assert.equal(parsed.turns[0].blocks, 1);
    assert.equal(parsed.totals.blocks, 1);

    const restored = makeEngine();
    restored.loadMetrics(store.load());
    assert.equal(restored.history.length, 1);
    assert.equal(restored.history[0].tier, 'normal');
    assert.equal(restored.totals.turns, 1);
    assert.equal(restored.totals.blocks, 1);
    assert.equal(restored.formatHistory().includes('#1'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('zero soft and hard turn timeouts disable time pressure without firing immediately', () => {
  const engine = makeEngine({ softTurnMs: 0, hardTurnMs: 0 });
  const agent = { session: { id: 's-time-disabled' } };
  beginTurn(engine, agent);
  assert.equal(engine.effectiveLimits(engine.getTurn(agent)).hardTurnMs, Number.POSITIVE_INFINITY);
  addSteps(engine, agent, 1);
  assert.equal(engine.getTurn(agent).softHits, 0);
  assert.equal(engine.getTurn(agent).level, 0);
});

test('soft turn timeout steers on the next observation', () => {
  const engine = makeEngine();
  const agent = { session: { id: 's-soft-time' } };
  beginTurn(engine, agent);
  addSteps(engine, agent, 1, T0 + 300_000);
  const turn = engine.getTurn(agent);
  assert.equal(turn.level, 1);
  assert.equal(turn.softHits, 1);
  assert.match(turn.activeSteerText, /soft budget/);
});

test('default behavior does not cut merely for length: 10k unique reasoning chars continue normally', () => {
  const engine = new BrakeEngine();
  const agent = { session: { id: 's-long-valid' } };
  beginTurn(engine, agent);
  const unique = Array.from({ length: 10000 }, (_, i) => String.fromCharCode(0x4e00 + ((i * 7919) % 20000))).join('');
  for (let i = 0; i < unique.length; i += 100) {
    const result = engine.onAssistantFrame(agent, {
      type: 'chunk', turn: 1, step: 1, chunk: { type: 'reasoning-delta', text: unique.slice(i, i + 100) },
    }, T0);
    assert.equal(result, null);
  }
  const turn = engine.getTurn(agent);
  assert.equal(turn.outputChars, 10000);
  assert.equal(turn.forcedFinal, false);
  assert.equal(turn.degenerationTriggered, false);
});

test('default behavior cuts degenerate reasoning and allows bounded recovery retries before giving up', () => {
  const engine = new BrakeEngine();
  const agent = { session: { id: 's-degenerate-retry' } };
  const repeated = 'I should inspect every possibility before answering. '.repeat(50);
  beginTurn(engine, agent);
  const first = engine.onAssistantFrame(agent, {
    type: 'chunk', turn: 1, step: 1, chunk: { type: 'reasoning-delta', text: repeated },
  }, T0);
  assert.equal(first?.forceFinal.reason, 'degeneration-repetition');
  assert.match(first.forceFinal.detail, /输出高度重复/);
  const begun1 = engine.beginForcedFinal(agent, first.forceFinal.reason, first.forceFinal.detail, T0);
  assert.equal(begun1.followup, true);
  assert.equal(begun1.recoveryAttempt, 1);
  assert.equal(engine.getTurn(agent).cutoffReason, 'degeneration-repetition');
  closeTurn(engine, agent, T0 + 1, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: degeneration-repetition' } });

  engine.onSessionEvent(agent, { type: 'turn/start', data: { turn: 2 } }, T0 + 2);
  let turn = engine.getTurn(agent);
  assert.equal(turn.startedAsFinal, true);
  assert.equal(turn.recoveryAttempt, 1);
  const second = engine.onAssistantFrame(agent, {
    type: 'chunk', chunk: { type: 'text-delta', text: '\n'.repeat(200) },
  }, T0 + 3);
  assert.equal(second?.forceFinal.reason, 'degeneration-whitespace');
  const begun2 = engine.beginForcedFinal(agent, second.forceFinal.reason, second.forceFinal.detail, T0 + 3);
  assert.equal(begun2.followup, true);
  assert.equal(begun2.recoveryAttempt, 2);
  closeTurn(engine, agent, T0 + 4, 2, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: degeneration-whitespace' } });

  engine.onSessionEvent(agent, { type: 'turn/start', data: { turn: 3 } }, T0 + 5);
  turn = engine.getTurn(agent);
  assert.equal(turn.recoveryAttempt, 2);
  const third = engine.onAssistantFrame(agent, {
    type: 'chunk', chunk: { type: 'text-delta', text: repeated },
  }, T0 + 6);
  assert.equal(third?.forceFinal.reason, 'degeneration-repetition');
  const begun3 = engine.beginForcedFinal(agent, third.forceFinal.reason, third.forceFinal.detail, T0 + 6);
  assert.equal(begun3.followup, false);
  assert.equal(begun3.recoveryAttempt, 3);
  assert.equal(engine.onAssistantFrame(agent, {
    type: 'chunk', chunk: { type: 'text-delta', text: repeated },
  }, T0 + 7), null);
  assert.equal(engine.beginForcedFinal(agent, third.forceFinal.reason, third.forceFinal.detail, T0 + 7), null);
});

test('visible text deltas are inspected too: stop markers and whitespace floods are detected', () => {
  const markers = new BrakeEngine();
  const a = { session: { id: 's-visible-marker' } };
  beginTurn(markers, a);
  const marker = markers.onAssistantFrame(a, {
    type: 'chunk', chunk: {
      type: 'text-delta',
      text: 'The check is complete.\nstopped stopped stopped\n' + 'Yet ordinary varied text continues after the repeated stop markers. '.repeat(2),
    },
  }, T0);
  assert.equal(marker?.forceFinal.reason, 'degeneration-stop-marker');
  assert.equal(markers.beginForcedFinal(a, marker.forceFinal.reason, marker.forceFinal.detail, T0).followup, true);

  const blanks = new BrakeEngine();
  const b = { session: { id: 's-visible-blank' } };
  beginTurn(blanks, b);
  const blank = blanks.onAssistantFrame(b, {
    type: 'chunk', chunk: { type: 'text-delta', text: '\r\n'.repeat(100) },
  }, T0);
  assert.equal(blank?.forceFinal.reason, 'degeneration-whitespace');
});

test('remind mode warns on degeneration without cancelling or forcing a final turn', () => {
  const engine = makeEngine({ mode: 'remind', injectSteeringMessages: true, detector: { enabled: true } });
  const agent = { session: { id: 's-remind-degenerate' } };
  beginTurn(engine, agent, '请说明一下日常生活中的一些现象，并给出你的看法。'.repeat(5));
  const repeated = 'I should inspect every possibility before answering. '.repeat(50);
  const result = engine.onAssistantFrame(agent, {
    type: 'chunk', chunk: { type: 'reasoning-delta', text: repeated },
  }, T0);
  assert.equal(result, null);
  assert.match(engine.steeringText(agent), /degenerate output detected/);
  assert.equal(engine.drainingEffects(agent).length, 1);
  assert.equal(engine.getTurn(agent).forcedFinal, false);
});

test('switching a latched remind-mode degeneration to auto issues force-final only once', () => {
  const engine = makeEngine({ budgetEnabled: false, mode: 'remind', detector: { enabled: true } });
  const agent = { session: { id: 's-latched-auto' } };
  beginTurn(engine, agent);
  const repeated = 'I should inspect every possibility before answering. '.repeat(50);
  assert.equal(engine.onAssistantFrame(agent, { type: 'chunk', turn: 1, step: 1, chunk: { type: 'reasoning-delta', text: repeated } }, T0), null);
  assert.equal(engine.getTurn(agent).degenerationTriggered, true);
  const switched = engine.parseCommand(agent, 'auto', T0 + 1);
  assert.equal(switched.ok, true);
  assert.equal(switched.forceFinal.reason, 'degeneration-repetition');
  const begun = engine.beginForcedFinal(agent, switched.forceFinal.reason, switched.forceFinal.detail, T0 + 1);
  assert.equal(begun.followup, true);
  assert.equal(begun.recoveryAttempt, 1);
  assert.equal(engine.parseCommand(agent, 'auto', T0 + 2).forceFinal, undefined);
  assert.equal(engine.beginForcedFinal(agent, switched.forceFinal.reason, switched.forceFinal.detail, T0 + 2), null);
});

test('installed DSH read-only tools are blocked at hard budget while str_replace_editor is recognized as a write', () => {
  const names = ['read_image', 'session_search', 'session_event_search', 'session_trace', 'job_list', 'job_output', 'terminal_read', 'team_task_get'];
  for (const name of names) {
    const engine = makeEngine();
    const agent = { session: { id: `s-tool-${name}` } };
    beginTurn(engine, agent);
    addSteps(engine, agent, 24);
    const denial = callTool(engine, agent, name, {});
    assert.equal(denial?.info.code, 'THINK_BRAKE_READONLY', name);
    assert.equal(engine.getTurn(agent).readOnlyBlocks, 1, name);
  }

  const engine = makeEngine();
  const agent = { session: { id: 's-editor-write' } };
  beginTurn(engine, agent, SHORT_PROMPT);
  assert.equal(callTool(engine, agent, 'str_replace_editor', { command: 'str_replace', path: 'a.js', old_str: 'x', new_str: 'y' }), undefined);
  assert.equal(engine.getTurn(agent).writeUsed, true);
  assert.equal(engine.getTurn(agent).tier, 'complex');

  const heuristicAgent = { session: { id: 's-heuristic-write' } };
  beginTurn(engine, heuristicAgent, SHORT_PROMPT);
  assert.equal(engine.isWriteTool('custom_patch_tool'), true);
  assert.equal(engine.isWriteTool('mystery_probe'), false);
  assert.equal(engine.isReadOnlyTool('mystery_probe'), false, 'unknown tools are never assumed read-only');

  const openEngine = makeEngine();
  const openAgent = { session: { id: 's-open-readonly' } };
  beginTurn(openEngine, openAgent, SHORT_PROMPT);
  assert.equal(openEngine.isReadOnlyTool('open'), true);
  assert.equal(openEngine.isWriteTool('open'), false, 'an explicit read-only tool is not overridden by the write-like heuristic');
  assert.equal(callTool(openEngine, openAgent, 'open', { path: 'a.js' }), undefined);
  assert.equal(openEngine.getTurn(openAgent).tier, 'short');
  assert.equal(openEngine.getTurn(openAgent).writeUsed, false);

  const overridden = new BrakeEngine({
    budgetEnabled: true,
    detector: { enabled: false },
    readOnlyTools: ['open', 'custom_open'],
    writeTools: ['edit', 'open'],
  });
  assert.equal(overridden.isWriteTool('open'), true, 'an explicit write entry wins over a conflicting read-only entry');
  assert.equal(overridden.isReadOnlyTool('open'), false);
  assert.equal(overridden.isWriteTool('custom_open'), false, 'explicit read-only entries win over the write-like heuristic');
});

test('default degeneration recovery reports no synthetic budget hits or saved steps', () => {
  const engine = new BrakeEngine();
  const agent = { session: { id: 's-honest-metrics' } };
  const repeated = 'I should inspect every possibility before answering. '.repeat(50);
  beginTurn(engine, agent);
  const cut = engine.onAssistantFrame(agent, { type: 'chunk', turn: 1, step: 1, chunk: { type: 'reasoning-delta', text: repeated } }, T0);
  engine.beginForcedFinal(agent, cut.forceFinal.reason, cut.forceFinal.detail, T0);
  closeTurn(engine, agent, T0 + 1, 1, { kind: 'aborted', reason: { kind: 'hook', reason: 'think-brake: degeneration-repetition' } });
  engine.onSessionEvent(agent, { type: 'turn/start', data: { turn: 2 } }, T0 + 2);
  assert.equal(engine.onAssistantFrame(agent, { type: 'chunk', turn: 2, step: 1, chunk: { type: 'text-delta', text: 'Recovered answer using verified evidence.' } }, T0 + 3), null);
  closeTurn(engine, agent, T0 + 4, 2);
  assert.deepEqual(engine.history.map(row => [row.softHits, row.hardHits, row.estimatedSavedSteps]), [[0, 0, 0], [0, 0, 0]]);
  assert.equal(engine.history[0].degenerationTriggered, true);
  assert.equal(engine.history[0].forcedFinal, false);
  assert.equal(engine.history[1].forcedFinal, true);
  assert.equal(engine.history[1].finalOutcome, 'answered');
  assert.equal(engine.history[1].usedBrake, true);
  assert.equal(engine.totals.degenerationHits, 1);
  assert.equal(engine.totals.forcedFinals, 1);
  assert.equal(engine.totals.finalAnswers, 1);
  assert.equal(engine.totals.softHits, 0);
  assert.equal(engine.totals.hardHits, 0);
  assert.equal(engine.totals.estimatedSavedSteps, 0);
});

function pick(object, keys) {
  return Object.fromEntries(keys.map(key => [key, object[key]]));
}
