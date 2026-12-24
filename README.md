# Think Brake（dsh-think-brake）

给 DeepSeek Harness（DSH）加一个**生成退化刹车**：持续接收模型流，识别“已经失控却还在继续”的输出；命中后中断当前生成、从恢复回合的模型请求里撤掉工具，并要求模型用已有信息重新给出简短回答。

> 独立实现，受公开的 DSH 防过想/防循环插件思路启发，不是任何上游项目的下载包或复制件。当前版本 `0.4.0`。

## 它截断什么

默认截断信号**不是思考长度、上下文占用或正常耗时**。一段很长的正常推理不会被截断。默认检测四类退化：

1. **短窗高重复**
   - 在推理和可见输出中取样，默认最近 2,000 字符；连续空白折叠成单空格、转小写后检查 24 字滑动片段。
   - 样本至少 240 字符，片段唯一率 ≤ 38% 且同一片段至少出现 4 次时命中。覆盖复读句子、重复段落、单字/短语刷屏。
2. **带间隔的大段重复**
   - 补足短窗和严格周期检测之间的盲区：大段文本被变化内容隔开、不能逐字周期匹配，但整体高度重复时仍会命中。
   - 默认在最近 16,384 字符中，至少 65% 的字符属于出现至少 3 次的 24 字片段，且连续重复片段覆盖至少 480 字符，每增 256 字符检查一次。已由严格周期检测覆盖的文本不重复判定。
3. **空白灌水**
   - 检查最近 320 字符：至少 64 字符、非空白字符占比 ≤ 8%，并且至少 24 个换行或 96 个空白字符。空格、Tab、CR、NBSP 都计入，正常缩进与段落空行不会触发。
4. **终止词出现却不停（仅可见输出）**
   - 默认词表包含 `stopped`、`final`、`stop`、`halt`、`halted`、`finished`、`最终答案`、`最终回答`、`停止`、`结束`、`完毕`，以及 `[END]`、`[STOP]`、`<END>`、`</final>`、`<|endoftext|>`、`FINAL_ANSWER`、`=== END ===` 等哨兵。
   - 普通终止词**单独占一行**（仅允许词后标点）或哨兵独占一行，并且后面仍继续生成至少 96 字符时命中。同一终止词独占一行重复至少 3 次也命中；正常句子、`const final`、`return final ? final : final;` 等代码不命中。
   - **只看真正对外显示的文本，不看隐藏思考。** 推理中出现 “final”“stopped” 或讨论终止词不会中断正常编码；隐藏推理中出现空白灌水、短窗重复或带间隔的大段重复仍会被检测，因为它们不依赖终止词的语义。

所有检测只读取本次实际流出的 delta，不扫描用户输入、工具输出或整份历史。流式状态按 Agent 隔离。已经流出的文本无法从界面撤回，刹车只阻断后续生成。

## 可选：近似 token N-Gram（默认关闭）

默认只使用上面的字符级硬规则。`tokenNgram` 是**非默认开启**的第二层退化特征，适合先用影子模式在真实模型负载上校准，再按风险偏好显式启用：

- DSH `0.3.0-rc.4` 的流只提供 `text-delta` / `reasoning-delta` 文本，不提供模型 token ID、tokenizer 或 logprobs；delta 大小也不等于模型 token。因此 `lexical-v1` 是确定性的**近似词法 tokenizer**：拉丁字母/数字/下划线连续段转小写为一个 token，CJK 单字为一个 token，空白和标点作为分隔且不计入 token，跨 delta 的词最多缓存 64 字符直到边界。它不是模型 token 级概率有效性判断。
- 每个配置通道独立维护最近 `windowTokens=160` 个 token 的滚动窗口。至少观察 `minTokens=48` 个后，初次及每新增 `checkEveryTokens=8` 个 token 检查 4-token 滑动片段。
- 默认阈值：同一 4-gram 至少出现 `minOccurrences=3` 次；最长连续重复段至少覆盖 `minRepeatedTokens=48` 个 token；窗口中至少 `minRepeatedRatio=0.65` 的 4-gram 属于出现至少 3 次的片段。达到阈值需同时满足三项，且不会因为大小写、空白或标点变化就漏掉同一词法循环。它不替代精确字符周期/覆盖检测。
- `enabled: false`（默认）时完全不创建分析器。`enabled: true` 默认仍是 `mode: shadow`：只写校准数据，不取消、不排队恢复、不改变命中统计。若显式设 `mode: enforce`，达到阈值可由词法循环触发 `forceFinal`；`auto` 下复用同一套有界恢复/撤工具，取消原因 `think-brake: degeneration-token-ngram`。`remind` 只提醒并可锁存该命中供切换 `auto` 时处理，`off` 不分析。
- 默认只分析 `channels: [reasoning]`，避免把正常可见代码、格式化表格或列表误作复读；可显式加 `visible` 或只分析可见输出。同一 delta 同时命中字符规则和 token N-Gram时，**硬规则先执行且原因/归因优先**；token 影子模式下硬规则仍照常兜底。
- 窗口、原始 token 序列和计数均按通道有界保存，日志只输出聚合特征，不输出词法 token 文本。

推荐校准流程：

1. 设置 `enabled: true`、保持 `mode: shadow`、`logLevel: debug`，用平时的任务负载运行一段时间。
2. 在 `events.jsonl` 查看 `token-ngram/features`（debug，逐检查点）与 `token-ngram/would-trigger`（warn，首次越阈，`enforced: false`）；在 `metrics.json` 的每轮 `tokenNgram` 看 `checks`、`wouldTriggerChecks`、`maxRepeatedRatio`、`minUniqueRatio`、`maxLongestRepeatedTokens`、`maxOccurrences`、`totalTokens`。
3. 对照每个 `wouldTrigger` 回合原文，区分真正循环与正常模板/代码复读，再调整阈值或通道。阈值可用 `windowTokens`、`minTokens`、`checkEveryTokens`、`ngramSize`、`minOccurrences`、`minRepeatedTokens`、`minRepeatedRatio` 配置；校验要求 `ngramSize >= 2`、`minTokens >= ngramSize`，窗口/最小重复长度有界，`minOccurrences >= 2`，重复比例在 `(0, 1]`。
4. 只有校准后的负载才设 `mode: enforce`；此时 `would-trigger` 的 `enforced: true` 表示实际进入刹车，字符/空白规则继续独立兜底。`late: true` 表示直到回合关闭冲刷尾词才发现，只用于统计、不会再取消已结束回合。

## 命中后发生什么

1. 当前请求收到 DSH hook 取消：`think-brake: degeneration-repetition`、`think-brake: degeneration-whitespace`、`think-brake: degeneration-stop-marker`，或显式启用 token N-Gram 强制模式后的 `think-brake: degeneration-token-ngram`。
2. 原轮结束为 `aborted` / `incomplete`。
3. `auto` 模式排入恢复回合：明确告诉模型上一段因何被中止，要求丢弃退化续写，不要重复、刷空白或在写出终止词后继续。
4. 恢复请求撤掉全部工具（`tools.restrict({ allow: [] })`），并施加 `finalMaxTokens=4096`、`finalMaxSteps=1`、`finalTimeoutMs=45000` 的有界回答限制。恢复期间所有工具调用被拒绝，仅最终回答可用。
5. 若恢复回答再次退化，最多再排一次恢复（默认最多 2 个恢复回合）。全部失败后不再续接，避免无限重试。新的普通用户任务重置这一轮的恢复计数。

`remind` 模式只提醒，不取消生成、不撤工具，因此不能当作硬止损。`auto` 下已经进入强制收尾后，晚到的授权、debounce 清零或提示刷新都不能把状态退回 `remind` 或重新开放工具。

## 命令与模式

| 命令 | 作用 |
| --- | --- |
| `/think` 或 `/think status` | 查看模式、本轮统计与累计命中 |
| `/think on` / `/think auto` | 检测并自动截断、恢复（默认） |
| `/think remind` | 只检测并提醒，不取消、不撤工具、不自动终答 |
| `/think off` | 关闭检测和自动拦截 |
| `/think now` | 立即强制有界收尾（不受 `off` 限制） |
| `/think history` | 查看最近回合记录 |
| `/stop-thinking ...` | `/think` 的别名 |

整条普通用户消息是 `stop braking` / `don't overthink` / `keep it simple` / `别压了` / `别想太多` / `简单点` 时关闭当前 Agent 的自动模式；是 `resume braking` / `think carefully` / `恢复压制` / `恢复刹车` / `仔细想` 时恢复 `auto`。模式按 Agent 隔离。

## 安装

需要支持插件与 bundle 的 DSH（本仓库开发与验证环境为本机 `0.3.0-rc.4`）。

```powershell
git clone https://github.com/wioaa/dsh-think-brake.git
dsh plugin --profile desktop add link:<path-to-dsh-think-brake>
```

也可在 DSH 插件管理界面选择本地目录。升级源码后，在插件管理里停用再启用，或重新加载插件。插件只处理新到达的流，不追溯已生成的内容。

## 配置

编辑 profile 的 `cordis.patch.yml` 或通过插件配置注入；未写的字段用默认值。核心默认值：

```yaml
- id: think-brake
  config:
    mode: auto
    budgetEnabled: false
    injectSteeringMessages: false
    detector:
      enabled: true
      minObserveChars: 96
      checkEveryChars: 12
      repeatWindowChars: 2000
      repeatMinChars: 240
      repeatNGramChars: 24
      repeatMaxUniqueRatio: 0.38
      repeatMinOccurrences: 4
      repeatCoverageWindowChars: 16384
      repeatCoverageCheckEveryChars: 256
      repeatCoverageMinChars: 480
      repeatCoverageMinRepeatedRatio: 0.65
      repeatCoverageMinOccurrences: 3
      longRepeatWindowChars: 32768
      longRepeatMinMatchChars: 160
      whitespaceWindowChars: 320
      whitespaceMinChars: 64
      whitespaceMaxNonWhitespaceRatio: 0.08
      whitespaceMinNewlines: 24
      whitespaceMinBlankChars: 96
      stopMarkerWindowChars: 2000
      stopMarkers: [stopped, final, stop, halted, halt, finished, 最终答案, 最终回答, 停止, 结束, 完毕, "[END]", "[STOP]", "<END>", "</final>", "<|endoftext|>", FINAL_ANSWER, "=== END ==="]
      stopMarkerMinRepeats: 3
      stopMarkerContinueChars: 96
      maxRecoveryAttempts: 2
    tokenNgram:
      enabled: false
      mode: shadow
      channels: [reasoning]
      tokenizer: lexical-v1
      ngramSize: 4
      windowTokens: 160
      minTokens: 48
      checkEveryTokens: 8
      minOccurrences: 3
      minRepeatedTokens: 48
      minRepeatedRatio: 0.65
    finalTimeoutMs: 45000
    finalMaxTokens: 4096
    finalMaxSteps: 1
    finalFollowupWaitMs: 15000
    maxHistory: 200
    metricsDir: ""
    loggingEnabled: true
    logLevel: info
    logDir: ""
    logMaxBytes: 2097152
    logMaxFiles: 5
```

常用调参：

- 想更早截断稀疏的大段复读：降低 `repeatCoverageMinRepeatedRatio`、`repeatCoverageMinChars` 或 `repeatCoverageMinOccurrences`。更敏感也更容易把正常模板化正文算进去；不建议把最小长度压到很小。
- 想减少空白/短窗重复误伤：提高相应阈值或最小观察字符数。要允许正常长代码排版，不要只看换行数量。
- `repeatCoverageWindowChars` 决定稀疏重复证据保留多久；检查执行频率由 `repeatCoverageCheckEveryChars` 控制，更小更及时、开销更高。
- `maxRecoveryAttempts: 0` 时命中后只取消、不恢复；`1` 表示只恢复一次。
- `finalTimeoutMs` 会取消超时的恢复回合，不会另开自由生成回合；输出被 token 上限截断会保持未完成状态，不伪装成完成。
- `tokenNgram.enabled` 默认 `false`；仅测试可选特征时可先 `enabled: true` + `mode: shadow`，真实负载校准后才改 `mode: enforce`。默认阈值只是保守起点，不是跨模型通用最优值。
- 若显式启用旧的可选预算模式 `budgetEnabled: true`，可再配置 `softSteps`、`hardSteps`、`softToolCalls`、`hardToolCalls`、`reasoningCharBudget`、`reasoningSoftRatio`、`shortPromptChars`、`shortSoftSteps`、`shortHardSteps`、`shortMultiplier`、`complexMultiplier`、`shellGrace`、`repeatAllowance`、`maxSteersPerTurn`、`maxBlockedAttempts`、`requestTimeoutMs`、`softTurnMs`、`hardTurnMs`。它默认关闭，纯粹的退化刹车不需要它。

### 工具分类

需要区分只读和写入时，依次应用：**显式 `writeTools` 优先**；同名同时出现在 `readOnlyTools` 时按写入处理。显式 `readOnlyTools` 优先于动作词启发式，例如 `open` 是显式只读，而 `terminal_open` 仍可因名称被归为写类。未列出的名字再检查动作词（如 `edit`、`write`、`delete`、`create`、`update`、`send`）。未知工具**不会**被当成只读：名称含写入动作的未知工具归为写入并触发复杂度升级；其余未知工具仍可能按旧预算策略放行，但不是安全保证。在旧预算硬阶段，明确只读工具会被拒绝，写入/构建工具可继续，直到同一调用的重复额度用尽；进入强制收尾后则拒绝**所有**工具，无论名称如何。

工具分类只是旧预算阶段的启发式，不能替代宿主权限。原生工具根会因 `tools.restrict({ allow: [] })` 隐藏全部工具；PTC 工具集可能仍向模型通告 `run_code`，但 `run_code` 的执行前 guard 会拒绝它，不会因仍被列出而绕过最终收尾。判断实际保护请以 guard 与宿主沙箱为准，不要只看请求中的工具声明。

## 结构化日志

默认开启。日志写到 `logDir/events.jsonl`；`logDir` 为空时写到插件存储目录（本机为 `$DSH_HOME/think-brake/events.jsonl`）。

- 每行一条 JSON：时间 `ts`、级别 `level`、事件名 `event`、进程内序号 `seq`、`pid` 及事件字段。
- 级别：`debug`、`info`、`warn`、`error`；`loggingEnabled: false` 可整体关闭。
- 默认单个文件最大 2 MiB、最多保留 5 个历史文件，超出后轮转为 `.1`…`.5`；可调 `logMaxBytes`、`logMaxFiles`（以及 `logLevel`）。
- 覆盖生命周期：插件安装/加载/卸载、命令、模式切换、回合开始与关闭、退化命中与归因、强制收尾及撤销点、定时器、请求取消、恢复回答入队/受控取消、步数阈值、工具放行/拒绝、steering 入队/刷新/注入/丢弃、回合与持久化结果。`stream/frame` 只记帧类型与长度，并在处理后记录是否命中、是否触发强制收尾；需逐帧链路时用 `logLevel: debug`。
- 启用可选 token N-Gram 后，`token-ngram/features`（debug）记录每次检查的窗口/片段数、唯一率、重复覆盖率、最长重复段、重复次数与 `wouldTrigger`；首次越阈写 `token-ngram/would-trigger`（warn），带 `ngramMode`、`operatingMode`、`enforced` 和 `late`，不写入词法 token 原文。影子模式下 `enforced: false` 表示只校准；硬规则先命中或被 `remind`/`off` 约束时也不会伪称已强制执行。
- 只记录元数据，不记录原始思考/回答文本、用户消息正文、工具参数或环境值。`plugin/loaded` 记录检测/恢复/日志配置摘要和工具名单大小；未知子命令统一记为 `other`，不回显原始参数。递归脱敏敏感字段名及常见变体（token、authorization、prompt、content、文本/输出/推理内容、arguments/args/rawArgs、command、env、headers、messages 等）；`promptChars`、`reasoningChars`、`outputChars`、`maxTokens` 等有限数值统计仍保留。字符串最长 512 字符、数组最多 32 项、对象最多 64 键、深度最多 5 层。
- 日志写入失败**不会中断生成**：错误降级为宿主警告，默认最多每 60 秒一次，并统计被抑制的告警次数。日志是观测辅助，不保证磁盘故障时零丢失，也不应当作安全审计账本。

示例（字段随事件变化）：

```json
{"turnId":"t2","mode":"auto","event":"mode/changed","ts":"2026-12-25T04:00:00.000Z","level":"info","seq":4,"pid":1234}
{"turnId":"t2","reason":"degeneration-whitespace","event":"cancel/requested","ts":"2026-12-25T04:00:01.000Z","level":"info","seq":7,"pid":1234}
{"turnId":"t2","attempt":1,"event":"followup/queued","ts":"2026-12-25T04:00:01.100Z","level":"info","seq":9,"pid":1234}
```

## 统计与源码

默认写 `$DSH_HOME/think-brake/metrics.json`（`metricsDir` 可覆盖）。每轮记录 `tier`、`steps`、`reasoningChars`、`outputChars`、`degenerationTriggered`、`degenerationReason`、`recoveryAttempt`、`finalOutcome`、`incomplete` 等；强制收尾不会伪造软/硬预算命中次数或节省步数。显式启用 `tokenNgram` 时，回合记录另含 `tokenNgram` 聚合（`mode`、`tokenizer`、`totalTokens`、`checks`、`wouldTriggerChecks`、`maxRepeatedRatio`、`minUniqueRatio`、`maxLongestRepeatedTokens`、`maxOccurrences`），关闭时保持原记录形状、不新增字段。

- `detector.js`：纯流式字符级硬规则。短窗重复保留流式增量索引；带间隔的大段重复在尾窗做覆盖统计；终止词使用独立可见尾窗，隐藏推理绕过终止词语义检测。
- `token-ngram.js`：默认关闭的可选近似词法 tokenizer、按通道有界滑窗的 N-Gram 特征和影子/强制阈值。
- `config.js`：默认配置、校验、混合工具分类。
- `engine.js`：每 Agent/回合状态机、退化归因、恢复队列、工具 guard、统计；可选旧预算模式。
- `index.js`：Cordis/DSH 接线、取消请求、恢复排队、工具撤除、定时器与权限、日志落点。
- `logger.js`：有界轮转、脱敏、失败降级的 JSONL 事件日志。
- `metrics.js`：原子写入统计。
- `test/*.test.mjs`：检测器、近似 token N-Gram、引擎、宿主接线、日志和配置回归。

## 验证

```powershell
npm test
```

当前验证记录：`node --test` 共 **93 项全部通过**，覆盖字符检测器边界与误报、通道隔离、可选 token N-Gram 配置/词法切分/正常代码与变体标点循环/影子与强制模式、自然语言恢复入口、`off` 后不分析尾词、恢复/超时/延迟提示竞争、工具分类优先级、PTC 风格未知工具、JSONL 变体脱敏与轮转、写失败降级，以及真实插件入口的日志与故障注入。

同时在真实 DSH `0.3.0-rc.4` 无头运行时上用确定性本地 mock 模型验证了 `0.4.0`：

- `tokenNgram.enabled: true` + 默认 `mode: shadow`：重复词法循环在字符硬规则未命中的样本上产生 4 次特征检查、1 次 `would-trigger`（`enforced: false`），回合正常 `completed`，可见回答完整；零退化命中、零取消、零强制收尾，metrics 记录真实 token/特征计数，日志不含原始词句。
- 同一负载显式切到 `mode: enforce`：字符硬规则仍未命中，而 `token-ngram` 以 `enforced: true` 触发 `degeneration-token-ngram`；原请求被 `think-brake: degeneration-token-ngram` hook 取消，恢复请求实际 `tools=0`、`maxTokens=256`（测试配置），最终回答完成；软/硬预算命中与估算节省步数保持 0。
- 之前同一运行时的字符硬规则验证（带间隔大段复读中止恢复、含隐藏推理终止词的正常回答不误伤）仍由字符检测回归与既有真实运行证据覆盖。

mock 用于可控契约回归，不代表真实模型上的误报率已经统计完毕；默认阈值及可选 token N-Gram 阈值仍应结合你的模型与工作负载观察。可选分析器开启后在约 56 万字符未越阈的合成负载上完成约 1.2 万次检查耗时约 0.9 秒（本机 Node 单次基准，仅说明有界工作量，不是生产延迟承诺）；关闭时不创建窗口或做词法分析。

## 调研与设计边界

设计前查阅了公开项目 [dsh-think-brake](https://github.com/liuyong0426/dsh-think-brake)、[dsh-stop-overthinking](https://github.com/jigugumiao/dsh-stop-overthinking)、[dsh-loop-guard](https://github.com/MrWeiCodes/dsh-loop-guard)、[dsh-loop-breaker](https://github.com/CHIP-PHILO-GH/dsh-loop-breaker) 的说明，以了解这一需求常见的止损目标；没有找到可安装成品，也未复制或运行其代码。本实现按后续澄清，以“识别退化并阻断继续生成”为主，不以限制思考长度为目标。

已知边界：

- 不撤回已经显示的内容；回滚历史属于另一项能力。
- 识别行为模式而非语义；不重复的胡说、很短就结束的复读不会被认出。阈值人为压低会增加正常列表与模板正文的误报。
- 极长或经过改写、打散、摘要式循环可能落出短窗/大段覆盖规则；单块超过约 10,922 字符的严格周期也超出默认周期尾窗。
- token N-Gram 默认关闭，启用后使用的 `lexical-v1` 是近似词法切分，不是真实模型 token、概率或语义有效性；CJK 按字切分、拉丁词按连续字母数字切分，代码标识符/缩写/其他语言的实际 token 边界可能不同。影子阈值未对真实模型做大规模误报率统计；显式 `enforce` 可能对重复代码、模板正文产生额外误报，应先校准。
- 日志脱敏按字段名和大小做尽力保护，不能保证识别自由文本里混入的秘密；内部调用只传元数据，不要主动把原始对象或秘密放入事件字段。
- 不提供网页仪表盘或侧栏图表；状态命令、`metrics.json`、`events.jsonl` 是观测入口。
