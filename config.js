import { normalizeDetectorConfig, DEFAULT_DETECTOR_CONFIG } from './detector.js';
import { normalizeTokenNgramConfig, DEFAULT_TOKEN_NGRAM_CONFIG } from './token-ngram.js';

export const DEFAULT_READ_ONLY_TOOLS = Object.freeze([
  'read',
  'read_file',
  'read_many_files',
  'read_image',
  'read_video',
  'read_page',
  'read_url',
  'view',
  'view_file',
  'open',
  'cat',
  'grep',
  'grep_search',
  'codebase_search',
  'glob',
  'glob_search',
  'find',
  'find_files',
  'ls',
  'list_dir',
  'list_files',
  'list_directory',
  'search',
  'search_files',
  'file_search',
  'web_search',
  'web_fetch',
  'fetch',
  'fetch_url',
  'fetch_page',
  'x_search',
  'read_mcp_resource',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'mcp_resources',
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
  'job_list',
  'job_output',
  'terminal_read',
  'terminal_list',
  'get_goal',
  'skill',
  'team_task_get',
  'team_task_list',
]);

export const DEFAULT_WRITE_TOOLS = Object.freeze([
  'write',
  'write_file',
  'edit',
  'edit_file',
  'multi_edit',
  'apply_patch',
  'patch',
  'create_file',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'mkdir',
  'str_replace',
  'insert',
  'str_replace_editor',
  'terminal_open',
  'terminal_send',
  'terminal_close',
  'terminal_signal',
  'job_kill',
  'create_goal',
  'update_goal',
  'team_task_create',
  'team_task_update',
]);

export const DEFAULT_SHELL_TOOLS = Object.freeze([
  'bash',
  'pwsh',
  'powershell',
  'sh',
  'shell',
  'terminal',
  'exec',
  'run_command',
  'execute_command',
  'terminal_open',
  'terminal_send',
  'terminal_signal',
]);

export const WRITE_LIKE_TOOL_NAME = /(?:^|[_-])(?:apply|close|create|delete|edit|install|insert|kill|mkdir|move|open|patch|remove|rename|replace|save|send|set|signal|toggle|uninstall|update|write)(?:[_-]|$)/iu;
export const LOG_LEVEL_NAMES = Object.freeze(['debug', 'info', 'warn', 'error']);

const COMPLEX_TRAIT_PATTERN = /(?:修复|调试|重构|实现|报错|错误|异常|堆栈|测试|补丁|代码|函数|编译|构建|迁移|排查|诊断|分析|调查|优化|设计|开发|编写|配置|部署|安装|插件|脚本|项目|文件|fix|debug|bug|refactor|implement|error|stack\s*trace|test|patch|code|function|compile|build|migrate|troubleshoot|analy[sz]e|investigate|optimi[sz]e|design|develop|configure|deploy|install|plugin|script|project|file)/iu;

const STOP_PHRASES = Object.freeze([
  /^(?:stop braking|don'?t overthink|keep it simple|别压了|别想太多|简单点)[\s!！。.,，~～]*$/iu,
]);

const RESUME_PHRASES = Object.freeze([
  /^(?:resume braking|think carefully|恢复压制|恢复刹车|仔细想)[\s!！。.,，~～]*$/iu,
]);

export const DEFAULT_CONFIG = Object.freeze({
  mode: 'auto',
  budgetEnabled: false,
  detector: DEFAULT_DETECTOR_CONFIG,
  tokenNgram: DEFAULT_TOKEN_NGRAM_CONFIG,
  softSteps: 12,
  hardSteps: 24,
  softToolCalls: 20,
  hardToolCalls: 44,
  reasoningCharBudget: 9000,
  reasoningSoftRatio: 0.5,
  complexMultiplier: 2.5,
  shortMultiplier: 0.5,
  shortSoftSteps: 6,
  shortHardSteps: 12,
  shortPromptChars: 80,
  shellGrace: 1.6,
  repeatAllowance: 2,
  maxSteersPerTurn: 3,
  maxBlockedAttempts: 40,
  injectSteeringMessages: false,
  requestTimeoutMs: 90000,
  softTurnMs: 300000,
  hardTurnMs: 600000,
  finalTimeoutMs: 45000,
  finalMaxTokens: 4096,
  finalMaxSteps: 1,
  finalFollowupWaitMs: 15000,
  maxHistory: 200,
  metricsDir: '',
  loggingEnabled: true,
  logLevel: 'info',
  logDir: '',
  logMaxBytes: 2 * 1024 * 1024,
  logMaxFiles: 5,
  readOnlyTools: DEFAULT_READ_ONLY_TOOLS,
  writeTools: DEFAULT_WRITE_TOOLS,
  shellTools: DEFAULT_SHELL_TOOLS,
});

export function normalizeConfig(raw) {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('think-brake: config must be an object');

  const mode = raw.mode ?? DEFAULT_CONFIG.mode;
  if (!['auto', 'remind', 'off'].includes(mode)) {
    throw new TypeError('think-brake: config.mode must be "auto", "remind", or "off"');
  }
  const cfg = {
    mode,
    budgetEnabled: booleanValue(raw, 'budgetEnabled', false),
    detector: normalizeDetectorConfig(raw.detector),
    tokenNgram: normalizeTokenNgramConfig(raw.tokenNgram),
    softSteps: positiveNumber(raw, 'softSteps', 12, true),
    hardSteps: positiveNumber(raw, 'hardSteps', 24, true),
    softToolCalls: positiveNumber(raw, 'softToolCalls', 20, true),
    hardToolCalls: positiveNumber(raw, 'hardToolCalls', 44, true),
    reasoningCharBudget: positiveNumber(raw, 'reasoningCharBudget', 9000, true),
    reasoningSoftRatio: positiveNumber(raw, 'reasoningSoftRatio', 0.5, false),
    complexMultiplier: positiveNumber(raw, 'complexMultiplier', 2.5, false),
    shortMultiplier: positiveNumber(raw, 'shortMultiplier', 0.5, false),
    shortSoftSteps: positiveNumber(raw, 'shortSoftSteps', 6, true),
    shortHardSteps: positiveNumber(raw, 'shortHardSteps', 12, true),
    shortPromptChars: positiveNumber(raw, 'shortPromptChars', 80, true),
    shellGrace: positiveNumber(raw, 'shellGrace', 1.6, false),
    repeatAllowance: nonNegativeInteger(raw, 'repeatAllowance', 2),
    maxSteersPerTurn: nonNegativeInteger(raw, 'maxSteersPerTurn', 3),
    maxBlockedAttempts: nonNegativeInteger(raw, 'maxBlockedAttempts', 40),
    injectSteeringMessages: booleanValue(raw, 'injectSteeringMessages', false),
    requestTimeoutMs: nonNegativeNumber(raw, 'requestTimeoutMs', 90000),
    softTurnMs: nonNegativeNumber(raw, 'softTurnMs', 300000),
    hardTurnMs: nonNegativeNumber(raw, 'hardTurnMs', 600000),
    finalTimeoutMs: positiveNumber(raw, 'finalTimeoutMs', 45000, false),
    finalMaxTokens: positiveNumber(raw, 'finalMaxTokens', 4096, true),
    finalMaxSteps: positiveNumber(raw, 'finalMaxSteps', 1, true),
    finalFollowupWaitMs: positiveNumber(raw, 'finalFollowupWaitMs', 15000, false),
    maxHistory: positiveNumber(raw, 'maxHistory', 200, true),
    metricsDir: stringValue(raw, 'metricsDir', ''),
    loggingEnabled: booleanValue(raw, 'loggingEnabled', true),
    logLevel: logLevelValue(raw, 'logLevel', 'info'),
    logDir: stringValue(raw, 'logDir', ''),
    logMaxBytes: positiveNumber(raw, 'logMaxBytes', 2 * 1024 * 1024, true),
    logMaxFiles: positiveNumber(raw, 'logMaxFiles', 5, true),
    readOnlyTools: new Set(stringList(raw, 'readOnlyTools', DEFAULT_READ_ONLY_TOOLS, true)),
    writeTools: new Set(stringList(raw, 'writeTools', DEFAULT_WRITE_TOOLS, false)),
    shellTools: new Set(stringList(raw, 'shellTools', DEFAULT_SHELL_TOOLS, false)),
    complexTraitPattern: COMPLEX_TRAIT_PATTERN,
    stopPhrases: STOP_PHRASES,
    resumePhrases: RESUME_PHRASES,
  };

  if (cfg.softSteps >= cfg.hardSteps) throw new TypeError('think-brake: softSteps must be smaller than hardSteps');
  if (cfg.softToolCalls >= cfg.hardToolCalls) throw new TypeError('think-brake: softToolCalls must be smaller than hardToolCalls');
  if (cfg.shortSoftSteps >= cfg.shortHardSteps) throw new TypeError('think-brake: shortSoftSteps must be smaller than shortHardSteps');
  if (cfg.reasoningSoftRatio > 1) throw new TypeError('think-brake: reasoningSoftRatio must be in (0, 1]');
  if (cfg.softTurnMs > 0 && cfg.hardTurnMs > 0 && cfg.softTurnMs >= cfg.hardTurnMs) {
    throw new TypeError('think-brake: softTurnMs must be smaller than hardTurnMs when both are enabled');
  }
  if (cfg.maxHistory < 1) throw new TypeError('think-brake: maxHistory must be at least 1');
  return cfg;
}

function positiveNumber(raw, key, fallback, integer) {
  const value = numberValue(raw, key, fallback);
  if (!(value > 0) || !Number.isFinite(value) || (integer && !Number.isInteger(value))) {
    throw new TypeError(`think-brake: config.${key} must be a positive ${integer ? 'integer' : 'number'}`);
  }
  return value;
}

function nonNegativeNumber(raw, key, fallback) {
  const value = numberValue(raw, key, fallback);
  if (!(value >= 0) || !Number.isFinite(value)) {
    throw new TypeError(`think-brake: config.${key} must be a non-negative number`);
  }
  return value;
}

function nonNegativeInteger(raw, key, fallback) {
  const value = numberValue(raw, key, fallback);
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`think-brake: config.${key} must be a non-negative integer`);
  }
  return value;
}

function numberValue(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (typeof value !== 'number') throw new TypeError(`think-brake: config.${key} must be a number`);
  return value;
}

function booleanValue(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (typeof value !== 'boolean') throw new TypeError(`think-brake: config.${key} must be a boolean`);
  return value;
}

function stringValue(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (typeof value !== 'string') throw new TypeError(`think-brake: config.${key} must be a string`);
  return value;
}

function logLevelValue(raw, key, fallback) {
  const value = raw[key] ?? fallback;
  if (!LOG_LEVEL_NAMES.includes(value)) {
    throw new TypeError(`think-brake: config.${key} must be one of ${LOG_LEVEL_NAMES.join(', ')}`);
  }
  return value;
}

function stringList(raw, key, fallback, requireNonEmpty) {
  const value = raw[key] ?? fallback;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.trim() === '')) {
    throw new TypeError(`think-brake: config.${key} must be an array of non-empty strings`);
  }
  if (requireNonEmpty && value.length === 0) {
    throw new TypeError(`think-brake: config.${key} must not be empty`);
  }
  return value.map(item => item.trim().toLowerCase());
}
