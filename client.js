window.__ModuleLoader__.load({
  id: 'dsh-think-brake',
  factory(require) {
    'use strict';

    const React = require('react');
    const h = React.createElement;
    const NS = 'dsh-think-brake';
    const RPC_CHANNEL = '/think-brake';
    const RECONNECT_DELAYS = Object.freeze([250, 500, 750, 1000, 1500, 2000, 2500, 3000, 4000, 5000]);
    const MODES = Object.freeze(['auto', 'remind', 'off']);
    const NGRAM_MODES = Object.freeze(['shadow', 'enforce']);
    const RUNTIME_KEYS = Object.freeze(['turns', 'degenerationHits', 'forcedFinals', 'finalAnswers', 'blocks', 'estimatedSavedSteps']);
    const METRIC_FIELDS = Object.freeze([
      ['turns', 'metrics.turns'],
      ['degenerationHits', 'metrics.degenerationHits'],
      ['blocks', 'metrics.blocks'],
      ['forcedFinals', 'metrics.forcedFinals'],
      ['finalAnswers', 'metrics.finalAnswers'],
    ]);
    const FALLBACK_DEFAULTS = Object.freeze({
      mode: 'auto',
      budgetEnabled: false,
      detector: Object.freeze({ enabled: true, maxRecoveryAttempts: 2 }),
      tokenNgram: Object.freeze({ enabled: false, mode: 'shadow' }),
      finalMaxTokens: 4096,
      finalTimeoutMs: 45000,
    });

    const ZH = {
      'nav': '思考刹车',
      'toolbox.description': '调整思考刹车：退化检测、可选 N-gram 校准与恢复回合。',
      'header.eyebrow': 'THINK BRAKE',
      'header.title': '思考刹车',
      'header.intro': '在模型开始复读、刷空白或不停写出终止标记时及时叫停，并让它在受限的恢复回合里给出最终回答。',
      'status.title': '运行状态',
      'status.refresh': '刷新状态',
      'status.refreshing': '正在刷新…',
      'status.loading': '正在读取 Think Brake 的运行状态与配置…',
      'status.unavailableTitle': '暂时无法读取运行状态',
      'status.retry': '重试',
      'status.connected': '已读取已保存的配置',
      'status.configuredNote': '这里显示已保存的配置和累计统计；会话里的 /think 临时指令仍可能覆盖当前会话的自动拦截模式。',
      'metrics.turns': '已统计回合',
      'metrics.degenerationHits': '退化命中',
      'metrics.blocks': '拦截工具调用',
      'metrics.forcedFinals': '强制终答',
      'metrics.finalAnswers': '已完成终答',
      'metrics.estimate': '估算节省步数 ≈ {steps}',
      'metrics.estimateNote': '这是软预算命中后按步数差做的粗略估算，不代表真实节省的调用次数、费用或模型 token。',
      'mode.sectionTitle': '防护模式',
      'mode.sectionDesc': '选择 Think Brake 何时介入。模式保存后会由 DSH 原生配置生效。',
      'mode.auto.label': '自动拦截',
      'mode.auto.badge': '默认',
      'mode.auto.desc': '检测到退化时中断当前请求、限制工具，并自动尝试有界恢复。',
      'mode.remind.label': '只提醒',
      'mode.remind.desc': '只记录并提醒，不取消生成、不撤工具，也不自动终答。',
      'mode.off.label': '关闭',
      'mode.off.desc': '关闭自动检测与刹车；手动 /think now 仍可强制收尾。',
      'budget.label': '旧版步数与字符预算',
      'budget.badge': '实验性 · 默认关闭',
      'budget.desc': '启用旧的步数、工具调用、字符数与超时预算，达到阈值时提醒或强制终答，默认关闭。纯退化刹车不需要它。',
      'detector.sectionTitle': '退化检测',
      'detector.sectionDesc': '字符级规则检测高重复、空白灌水，以及写出终止标记后仍继续生成的输出。',
      'detector.enabled.label': '启用退化检测',
      'detector.enabled.badge': '推荐',
      'detector.enabled.desc': '关闭后不再执行字符级退化检测，也不再据此自动触发恢复回合。',
      'ngram.sectionTitle': 'Token N-gram 校准（可选）',
      'ngram.sectionDesc': '基于词法近似 token 的重复度校准。它不是模型真实的 token 概率，默认关闭。',
      'ngram.enabled.label': '启用 Token N-gram 校准',
      'ngram.enabled.badge': '可选 · 默认关闭',
      'ngram.enabled.desc': '开启后按滚动窗口统计近似词法 token 的重复特征；默认只在影子模式记录，不影响刹车决策。',
      'ngram.mode.label': '校准模式',
      'ngram.mode.shadow.label': '影子观察（shadow）',
      'ngram.mode.shadow.badge': '默认',
      'ngram.mode.shadow.desc': '只记录命中特征，不取消、不强制终答。建议先用它校准误报。',
      'ngram.mode.enforce.label': '强制干预（enforce）',
      'ngram.mode.enforce.desc': '达到阈值时用近似的词法循环信号触发强制终答；只有开启校准并明确选择此项才生效。',
      'ngram.mode.disabledHint': '校准关闭时模式选择不可用；已保存的模式会保留。先开启校准，再选择是否强制干预。',
      'ngram.disclaimer': '说明：DSH 只提供文本增量，不提供模型 token ID 或概率；这里用拉丁词、CJK 字与标点做近似切分，阈值不是模型置信度。',
      'recovery.sectionTitle': '恢复回合',
      'recovery.sectionDesc': '限制强制终答的尝试次数、输出规模和等待时间，避免恢复本身变成新的循环。',
      'recovery.attempts.label': '最大恢复尝试次数',
      'recovery.attempts.unit': '次',
      'recovery.attempts.hint': '退化触发后最多继续多少次恢复。默认 2；填 0 表示不重试恢复。输入非负整数。',
      'recovery.attempts.error': '请输入 0 或更大的整数。',
      'recovery.tokens.label': '终答输出上限',
      'recovery.tokens.unit': 'tokens',
      'recovery.tokens.hint': '强制终答的每次模型请求使用的 maxTokens 上限。默认 4096；输入正整数。',
      'recovery.tokens.error': '请输入大于 0 的整数。',
      'recovery.timeout.label': '终答等待上限',
      'recovery.timeout.unit': '毫秒',
      'recovery.timeout.hint': '强制终答开始后等待完成的时间，超时会取消该终答。默认 45000（45 秒）；输入大于 0 的数字。',
      'recovery.timeout.error': '请输入大于 0 的有效数字。',
      'footer.sync.clean': '与已保存配置一致',
      'footer.sync.dirty': '有未保存的更改',
      'footer.sync.invalid': '请先修正标红的输入项',
      'footer.sync.saving': '正在保存并等待生效…',
      'footer.sync.reconnecting': '正在重新连接并核对配置…',
      'footer.sync.refreshing': '正在刷新状态…',
      'footer.sync.saved': '已保存并生效',
      'footer.sync.reset': '已恢复默认值并生效',
      'footer.note': '保存会通过 DSH 原生配置写入，并重新加载 Think Brake。其他未在本页展示的配置保持不变。',
      'action.save': '保存更改',
      'action.saving': '正在保存…',
      'action.verifying': '正在核对…',
      'action.reset': '恢复默认值',
      'action.resetConfirm': '确认恢复默认值',
      'action.cancel': '取消',
      'reset.confirm': '只把本页的防护模式、检测、N-gram 与恢复回合字段恢复为默认值；其他配置保持不变。',
      'notice.refreshed': '已读取最新状态。',
      'notice.saved': '设置已保存并生效。',
      'notice.savedReconnected': '连接已恢复，设置已保存并生效。',
      'notice.reset': '设置已恢复为默认值并生效。',
      'notice.resetReconnected': '连接已恢复，默认值已保存并生效。',
      'error.network': '无法连接到 DSH 主机，请确认应用仍在运行后重试。',
      'error.transport': '暂时无法访问 Think Brake 的设置服务，本次操作未完成。请重试；若持续出现，请重新加载插件并查看 events.jsonl 中的 settings/rpc-* 记录。',
      'error.forbidden': '当前会话没有管理这些设置的权限。',
      'error.invalid': '配置未通过 DSH 校验，更改未保存。',
      'error.unavailable': 'DSH 原生配置编辑服务当前不可用，更改未保存。',
      'error.saveFailed': 'DSH 没有接受这次更改，更改未保存。',
      'error.rejected': 'DSH 拒绝了这次请求，更改未保存。',
      'error.badResponse': 'DSH 返回了无法识别的状态数据，请重试。',
      'error.notSaved': '已重新读取配置，但主机仍报告保存前的值：本次更改没有生效，草稿已保留。',
      'error.notSavedInterrupted': '连接恢复后，主机仍报告保存前的值：本次更改没有生效，草稿已保留。',
      'warning.pending': '连接曾中断，暂时无法确认设置是否已保存。草稿已保留，请稍后点击「刷新状态」核对。',
      'warning.unconfirmed': '设置请求已发送，但暂时无法确认新值是否生效。草稿已保留，请稍后刷新核对。',
      'warning.changedElsewhere': '重新读取到另一组配置，未能确认本次更改已生效。草稿已保留，请检查后重试。',
    };

    const EN = {
      'nav': 'Think Brake',
      'toolbox.description': 'Tune Think Brake: degeneration detection, optional N-gram calibration, and recovery turns.',
      'header.eyebrow': 'THINK BRAKE',
      'header.title': 'Think Brake',
      'header.intro': 'Stop runaway output when the model starts repeating, flooding whitespace, or writing stop markers while continuing, then let it recover with a bounded final answer.',
      'status.title': 'Runtime status',
      'status.refresh': 'Refresh status',
      'status.refreshing': 'Refreshing…',
      'status.loading': 'Reading Think Brake runtime status and configuration…',
      'status.unavailableTitle': 'Runtime status is temporarily unavailable',
      'status.retry': 'Try again',
      'status.connected': 'Saved configuration loaded',
      'status.configuredNote': 'This shows saved configuration and cumulative counters. Per-session /think commands can still override the automatic brake mode for that session.',
      'metrics.turns': 'Turns counted',
      'metrics.degenerationHits': 'Degeneration hits',
      'metrics.blocks': 'Blocked tool calls',
      'metrics.forcedFinals': 'Forced finals',
      'metrics.finalAnswers': 'Final answers completed',
      'metrics.estimate': 'Estimated steps saved ≈ {steps}',
      'metrics.estimateNote': 'This is a coarse estimate from the step difference after soft-budget hits. It is not a measurement of calls, cost, or model tokens actually saved.',
      'mode.sectionTitle': 'Protection mode',
      'mode.sectionDesc': 'Choose when Think Brake steps in. Saved changes take effect through native DSH configuration.',
      'mode.auto.label': 'Interrupt automatically',
      'mode.auto.badge': 'Default',
      'mode.auto.desc': 'Cancel the current request when degeneration is detected, restrict tools, and automatically attempt bounded recovery.',
      'mode.remind.label': 'Remind only',
      'mode.remind.desc': 'Record and remind without cancelling generation, withdrawing tools, or forcing a final answer.',
      'mode.off.label': 'Off',
      'mode.off.desc': 'Disable automatic detection and braking. A manual /think now can still force a bounded final answer.',
      'budget.label': 'Legacy step and character budget',
      'budget.badge': 'Experimental · off by default',
      'budget.desc': 'Enable the older step, tool-call, character, and timeout budgets to remind or force a final answer at their thresholds. It is off by default; pure degeneration braking does not need it.',
      'detector.sectionTitle': 'Degeneration detection',
      'detector.sectionDesc': 'Character-level rules detect heavy repetition, whitespace floods, and output that keeps going after stop markers.',
      'detector.enabled.label': 'Enable degeneration detection',
      'detector.enabled.badge': 'Recommended',
      'detector.enabled.desc': 'When off, character-level degeneration detection no longer runs or automatically triggers recovery turns.',
      'ngram.sectionTitle': 'Token N-gram calibration (optional)',
      'ngram.sectionDesc': 'Repetition calibration over approximate lexical tokens. It is not real model token probability, and it is off by default.',
      'ngram.enabled.label': 'Enable Token N-gram calibration',
      'ngram.enabled.badge': 'Optional · off by default',
      'ngram.enabled.desc': 'Measure repetition features over a rolling window of approximate lexical tokens. By default it only observes in shadow mode and does not change braking decisions.',
      'ngram.mode.label': 'Calibration mode',
      'ngram.mode.shadow.label': 'Shadow observation (shadow)',
      'ngram.mode.shadow.badge': 'Default',
      'ngram.mode.shadow.desc': 'Only records feature hits; never cancels or forces a final answer. Use it first to calibrate false positives.',
      'ngram.mode.enforce.label': 'Active enforcement (enforce)',
      'ngram.mode.enforce.desc': 'Lets an approximate lexical-loop signal trigger a forced final answer at threshold. It applies only when calibration is enabled and you explicitly choose it.',
      'ngram.mode.disabledHint': 'Mode choices are unavailable while calibration is off; the saved mode is kept. Enable calibration first, then choose whether enforcement is allowed.',
      'ngram.disclaimer': 'Note: DSH exposes text deltas, not model token IDs or probabilities. This splits Latin words, CJK characters, and punctuation approximately; the thresholds are not model confidence.',
      'recovery.sectionTitle': 'Recovery turns',
      'recovery.sectionDesc': 'Bound the attempts, output size, and wait time of forced final answers so recovery does not become another loop.',
      'recovery.attempts.label': 'Maximum recovery attempts',
      'recovery.attempts.unit': 'tries',
      'recovery.attempts.hint': 'Maximum recovery turns after degeneration is triggered. Default 2; 0 disables retries. Enter a non-negative whole number.',
      'recovery.attempts.error': 'Enter a whole number of 0 or more.',
      'recovery.tokens.label': 'Final answer token cap',
      'recovery.tokens.unit': 'tokens',
      'recovery.tokens.hint': 'The maxTokens cap sent with each forced final-answer request. Default 4096. Enter a positive whole number.',
      'recovery.tokens.error': 'Enter a whole number greater than 0.',
      'recovery.timeout.label': 'Final answer wait limit',
      'recovery.timeout.unit': 'ms',
      'recovery.timeout.hint': 'How long a forced final answer may run before it is cancelled. Default 45000 (45 seconds). Enter a number greater than 0.',
      'recovery.timeout.error': 'Enter a valid number greater than 0.',
      'footer.sync.clean': 'Matches saved configuration',
      'footer.sync.dirty': 'Unsaved changes',
      'footer.sync.invalid': 'Fix the highlighted fields first',
      'footer.sync.saving': 'Saving and waiting for it to apply…',
      'footer.sync.reconnecting': 'Reconnecting and verifying configuration…',
      'footer.sync.refreshing': 'Refreshing status…',
      'footer.sync.saved': 'Saved and in effect',
      'footer.sync.reset': 'Defaults restored and in effect',
      'footer.note': 'Saving writes through native DSH configuration and reloads Think Brake. Settings not shown here stay unchanged.',
      'action.save': 'Save changes',
      'action.saving': 'Saving…',
      'action.verifying': 'Verifying…',
      'action.reset': 'Restore defaults',
      'action.resetConfirm': 'Confirm restore defaults',
      'action.cancel': 'Cancel',
      'reset.confirm': 'Restore only the mode, detection, N-gram, and recovery fields on this page to their defaults. Other configuration stays unchanged.',
      'notice.refreshed': 'Latest status loaded.',
      'notice.saved': 'Settings saved and in effect.',
      'notice.savedReconnected': 'Connection recovered; settings saved and in effect.',
      'notice.reset': 'Defaults restored and in effect.',
      'notice.resetReconnected': 'Connection recovered; defaults saved and in effect.',
      'error.network': 'Could not reach the DSH host. Check that the app is still running, then try again.',
      'error.transport': 'Think Brake settings are temporarily unreachable, so this operation did not complete. Retry; if this persists, reload the plugin and check settings/rpc-* in events.jsonl.',
      'error.forbidden': 'This session does not have permission to manage these settings.',
      'error.invalid': 'DSH rejected the configuration during validation. Nothing was saved.',
      'error.unavailable': 'Native DSH configuration editing is unavailable right now. Nothing was saved.',
      'error.saveFailed': 'DSH did not accept this change. Nothing was saved.',
      'error.rejected': 'DSH rejected this request. Nothing was saved.',
      'error.badResponse': 'DSH returned status data this panel could not recognize. Please try again.',
      'error.notSaved': 'Configuration was read again, but the host still reports the previous values. This change did not take effect; your draft is preserved.',
      'error.notSavedInterrupted': 'After the connection recovered, the host still reported the previous values. This change did not take effect; your draft is preserved.',
      'warning.pending': 'The connection was interrupted, so it is not yet possible to confirm whether the settings were saved. Your draft is preserved; refresh status in a moment to verify.',
      'warning.unconfirmed': 'The settings request was sent, but the new values could not be confirmed yet. Your draft is preserved; refresh shortly to verify.',
      'warning.changedElsewhere': 'A different set of settings was read back, so this change could not be confirmed. Your draft is preserved; review it and try again.',
    };

    const STYLES = [
      '.tb-panel{box-sizing:border-box;width:100%;max-width:840px;padding:4px 0 36px;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:14px;line-height:22px;text-align:left;-webkit-font-smoothing:antialiased}',
      '.tb-panel *,.tb-panel *::before,.tb-panel *::after{box-sizing:border-box}',
      '.tb-hero{display:flex;align-items:flex-start;gap:14px;margin:0 0 22px}',
      '.tb-hero-mark{display:grid;place-items:center;flex:none;width:42px;height:42px;border-radius:12px;color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent)}',
      '.tb-eyebrow{margin:0 0 4px;color:var(--dsw-alias-brand-primary);font-size:11px;font-weight:650;line-height:17px;letter-spacing:.09em}',
      '.tb-title{margin:0 0 6px;color:var(--dsw-alias-label-primary);font-size:24px;font-weight:600;line-height:32px;letter-spacing:-.015em}',
      '.tb-lede{max-width:670px;margin:0;color:var(--dsw-alias-label-secondary);font-size:14px;line-height:22px}',
      '.tb-card{overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-base)}',
      '.tb-status-card{margin-bottom:14px}',
      '.tb-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:18px 22px 14px}',
      '.tb-card-title{margin:0;color:var(--dsw-alias-label-primary);font-size:15px;font-weight:600;line-height:23px}',
      '.tb-card-desc{margin:3px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:19px}',
      '.tb-connected{display:inline-flex;align-items:center;gap:6px}',
      '.tb-connected::before{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary);content:""}',
      '.tb-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(112px,1fr));gap:1px;margin:0 22px 14px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-border-l1)}',
      '.tb-metric{display:flex;flex-direction:column;gap:2px;min-width:0;padding:11px 13px 12px;background:var(--dsw-alias-bg-layer-1)}',
      '.tb-metric-value{color:var(--dsw-alias-label-primary);font-size:20px;font-weight:600;line-height:26px;font-variant-numeric:tabular-nums}',
      '.tb-metric-label{overflow:hidden;color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500;line-height:17px;white-space:nowrap;text-overflow:ellipsis}',
      '.tb-status-foot{padding:0 22px 16px}',
      '.tb-estimate{margin:0 0 8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:19px}',
      '.tb-estimate-value{color:var(--dsw-alias-label-primary);font-weight:600;font-variant-numeric:tabular-nums}',
      '.tb-estimate-note{opacity:.9}',
      '.tb-configured-note{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:19px}',
      '.tb-button{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:34px;padding:0 14px;border:1px solid transparent;border-radius:10px;color:var(--dsw-alias-label-primary);background:transparent;font:inherit;font-size:13px;font-weight:600;line-height:20px;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,color .14s ease,filter .14s ease}',
      '.tb-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.tb-button:disabled{opacity:.45;cursor:default}',
      '.tb-button-primary{border-color:transparent;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}',
      '.tb-button-primary:hover:not(:disabled){filter:brightness(1.06)}',
      '.tb-button-secondary{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}',
      '.tb-button-secondary:hover:not(:disabled){background:var(--dsw-alias-bg-layer-1)}',
      '.tb-button-quiet{min-height:32px;padding:0 12px;border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-weight:500}',
      '.tb-button-quiet:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1)}',
      '.tb-button-danger{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent);color:var(--dsw-alias-state-error-primary)}',
      '.tb-button-danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent)}',
      '.tb-spinner{display:inline-block;flex:none;width:12px;height:12px;border:2px solid color-mix(in srgb,currentColor 30%,transparent);border-top-color:currentColor;border-radius:50%;animation:tb-spin .8s linear infinite}',
      '.tb-loading{display:flex;align-items:center;gap:10px;padding:22px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:13px;line-height:21px}',
      '.tb-loading .tb-spinner{width:15px;height:15px}',
      '.tb-error-card{display:flex;align-items:flex-start;gap:12px;padding:20px 22px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 30%,transparent);border-radius:var(--dsw-radius-panel,16px);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,transparent)}',
      '.tb-error-mark{display:grid;place-items:center;flex:none;width:24px;height:24px;border-radius:50%;color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent);font-size:13px;font-weight:700;line-height:24px}',
      '.tb-error-body{flex:1;min-width:0}',
      '.tb-error-title{margin:1px 0 3px;color:var(--dsw-alias-label-primary);font-size:14px;font-weight:600;line-height:22px}',
      '.tb-error-text{margin:0 0 13px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:19px}',
      '.tb-form{display:flex;flex-direction:column;gap:14px}',
      '.tb-section-head{padding:18px 22px 4px}',
      '.tb-section-body{padding:12px 22px 18px}',
      '.tb-fieldset{min-width:0;margin:0;padding:0;border:0}',
      '.tb-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}',
      '.tb-choice-list{display:grid;gap:8px}',
      '.tb-choice-list-compact{grid-template-columns:repeat(2,minmax(0,1fr))}',
      '.tb-choice{position:relative;display:flex;align-items:flex-start;gap:11px;padding:12px 13px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-base);cursor:pointer;transition:border-color .14s ease,background-color .14s ease}',
      '.tb-choice:hover:not(.tb-is-disabled){border-color:var(--dsw-alias-border-l2)}',
      '.tb-choice.tb-is-selected{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 55%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-brand-primary) 6%,var(--dsw-alias-bg-base))}',
      '.tb-choice.tb-is-disabled{cursor:default;opacity:.62}',
      '.tb-radio{flex:none;width:16px;height:16px;margin:3px 0 0;accent-color:var(--dsw-alias-brand-primary);cursor:inherit}',
      '.tb-choice-copy{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.tb-choice-title{display:flex;align-items:center;flex-wrap:wrap;gap:7px;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:21px}',
      '.tb-choice-desc{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:19px}',
      '.tb-badge{display:inline-flex;align-items:center;min-height:19px;padding:0 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1);font-size:10px;font-weight:600;line-height:15px;letter-spacing:.01em;white-space:nowrap}',
      '.tb-toggle-group{margin-top:14px;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.tb-toggle{display:flex;align-items:center;justify-content:space-between;gap:18px;cursor:pointer}',
      '.tb-toggle.tb-is-disabled{cursor:default}',
      '.tb-toggle.tb-is-disabled .tb-toggle-copy{opacity:.62}',
      '.tb-toggle-copy{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.tb-toggle-title{display:flex;align-items:center;flex-wrap:wrap;gap:7px;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:21px}',
      '.tb-toggle-desc{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:19px}',
      '.tb-switch{position:relative;flex:none;width:40px;height:24px}',
      '.tb-switch-input{position:absolute;z-index:1;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}',
      '.tb-switch-input:disabled{cursor:default}',
      '.tb-switch-track{display:block;width:40px;height:24px;padding:3px;border-radius:999px;background:var(--dsw-alias-border-l2);transition:background-color .16s ease}',
      '.tb-switch-thumb{display:block;width:18px;height:18px;border-radius:50%;background:var(--dsw-alias-bg-base);box-shadow:0 1px 2px color-mix(in srgb,var(--dsw-alias-label-primary) 22%,transparent);transition:transform .16s ease}',
      '.tb-switch-input:checked+.tb-switch-track{background:var(--dsw-alias-brand-primary)}',
      '.tb-switch-input:checked+.tb-switch-track .tb-switch-thumb{transform:translateX(16px)}',
      '.tb-switch-input:focus-visible+.tb-switch-track{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.tb-switch-input:disabled+.tb-switch-track{opacity:.5}',
      '.tb-subfieldset{min-width:0;margin:14px 0 0;padding:14px 0 0;border:0;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.tb-subtitle{margin:0 0 10px;padding:0;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600;line-height:19px}',
      '.tb-hint{margin:6px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:19px}',
      '.tb-disclaimer{display:flex;align-items:flex-start;gap:8px;margin:12px 0 0;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:19px}',
      '.tb-disclaimer-mark{display:grid;place-items:center;flex:none;width:16px;height:16px;margin-top:1px;border:1px solid var(--dsw-alias-border-l2);border-radius:50%;font-size:10px;font-weight:700;line-height:14px}',
      '.tb-fields{display:grid}',
      '.tb-field{display:flex;align-items:flex-start;justify-content:space-between;gap:22px;padding:14px 0}',
      '.tb-field:first-child{padding-top:4px}',
      '.tb-field:last-child{padding-bottom:2px}',
      '.tb-field+.tb-field{border-top:1px solid var(--dsw-alias-border-l1)}',
      '.tb-field-copy{flex:1;min-width:0}',
      '.tb-field-label{display:block;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:21px}',
      '.tb-field-control{display:flex;flex-direction:column;align-items:flex-end;flex:none}',
      '.tb-input-wrap{display:inline-flex;align-items:center;overflow:hidden;width:190px;height:34px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}',
      '.tb-input-wrap:focus-within{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 22%,transparent)}',
      '.tb-input-wrap.tb-is-invalid{border-color:var(--dsw-alias-state-error-primary)}',
      '.tb-input-wrap.tb-is-invalid:focus-within{border-color:var(--dsw-alias-state-error-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-error-primary) 22%,transparent)}',
      '.tb-input{flex:1;min-width:0;width:100%;height:100%;margin:0;padding:0 10px 0 12px;border:0;outline:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:500;font-variant-numeric:tabular-nums;text-align:right}',
      '.tb-input:disabled{opacity:.6;cursor:default}',
      '.tb-input-unit{flex:none;padding:0 10px 0 0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:17px;white-space:nowrap}',
      '.tb-field-error{max-width:190px;margin:5px 0 0;color:var(--dsw-alias-state-error-primary);font-size:11px;font-weight:500;line-height:17px;text-align:right}',
      '.tb-footer{overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-base)}',
      '.tb-confirm{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 18px;border-bottom:1px solid var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 6%,var(--dsw-alias-bg-base))}',
      '.tb-confirm-text{flex:1;min-width:0;margin:0;color:var(--dsw-alias-label-primary);font-size:12px;line-height:19px}',
      '.tb-confirm-actions{display:flex;flex:none;align-items:center;gap:8px}',
      '.tb-notice{display:flex;align-items:flex-start;gap:8px;margin:0;padding:11px 18px;border-bottom:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:19px}',
      '.tb-notice.tb-is-success{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 7%,transparent)}',
      '.tb-notice.tb-is-error{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,transparent)}',
      '.tb-notice.tb-is-warning{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 7%,transparent)}',
      '.tb-notice-dot{flex:none;width:6px;height:6px;margin-top:6px;border-radius:50%;background:currentColor}',
      '.tb-actionbar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px 16px;padding:12px 18px;background:var(--dsw-alias-bg-layer-1)}',
      '.tb-sync{display:inline-flex;align-items:center;gap:7px;min-width:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:19px}',
      '.tb-sync-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}',
      '.tb-sync.tb-is-dirty{color:var(--dsw-alias-state-warn-primary)}',
      '.tb-sync.tb-is-dirty .tb-sync-dot{background:var(--dsw-alias-state-warn-primary)}',
      '.tb-sync.tb-is-invalid{color:var(--dsw-alias-state-error-primary)}',
      '.tb-sync.tb-is-invalid .tb-sync-dot{background:var(--dsw-alias-state-error-primary)}',
      '.tb-sync.tb-is-saved{color:var(--dsw-alias-state-success-primary)}',
      '.tb-sync.tb-is-saved .tb-sync-dot{background:var(--dsw-alias-state-success-primary)}',
      '.tb-sync.tb-is-busy{color:var(--dsw-alias-brand-primary)}',
      '.tb-sync.tb-is-busy .tb-sync-dot{background:var(--dsw-alias-brand-primary);animation:tb-pulse 1.2s ease-in-out infinite}',
      '.tb-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-left:auto}',
      '.tb-footnote{margin:12px 3px 0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:18px;opacity:.9}',
      '@keyframes tb-spin{to{transform:rotate(360deg)}}',
      '@keyframes tb-pulse{0%,100%{opacity:1}50%{opacity:.35}}',
      '@media(max-width:640px){.tb-choice-list-compact{grid-template-columns:1fr}.tb-hero{gap:11px}.tb-hero-mark{width:36px;height:36px;border-radius:10px}.tb-title{font-size:21px;line-height:29px}.tb-card-head,.tb-section-head{padding-left:16px;padding-right:16px}.tb-card-head{flex-wrap:wrap}.tb-metrics{margin-left:16px;margin-right:16px}.tb-status-foot{padding-left:16px;padding-right:16px}.tb-section-body{padding:10px 16px 16px}.tb-field{flex-direction:column;gap:8px}.tb-field-control{align-items:flex-start;width:100%}.tb-input-wrap{width:100%;max-width:240px}.tb-field-error{max-width:240px;text-align:left}.tb-confirm{flex-direction:column;align-items:stretch}.tb-confirm-actions{justify-content:flex-end}.tb-notice,.tb-actionbar{padding-left:14px;padding-right:14px}}',
      '@media(prefers-reduced-motion:reduce){.tb-spinner,.tb-sync.tb-is-busy .tb-sync-dot{animation:none}.tb-switch-track,.tb-switch-thumb,.tb-button,.tb-choice{transition:none}}',
    ].join('\n');

    const TOOLBOX_REGISTRY_KEY = "__dshWioaaToolboxV1";
    function toolPanelRegistry() {
      let existing = globalThis[TOOLBOX_REGISTRY_KEY]
      if (existing) return existing
      const tools = new Map()
      const hubs = new Set()
      const listeners = new Set()
      let snapshot = []
      let registrations = 0

      const notify = () => {
        snapshot = Array.from(tools.values()).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id))
        for (const listener of Array.from(listeners)) {
          try {
            listener()
          } catch (error) {
            console.error('[wioaa-toolbox] panel listener failed', error)
          }
        }
      }

      const unmountStandalone = (entry) => {
        if (!entry.standaloneDispose) return
        const dispose = entry.standaloneDispose
        entry.standaloneDispose = null
        dispose()
      }

      const sync = (entry) => {
        if (!tools.has(entry.id)) return
        try {
          if (hubs.size > 0) {
            unmountStandalone(entry)
          } else if (!entry.standaloneDispose) {
            const dispose = entry.mountStandalone()
            entry.standaloneDispose = typeof dispose === 'function' ? dispose : () => {}
          }
        } catch (error) {
          console.error('[wioaa-toolbox] panel registration failed', entry.id, error)
        }
      }

      const created = {
        version: 1,
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        getSnapshot() {
          return snapshot
        },
        hasHub() {
          return hubs.size > 0
        },
        registerTool(entry) {
          if (!entry || typeof entry.id !== 'string' || typeof entry.render !== 'function' || typeof entry.mountStandalone !== 'function') {
            throw new TypeError('Invalid tool panel entry')
          }
          if (tools.has(entry.id)) throw new Error('Duplicate tool panel: ' + entry.id)
          const registered = { ...entry, registrationId: ++registrations, standaloneDispose: null }
          tools.set(entry.id, registered)
          sync(registered)
          notify()
          let active = true
          return () => {
            if (!active) return
            active = false
            if (tools.get(entry.id) === registered) tools.delete(entry.id)
            try {
              unmountStandalone(registered)
            } catch (error) {
              console.error('[wioaa-toolbox] standalone cleanup failed', entry.id, error)
            } finally {
              notify()
            }
          }
        },
        registerHub(id) {
          if (typeof id !== 'string' || id === '') throw new TypeError('Hub id is required')
          if (hubs.has(id)) throw new Error('Duplicate tool hub: ' + id)
          hubs.add(id)
          for (const entry of tools.values()) sync(entry)
          notify()
          let active = true
          return () => {
            if (!active) return
            active = false
            hubs.delete(id)
            if (hubs.size === 0) {
              for (const entry of tools.values()) sync(entry)
            }
            notify()
          }
        },
      }
      Object.defineProperty(globalThis, TOOLBOX_REGISTRY_KEY, { value: created, configurable: true, enumerable: false, writable: false })
      return created
    }

    function isRecord(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function uiConfigOf(value) {
      if (!isRecord(value)) return null;
      const detector = value.detector;
      const tokenNgram = value.tokenNgram;
      if (!MODES.includes(value.mode) || typeof value.budgetEnabled !== 'boolean') return null;
      if (!isRecord(detector) || typeof detector.enabled !== 'boolean') return null;
      if (!Number.isInteger(detector.maxRecoveryAttempts) || detector.maxRecoveryAttempts < 0) return null;
      if (!isRecord(tokenNgram) || typeof tokenNgram.enabled !== 'boolean' || !NGRAM_MODES.includes(tokenNgram.mode)) return null;
      if (!Number.isInteger(value.finalMaxTokens) || value.finalMaxTokens <= 0) return null;
      if (typeof value.finalTimeoutMs !== 'number' || !Number.isFinite(value.finalTimeoutMs) || value.finalTimeoutMs <= 0) return null;
      return {
        mode: value.mode,
        budgetEnabled: value.budgetEnabled,
        detector: { enabled: detector.enabled, maxRecoveryAttempts: detector.maxRecoveryAttempts },
        tokenNgram: { enabled: tokenNgram.enabled, mode: tokenNgram.mode },
        finalMaxTokens: value.finalMaxTokens,
        finalTimeoutMs: value.finalTimeoutMs,
      };
    }

    function formFromConfig(config) {
      return {
        mode: config.mode,
        budgetEnabled: config.budgetEnabled,
        detectorEnabled: config.detector.enabled,
        maxRecoveryAttempts: String(config.detector.maxRecoveryAttempts),
        tokenNgramEnabled: config.tokenNgram.enabled,
        tokenNgramMode: config.tokenNgram.mode,
        finalMaxTokens: String(config.finalMaxTokens),
        finalTimeoutMs: String(config.finalTimeoutMs),
      };
    }

    function parseIntegerInput(value, minimum) {
      const text = String(value).trim();
      if (!/^\d+$/.test(text)) return null;
      const parsed = Number(text);
      return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : null;
    }

    function parsePositiveNumberInput(value) {
      const text = String(value).trim();
      if (!/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
      const parsed = Number(text);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }

    function validateForm(form) {
      const errors = {};
      if (!isRecord(form)) return { ok: false, patch: null, errors: { mode: 'error.invalid' } };
      const attempts = parseIntegerInput(form.maxRecoveryAttempts, 0);
      const maxTokens = parseIntegerInput(form.finalMaxTokens, 1);
      const timeoutMs = parsePositiveNumberInput(form.finalTimeoutMs);
      if (attempts === null) errors.maxRecoveryAttempts = 'recovery.attempts.error';
      if (maxTokens === null) errors.finalMaxTokens = 'recovery.tokens.error';
      if (timeoutMs === null) errors.finalTimeoutMs = 'recovery.timeout.error';
      if (!MODES.includes(form.mode) || typeof form.budgetEnabled !== 'boolean' || typeof form.detectorEnabled !== 'boolean'
        || typeof form.tokenNgramEnabled !== 'boolean' || !NGRAM_MODES.includes(form.tokenNgramMode)) {
        errors.mode = 'error.invalid';
      }
      if (Object.keys(errors).length > 0) return { ok: false, patch: null, errors };
      return {
        ok: true,
        errors,
        patch: {
          mode: form.mode,
          budgetEnabled: form.budgetEnabled,
          detector: { enabled: form.detectorEnabled, maxRecoveryAttempts: attempts },
          tokenNgram: { enabled: form.tokenNgramEnabled, mode: form.tokenNgramMode },
          finalMaxTokens: maxTokens,
          finalTimeoutMs: timeoutMs,
        },
      };
    }

    function sameUiConfig(left, right) {
      if (!left || !right) return false;
      return left.mode === right.mode
        && left.budgetEnabled === right.budgetEnabled
        && left.detector.enabled === right.detector.enabled
        && left.detector.maxRecoveryAttempts === right.detector.maxRecoveryAttempts
        && left.tokenNgram.enabled === right.tokenNgram.enabled
        && left.tokenNgram.mode === right.tokenNgram.mode
        && left.finalMaxTokens === right.finalMaxTokens
        && left.finalTimeoutMs === right.finalTimeoutMs;
    }

    function draftMatchesConfig(draft, config) {
      const checked = validateForm(draft);
      return checked.ok && sameUiConfig(checked.patch, config);
    }

    function formatCount(value) {
      const count = typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
      return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    }

    function snapshotFromValue(value) {
      if (!isRecord(value)) return null;
      const config = uiConfigOf(value.config);
      const defaults = uiConfigOf(value.defaults);
      if (!config || !defaults) return null;
      const supplied = isRecord(value.runtime) ? value.runtime : {};
      const runtime = {};
      for (const key of RUNTIME_KEYS) {
        const count = supplied[key];
        runtime[key] = typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : 0;
      }
      return {
        version: typeof value.version === 'string' ? value.version.slice(0, 40) : '',
        config,
        defaults,
        runtime,
      };
    }

    function rpcFailureKey(error) {
      switch (error && error.code) {
        case 'think-brake/forbidden': return 'error.forbidden';
        case 'think-brake/invalid': return 'error.invalid';
        case 'think-brake/unavailable': return 'error.unavailable';
        case 'think-brake/save-failed': return 'error.saveFailed';
        case 'think-brake/status-failed': return 'error.badResponse';
        default: return 'error.rejected';
      }
    }

    function clientUnavailableError() {
      const error = new Error('The DSH connection is unavailable.');
      error.code = 'client/unavailable';
      return error;
    }

    function callRpc(connection, action, payload, signal) {
      if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') {
        return Promise.reject(clientUnavailableError());
      }
      return connection.rpc.call(RPC_CHANNEL, action, payload || {}, signal);
    }

    function abortError() {
      const error = new Error('Aborted');
      error.name = 'AbortError';
      return error;
    }

    function isAbortError(error, signal) {
      return Boolean(signal && signal.aborted) || (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'));
    }

    function transportFailureKey() {
      return 'error.transport';
    }

    function transportErrorFacts(error) {
      const facts = {};
      if (error && typeof error.name === 'string' && error.name) facts.name = error.name.slice(0, 80);
      if (error && typeof error.code === 'string' && error.code) facts.code = error.code.slice(0, 80);
      if (error && typeof error.status === 'number' && Number.isFinite(error.status)) {
        facts.status = error.status;
      } else if (error && typeof error.message === 'string') {
        // The rc.5 browser RPC client wraps HTTP failures in plain Error messages.
        // Keep only a recognizable status code, never the message or response body.
        const match = /\b(?:HTTP(?:\s+status)?|status(?:\s+code)?)\s*[:=]?\s*([1-5]\d{2})\b/i.exec(error.message);
        if (match) facts.status = Number(match[1]);
      }
      return facts;
    }

    function reportTransportFailure(error, action) {
      try {
        console.error('[think-brake] settings transport error', Object.assign({ action }, transportErrorFacts(error)));
      } catch {
        // Browser diagnostics are best-effort and must never mask the original failure.
      }
    }

    function waitFor(milliseconds, signal) {
      if (signal && signal.aborted) return Promise.reject(abortError());
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(abortError());
        };
        const timer = setTimeout(() => {
          if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
          resolve();
        }, milliseconds);
        if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    async function confirmSavedConfig(options) {
      const call = options.call;
      const target = options.target;
      const baseline = options.baseline;
      const signal = options.signal;
      const schedule = Array.isArray(options.delays) && options.delays.length > 0 ? options.delays : RECONNECT_DELAYS;
      const wait = typeof options.wait === 'function' ? options.wait : waitFor;
      let lastStatus = null;
      let lastFailure = null;
      let lastError = null;
      for (let index = 0; index < schedule.length; index += 1) {
        if (index > 0) await wait(schedule[index - 1], signal);
        if (signal && signal.aborted) throw abortError();
        let result;
        try {
          result = await call(signal);
        } catch (error) {
          if (isAbortError(error, signal)) throw abortError();
          lastError = error;
          continue;
        }
        if (signal && signal.aborted) throw abortError();
        if (result && result.ok === true) {
          const snapshot = snapshotFromValue(result.value);
          if (!snapshot) {
            lastFailure = { code: 'client/malformed' };
            continue;
          }
          lastStatus = snapshot;
          lastFailure = null;
          lastError = null;
          if (sameUiConfig(snapshot.config, target)) {
            return { outcome: 'applied', snapshot, rounds: index + 1 };
          }
          continue;
        }
        if (result && result.ok === false) {
          lastFailure = isRecord(result.error) ? result.error : {};
          if (lastFailure.code === 'think-brake/forbidden' || lastFailure.code === 'think-brake/invalid') {
            return { outcome: 'unconfirmed', error: lastFailure, rounds: index + 1 };
          }
          continue;
        }
        lastFailure = { code: 'client/malformed' };
      }
      if (lastStatus) {
        if (sameUiConfig(lastStatus.config, baseline)) {
          return { outcome: 'unchanged', snapshot: lastStatus, rounds: schedule.length };
        }
        return { outcome: 'different', snapshot: lastStatus, rounds: schedule.length };
      }
      return { outcome: 'unreachable', error: lastFailure || lastError, rounds: schedule.length };
    }

    async function transactSettings(options) {
      const call = options.call;
      const signal = options.signal;
      let interrupted = false;
      try {
        const result = await call(options.action, options.payload, signal);
        if (signal && signal.aborted) throw abortError();
        if (result && result.ok === false) {
          return { outcome: 'rejected', error: isRecord(result.error) ? result.error : {} };
        }
      } catch (error) {
        if (isAbortError(error, signal)) throw abortError();
        if (error && error.code === 'client/unavailable') {
          return { outcome: 'unavailable', error: { code: 'think-brake/unavailable', message: 'The DSH connection is unavailable.' } };
        }
        interrupted = true;
      }
      if (typeof options.onConfirming === 'function') options.onConfirming();
      const confirmed = await confirmSavedConfig({
        call: (nextSignal) => call('status', {}, nextSignal),
        target: options.target,
        baseline: options.baseline,
        signal,
        delays: options.delays,
        wait: options.wait,
      });
      return Object.assign({}, confirmed, { interrupted });
    }

    function noticeForCommit(result, operation) {
      const outcome = result && result.outcome;
      const reset = operation === 'reset';
      if (outcome === 'rejected') return { kind: 'error', key: rpcFailureKey(result.error) };
      if (outcome === 'unavailable') return { kind: 'error', key: 'error.unavailable' };
      if (outcome === 'applied') {
        const reconnected = Boolean(result.interrupted);
        if (reset) return { kind: 'success', key: reconnected ? 'notice.resetReconnected' : 'notice.reset' };
        return { kind: 'success', key: reconnected ? 'notice.savedReconnected' : 'notice.saved' };
      }
      if (outcome === 'unchanged') {
        return { kind: 'error', key: result.interrupted ? 'error.notSavedInterrupted' : 'error.notSaved' };
      }
      if (outcome === 'different') return { kind: 'warning', key: 'warning.changedElsewhere' };
      if (outcome === 'unconfirmed') return { kind: 'warning', key: 'warning.unconfirmed' };
      return { kind: 'warning', key: 'warning.pending' };
    }

    function initialClientState() {
      const defaults = uiConfigOf(FALLBACK_DEFAULTS);
      const runtime = {};
      for (const key of RUNTIME_KEYS) runtime[key] = 0;
      return {
        phase: 'loading',
        saved: null,
        defaults,
        runtime,
        version: '',
        draft: formFromConfig(defaults),
        notice: null,
        loadError: null,
      };
    }

    function clientReducer(state, action) {
      switch (action.type) {
        case 'status/start':
          if (state.saved) return Object.assign({}, state, { notice: null });
          return Object.assign({}, state, { phase: 'loading', loadError: null, notice: null });
        case 'status/loaded': {
          const clean = action.forceDraft === true || !state.saved || draftMatchesConfig(state.draft, state.saved);
          return Object.assign({}, state, {
            phase: 'ready',
            saved: action.snapshot.config,
            defaults: action.snapshot.defaults,
            runtime: action.snapshot.runtime,
            version: action.snapshot.version,
            draft: clean ? formFromConfig(action.snapshot.config) : state.draft,
            notice: action.notice || null,
            loadError: null,
          });
        }
        case 'status/failed':
          if (!state.saved) {
            return Object.assign({}, state, { phase: 'unavailable', loadError: action.errorKey || 'error.network', notice: null });
          }
          return Object.assign({}, state, { phase: 'ready', loadError: null, notice: { kind: 'error', key: action.errorKey || 'error.network' } });
        case 'draft/changed':
          return Object.assign({}, state, { draft: action.draft, notice: null });
        case 'notice/set':
          return Object.assign({}, state, { notice: action.notice || null });
        default:
          return state;
      }
    }

    function BrakeIcon() {
      return h('svg', {
        viewBox: '0 0 24 24',
        width: 22,
        height: 22,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M12 3.1 19.2 6v5.3c0 4.3-2.8 7.5-7.2 9.6-4.4-2.1-7.2-5.3-7.2-9.6V6L12 3.1Z' }),
      h('path', { d: 'M9.2 9.3v5.4M14.8 9.3v5.4' }));
    }

    function ThinkBrakePanel(props) {
      const t = props.t;
      const connection = props.connection;
      const [state, dispatch] = React.useReducer(clientReducer, undefined, initialClientState);
      const [busy, setBusy] = React.useState(null);
      const [confirmReset, setConfirmReset] = React.useState(false);
      const aliveRef = React.useRef(true);
      const operationRef = React.useRef(null);

      const finishOperation = function (controller) {
        if (operationRef.current !== controller) return;
        operationRef.current = null;
        if (aliveRef.current) setBusy(null);
      };

      const loadStatus = async function (controller, announce) {
        const result = await callRpc(connection, 'status', {}, controller.signal);
        if (!aliveRef.current || controller.signal.aborted) return;
        if (result && result.ok === true) {
          const snapshot = snapshotFromValue(result.value);
          if (snapshot) {
            dispatch({
              type: 'status/loaded',
              snapshot,
              notice: announce ? { kind: 'info', key: 'notice.refreshed' } : null,
            });
          } else {
            dispatch({ type: 'status/failed', errorKey: 'error.badResponse' });
          }
        } else {
          dispatch({ type: 'status/failed', errorKey: rpcFailureKey(result && result.error) });
        }
      };

      React.useEffect(function () {
        aliveRef.current = true;
        const controller = new AbortController();
        operationRef.current = controller;
        setBusy('refresh');
        dispatch({ type: 'status/start' });
        (async function () {
          try {
            await loadStatus(controller, false);
          } catch (error) {
            if (!aliveRef.current || isAbortError(error, controller.signal)) return;
            reportTransportFailure(error, 'status');
            dispatch({ type: 'status/failed', errorKey: transportFailureKey(error) });
          } finally {
            finishOperation(controller);
          }
        })();
        return function () {
          aliveRef.current = false;
          controller.abort();
          if (operationRef.current === controller) operationRef.current = null;
        };
      }, []);

      const startRefresh = function () {
        if (operationRef.current) return;
        const controller = new AbortController();
        operationRef.current = controller;
        setBusy('refresh');
        setConfirmReset(false);
        dispatch({ type: 'status/start' });
        (async function () {
          try {
            await loadStatus(controller, true);
          } catch (error) {
            if (!aliveRef.current || isAbortError(error, controller.signal)) return;
            reportTransportFailure(error, 'status');
            dispatch({ type: 'status/failed', errorKey: transportFailureKey(error) });
          } finally {
            finishOperation(controller);
          }
        })();
      };

      const commit = function (action, payload, target, baseline) {
        if (operationRef.current || !baseline) return;
        const controller = new AbortController();
        operationRef.current = controller;
        setBusy('save');
        setConfirmReset(false);
        dispatch({ type: 'notice/set', notice: null });
        (async function () {
          try {
            const result = await transactSettings({
              call: (nextAction, nextPayload, signal) => callRpc(connection, nextAction, nextPayload, signal),
              action,
              payload,
              target,
              baseline,
              signal: controller.signal,
              onConfirming: function () {
                if (aliveRef.current && operationRef.current === controller) setBusy('reconnect');
              },
            });
            if (!aliveRef.current || controller.signal.aborted) return;
            const notice = noticeForCommit(result, action);
            if (result.outcome === 'applied') {
              dispatch({ type: 'status/loaded', snapshot: result.snapshot, notice, forceDraft: true });
            } else if (result.outcome === 'unchanged' || result.outcome === 'different') {
              dispatch({ type: 'status/loaded', snapshot: result.snapshot, notice });
            } else {
              dispatch({ type: 'notice/set', notice });
            }
          } catch (error) {
            if (!aliveRef.current || isAbortError(error, controller.signal)) return;
            reportTransportFailure(error, action);
            dispatch({ type: 'notice/set', notice: { kind: 'error', key: transportFailureKey(error) } });
          } finally {
            finishOperation(controller);
          }
        })();
      };

      const changeDraft = function (patch) {
        if (operationRef.current) return;
        setConfirmReset(false);
        dispatch({ type: 'draft/changed', draft: Object.assign({}, state.draft, patch) });
      };

      const submit = function (event) {
        event.preventDefault();
        if (operationRef.current || !state.saved) return;
        const checked = validateForm(state.draft);
        if (!checked.ok || sameUiConfig(checked.patch, state.saved)) return;
        commit('save', { patch: checked.patch }, checked.patch, state.saved);
      };

      const askReset = function () {
        if (operationRef.current) return;
        setConfirmReset(true);
        dispatch({ type: 'notice/set', notice: null });
      };

      const confirmResetNow = function () {
        if (operationRef.current || !state.saved) return;
        commit('reset', {}, state.defaults, state.saved);
      };

      const checked = validateForm(state.draft);
      const dirty = state.saved ? !checked.ok || !sameUiConfig(checked.patch, state.saved) : false;
      const formDisabled = busy !== null || state.phase !== 'ready';
      const atDefaults = checked.ok && sameUiConfig(checked.patch, state.defaults) && sameUiConfig(state.saved, state.defaults);
      const resetAllowed = state.phase === 'ready' && Boolean(state.saved) && busy === null && !atDefaults;
      const canSave = state.phase === 'ready' && Boolean(state.saved) && busy === null && checked.ok && dirty;

      let syncKey = 'footer.sync.clean';
      let syncKind = '';
      if (busy === 'refresh') {
        syncKey = 'footer.sync.refreshing';
        syncKind = ' tb-is-busy';
      } else if (busy === 'save') {
        syncKey = 'footer.sync.saving';
        syncKind = ' tb-is-busy';
      } else if (busy === 'reconnect') {
        syncKey = 'footer.sync.reconnecting';
        syncKind = ' tb-is-busy';
      } else if (!checked.ok) {
        syncKey = 'footer.sync.invalid';
        syncKind = ' tb-is-invalid';
      } else if (dirty) {
        syncKey = 'footer.sync.dirty';
        syncKind = ' tb-is-dirty';
      } else if (state.notice && state.notice.kind === 'success'
        && (state.notice.key === 'notice.reset' || state.notice.key === 'notice.resetReconnected')) {
        syncKey = 'footer.sync.reset';
        syncKind = ' tb-is-saved';
      } else if (state.notice && state.notice.kind === 'success') {
        syncKey = 'footer.sync.saved';
        syncKind = ' tb-is-saved';
      }

      const renderToggle = function (options) {
        return h('label', { className: 'tb-toggle' + (options.disabled ? ' tb-is-disabled' : ''), htmlFor: options.id },
          h('span', { className: 'tb-toggle-copy' },
            h('span', { className: 'tb-toggle-title' },
              options.label,
              options.badge ? h('span', { className: 'tb-badge' }, options.badge) : null),
            h('span', { className: 'tb-toggle-desc' }, options.description)),
          h('span', { className: 'tb-switch' },
            h('input', {
              id: options.id,
              className: 'tb-switch-input',
              type: 'checkbox',
              role: 'switch',
              checked: options.checked,
              disabled: options.disabled,
              onChange: function (event) { options.onChange(event.target.checked); },
            }),
            h('span', { className: 'tb-switch-track', 'aria-hidden': 'true' },
              h('span', { className: 'tb-switch-thumb' }))));
      };

      const renderNumberField = function (options) {
        const errorKey = checked.errors[options.name];
        const describedBy = options.id + '-hint' + (errorKey ? ' ' + options.id + '-error' : '');
        return h('div', { className: 'tb-field' },
          h('div', { className: 'tb-field-copy' },
            h('label', { className: 'tb-field-label', htmlFor: options.id }, options.label),
            h('p', { className: 'tb-hint', id: options.id + '-hint' }, options.hint)),
          h('div', { className: 'tb-field-control' },
            h('span', { className: 'tb-input-wrap' + (errorKey ? ' tb-is-invalid' : '') },
              h('input', {
                id: options.id,
                className: 'tb-input',
                type: 'text',
                inputMode: options.inputMode,
                autoComplete: 'off',
                spellCheck: false,
                value: options.value,
                disabled: formDisabled,
                'aria-invalid': errorKey ? 'true' : 'false',
                'aria-describedby': describedBy,
                onChange: function (event) { changeDraft({ [options.name]: event.target.value }); },
              }),
              h('span', { className: 'tb-input-unit', 'aria-hidden': 'true' }, options.unit)),
            errorKey ? h('p', { id: options.id + '-error', className: 'tb-field-error', role: 'alert' }, t(errorKey)) : null));
      };

      let content;
      if (state.phase === 'loading') {
        content = h('div', { className: 'tb-loading', role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'tb-spinner', 'aria-hidden': 'true' }),
          h('span', null, t('status.loading')));
      } else if (state.phase === 'unavailable') {
        content = h('div', { className: 'tb-error-card', role: 'alert' },
          h('span', { className: 'tb-error-mark', 'aria-hidden': 'true' }, '!'),
          h('div', { className: 'tb-error-body' },
            h('p', { className: 'tb-error-title' }, t('status.unavailableTitle')),
            h('p', { className: 'tb-error-text' }, t(state.loadError || 'error.network')),
            h('button', {
              type: 'button',
              className: 'tb-button tb-button-primary',
              disabled: busy !== null,
              onClick: startRefresh,
            }, busy === 'refresh' ? t('status.refreshing') : t('status.retry'))));
      } else {
        const statusCard = h('section', { className: 'tb-card tb-status-card', 'aria-labelledby': 'tb-status-title' },
          h('div', { className: 'tb-card-head' },
            h('div', null,
              h('h3', { id: 'tb-status-title', className: 'tb-card-title' }, t('status.title')),
              h('p', { className: 'tb-card-desc' }, h('span', { className: 'tb-connected' }, t('status.connected')))),
            h('button', {
              type: 'button',
              className: 'tb-button tb-button-quiet',
              disabled: busy !== null,
              'aria-busy': busy === 'refresh' ? 'true' : 'false',
              onClick: startRefresh,
            },
            busy === 'refresh' ? h('span', { className: 'tb-spinner', 'aria-hidden': 'true' }) : null,
            busy === 'refresh' ? t('status.refreshing') : t('status.refresh'))),
          h('div', { className: 'tb-metrics', role: 'group', 'aria-label': t('status.title') },
            METRIC_FIELDS.map(function (item) {
              return h('div', { key: item[0], className: 'tb-metric' },
                h('span', { className: 'tb-metric-value' }, formatCount(state.runtime[item[0]])),
                h('span', { className: 'tb-metric-label' }, t(item[1])));
            })),
          h('div', { className: 'tb-status-foot' },
            h('p', { className: 'tb-estimate' },
              h('span', { className: 'tb-estimate-value' }, t('metrics.estimate').replace('{steps}', formatCount(state.runtime.estimatedSavedSteps))),
              ' ',
              h('span', { className: 'tb-estimate-note' }, t('metrics.estimateNote'))),
            h('p', { className: 'tb-configured-note' }, t('status.configuredNote'))));

        const modeSection = h('section', { className: 'tb-card', 'aria-labelledby': 'tb-mode-title' },
          h('div', { className: 'tb-section-head' },
            h('h3', { id: 'tb-mode-title', className: 'tb-card-title' }, t('mode.sectionTitle')),
            h('p', { className: 'tb-card-desc' }, t('mode.sectionDesc'))),
          h('div', { className: 'tb-section-body' },
            h('fieldset', { className: 'tb-fieldset', disabled: formDisabled },
              h('legend', { className: 'tb-sr-only' }, t('mode.sectionTitle')),
              h('div', { className: 'tb-choice-list' },
                MODES.map(function (mode) {
                  const selected = state.draft.mode === mode;
                  return h('label', {
                    key: mode,
                    className: 'tb-choice' + (selected ? ' tb-is-selected' : '') + (formDisabled ? ' tb-is-disabled' : ''),
                  },
                  h('input', {
                    className: 'tb-radio',
                    type: 'radio',
                    name: 'tb-mode',
                    value: mode,
                    checked: selected,
                    disabled: formDisabled,
                    onChange: function () { changeDraft({ mode }); },
                  }),
                  h('span', { className: 'tb-choice-copy' },
                    h('span', { className: 'tb-choice-title' },
                      t('mode.' + mode + '.label'),
                      mode === 'auto' ? h('span', { className: 'tb-badge' }, t('mode.auto.badge')) : null),
                    h('span', { className: 'tb-choice-desc' }, t('mode.' + mode + '.desc'))));
                }))),
            h('div', { className: 'tb-toggle-group' },
              renderToggle({
                id: 'tb-budget-enabled',
                label: t('budget.label'),
                badge: t('budget.badge'),
                description: t('budget.desc'),
                checked: state.draft.budgetEnabled,
                disabled: formDisabled,
                onChange: function (value) { changeDraft({ budgetEnabled: value }); },
              }))));

        const detectorSection = h('section', { className: 'tb-card', 'aria-labelledby': 'tb-detector-title' },
          h('div', { className: 'tb-section-head' },
            h('h3', { id: 'tb-detector-title', className: 'tb-card-title' }, t('detector.sectionTitle')),
            h('p', { className: 'tb-card-desc' }, t('detector.sectionDesc'))),
          h('div', { className: 'tb-section-body' },
            renderToggle({
              id: 'tb-detector-enabled',
              label: t('detector.enabled.label'),
              badge: t('detector.enabled.badge'),
              description: t('detector.enabled.desc'),
              checked: state.draft.detectorEnabled,
              disabled: formDisabled,
              onChange: function (value) { changeDraft({ detectorEnabled: value }); },
            })));

        const ngramModeDisabled = formDisabled || !state.draft.tokenNgramEnabled;
        const ngramSection = h('section', { className: 'tb-card', 'aria-labelledby': 'tb-ngram-title' },
          h('div', { className: 'tb-section-head' },
            h('h3', { id: 'tb-ngram-title', className: 'tb-card-title' }, t('ngram.sectionTitle')),
            h('p', { className: 'tb-card-desc' }, t('ngram.sectionDesc'))),
          h('div', { className: 'tb-section-body' },
            renderToggle({
              id: 'tb-ngram-enabled',
              label: t('ngram.enabled.label'),
              badge: t('ngram.enabled.badge'),
              description: t('ngram.enabled.desc'),
              checked: state.draft.tokenNgramEnabled,
              disabled: formDisabled,
              onChange: function (value) { changeDraft({ tokenNgramEnabled: value }); },
            }),
            h('fieldset', { className: 'tb-subfieldset', disabled: ngramModeDisabled },
              h('legend', { className: 'tb-subtitle' }, t('ngram.mode.label')),
              h('div', { className: 'tb-choice-list tb-choice-list-compact' },
                NGRAM_MODES.map(function (mode) {
                  const selected = state.draft.tokenNgramMode === mode;
                  return h('label', {
                    key: mode,
                    className: 'tb-choice' + (selected ? ' tb-is-selected' : '') + (ngramModeDisabled ? ' tb-is-disabled' : ''),
                  },
                  h('input', {
                    className: 'tb-radio',
                    type: 'radio',
                    name: 'tb-ngram-mode',
                    value: mode,
                    checked: selected,
                    disabled: ngramModeDisabled,
                    onChange: function () { changeDraft({ tokenNgramMode: mode }); },
                  }),
                  h('span', { className: 'tb-choice-copy' },
                    h('span', { className: 'tb-choice-title' },
                      t('ngram.mode.' + mode + '.label'),
                      mode === 'shadow' ? h('span', { className: 'tb-badge' }, t('ngram.mode.shadow.badge')) : null),
                    h('span', { className: 'tb-choice-desc' }, t('ngram.mode.' + mode + '.desc'))));
                })),
              !state.draft.tokenNgramEnabled && state.phase === 'ready'
                ? h('p', { className: 'tb-hint' }, t('ngram.mode.disabledHint'))
                : null),
            h('p', { className: 'tb-disclaimer' },
              h('span', { className: 'tb-disclaimer-mark', 'aria-hidden': 'true' }, 'i'),
              h('span', null, t('ngram.disclaimer')))));

        const recoverySection = h('section', { className: 'tb-card', 'aria-labelledby': 'tb-recovery-title' },
          h('div', { className: 'tb-section-head' },
            h('h3', { id: 'tb-recovery-title', className: 'tb-card-title' }, t('recovery.sectionTitle')),
            h('p', { className: 'tb-card-desc' }, t('recovery.sectionDesc'))),
          h('div', { className: 'tb-section-body' },
            h('div', { className: 'tb-fields' },
              renderNumberField({
                name: 'maxRecoveryAttempts',
                id: 'tb-max-recovery',
                label: t('recovery.attempts.label'),
                hint: t('recovery.attempts.hint'),
                unit: t('recovery.attempts.unit'),
                inputMode: 'numeric',
                value: state.draft.maxRecoveryAttempts,
              }),
              renderNumberField({
                name: 'finalMaxTokens',
                id: 'tb-final-max-tokens',
                label: t('recovery.tokens.label'),
                hint: t('recovery.tokens.hint'),
                unit: t('recovery.tokens.unit'),
                inputMode: 'numeric',
                value: state.draft.finalMaxTokens,
              }),
              renderNumberField({
                name: 'finalTimeoutMs',
                id: 'tb-final-timeout',
                label: t('recovery.timeout.label'),
                hint: t('recovery.timeout.hint'),
                unit: t('recovery.timeout.unit'),
                inputMode: 'decimal',
                value: state.draft.finalTimeoutMs,
              }))));

        const footer = h('div', { className: 'tb-footer' },
          confirmReset ? h('div', { className: 'tb-confirm', role: 'group', 'aria-label': t('action.reset') },
            h('p', { className: 'tb-confirm-text' }, t('reset.confirm')),
            h('div', { className: 'tb-confirm-actions' },
              h('button', {
                type: 'button',
                className: 'tb-button tb-button-secondary',
                disabled: busy !== null,
                onClick: function () { setConfirmReset(false); },
              }, t('action.cancel')),
              h('button', {
                type: 'button',
                className: 'tb-button tb-button-danger',
                disabled: busy !== null,
                onClick: confirmResetNow,
              }, t('action.resetConfirm')))) : null,
          state.notice ? h('p', {
            className: 'tb-notice tb-is-' + state.notice.kind,
            role: state.notice.kind === 'error' ? 'alert' : 'status',
            'aria-live': state.notice.kind === 'error' ? 'assertive' : 'polite',
          },
          h('span', { className: 'tb-notice-dot', 'aria-hidden': 'true' }),
          h('span', null, t(state.notice.key))) : null,
          h('div', { className: 'tb-actionbar' },
            h('span', { className: 'tb-sync' + syncKind, role: 'status', 'aria-live': 'polite' },
              h('span', { className: 'tb-sync-dot', 'aria-hidden': 'true' }),
              h('span', null, t(syncKey))),
            h('div', { className: 'tb-actions' },
              !confirmReset ? h('button', {
                type: 'button',
                className: 'tb-button tb-button-secondary',
                disabled: !resetAllowed,
                onClick: askReset,
              }, t('action.reset')) : null,
              h('button', {
                type: 'submit',
                className: 'tb-button tb-button-primary',
                disabled: !canSave,
              }, busy === 'save' ? t('action.saving') : busy === 'reconnect' ? t('action.verifying') : t('action.save')))));

        const form = h('form', {
          className: 'tb-form',
          onSubmit: submit,
          noValidate: true,
          'aria-busy': busy !== null ? 'true' : 'false',
        }, modeSection, detectorSection, ngramSection, recoverySection, footer);

        content = h(React.Fragment, null, statusCard, form);
      }

      return h('section', {
        className: 'tb-panel',
        'data-dsh-think-brake': '',
        'aria-labelledby': 'tb-title',
      },
      h('header', { className: 'tb-hero' },
        h('span', { className: 'tb-hero-mark' }, h(BrakeIcon)),
        h('div', null,
          h('p', { className: 'tb-eyebrow' }, t('header.eyebrow') + (state.version ? ' · v' + state.version : '')),
          h('h2', { id: 'tb-title', className: 'tb-title' }, t('header.title')),
          h('p', { className: 'tb-lede' }, t('header.intro')))),
      content);
    }

    return {
      inject: ['connection', 'slots', 'locale'],
      apply(ctx) {
        ctx.effect(function () {
          return ctx.locale.register(NS, { zh: ZH, en: EN });
        }, 'think-brake: dictionaries');
        const t = ctx.locale.bind(NS);
        const connection = ctx.connection;
        ctx.effect(function () {
          const style = document.createElement('style');
          style.setAttribute('data-dsh-think-brake-style', '');
          style.textContent = STYLES;
          document.head.appendChild(style);
          return function () { style.remove(); };
        }, 'think-brake: styles');
        const registry = toolPanelRegistry();
        ctx.effect(function () {
          return registry.registerTool({
            id: 'think-brake',
            order: 61,
            label: function () { return t('nav'); },
            description: function () { return t('toolbox.description'); },
            render: function () { return h(ThinkBrakePanel, { t, connection }); },
            mountStandalone: function () {
              return ctx.slots.inject('settings.section', function () {
                return ctx.slots.register({
                  name: 'settings.section',
                  id: 'think-brake',
                  order: 61,
                  label: function () { return t('nav'); },
                  locale: NS,
                }, function ThinkBrakeSettingsSlot() {
                  return h(ThinkBrakePanel, { t, connection });
                });
              });
            },
          });
        }, 'think-brake: toolbox panel');
      },
      __dshThinkBrakeInternals: {
        MESSAGES: { zh: ZH, en: EN },
        STYLES,
        RPC_CHANNEL,
        RECONNECT_DELAYS,
        MODES,
        NGRAM_MODES,
        FALLBACK_DEFAULTS,
        toolPanelRegistry,
        uiConfigOf,
        formFromConfig,
        parseIntegerInput,
        parsePositiveNumberInput,
        validateForm,
        sameUiConfig,
        draftMatchesConfig,
        formatCount,
        snapshotFromValue,
        rpcFailureKey,
        transportFailureKey,
        transportErrorFacts,
        callRpc,
        waitFor,
        confirmSavedConfig,
        transactSettings,
        noticeForCommit,
        initialClientState,
        clientReducer,
        ThinkBrakePanel,
      },
    };
  },
});
