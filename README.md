# Think Brake（dsh-think-brake）

给 DeepSeek Harness（DSH）加一个**生成退化刹车**：一边接收模型流，一边识别“已经失控却还在继续”的输出；命中后立刻中断当前生成、从恢复回合的模型请求里撤掉工具，并要求模型重新停下来，用已有信息给出简短回答。

> 独立自研的 DSH Host 插件，不是任何上游插件的下载包或复制件。当前版本 `0.2.0`，在本机 DSH `0.3.0-rc.4` 上实测。

## 它截断什么

默认截断信号**不是思考长度、上下文占用或正常耗时**。一段 10,000 字但内容正常的推理不会被自动截断。默认检测三类退化：

1. **高度重复**
   - 在当前回合生成的推理和可见文本中滚动取样，默认最近 2,000 字符。
   - 把连续空白折叠成单空格、转小写后，检查 24 字滑动片段。
   - 默认样本至少 240 字符，片段唯一率 ≤ 38% 且同一片段至少出现 4 次时命中。可识别复读句子、重复段落、单字/短语刷屏，包括文本与推理中的退化。
   - 另有一条**长块周期检测**：逐字符增量处理新输出，用滚动哈希索引窗口内每个 32 字符片段曾出现的位置；当同一片段再次出现且距离落在 `[80, 10,922]` 周期范围时，逐个候选周期向前逐字符核对，确认最近连续三个完整块是否完全相同（哈希只负责找候选，不把哈希碰撞当作命中）。它是流式的、不靠定时采样：在第三个副本最后一个字符到达的当下就判定，即使同一批输出随后立刻接了正常散文，或下一批才追加额外文本，也不会丢失证据。因此 700、1,162、3,000 甚至 10,922 字符且内部不重复的段落都会在第三份写满时被截断，块内含有多个相同页脚也不影响；仅重复两次不触发。周期小于 80 的短循环由上面的 24 字片段检测负责。
2. **空白灌水**
   - 检查最近 320 字符，默认至少 64 字符且非空白字符占比 ≤ 8%；同时满足“至少 24 个换行（LF 或 CR）”或“至少 96 个空白字符”时命中。
   - 空格、Tab、CR、NBSP 等纯空白灌水都能识别，不只 LF。正常代码缩进和普通段落空行不会触发。
3. **终止词出现却不停**
   - 默认词表：`stopped`、`final`、`stop`、`halt`、`halted`、`finished`、`最终答案`、`最终回答`、`停止`、`结束`、`完毕`，以及 `[END]`、`[STOP]`、`<END>`、`</final>`、`<|endoftext|>`、`FINAL_ANSWER`、`=== END ===` 等哨兵。
   - 模型**单独占一行**写出普通终止词（仅允许词后标点；不会剥离 `#`、`**`、反引号等 Markdown 装饰），或某条哨兵**单独占一行**后，仍继续生成至少 96 字符 → 命中。
   - **独占一行**、只由同一个终止词重复至少 3 次并用空白或有限分隔符（`, . ! ， 。 ！ 、 … — -`）隔开组成的一行（如 `final, final, final`，或很长的一整行重复标记），在换行后仍继续生成至少 96 字符 → 命中；整行重复次数不设上限。不同词如 stopped / final / halted 各出现一次不会拼成一个重复；正常句子、代码 `const final = normalize(final); return final;`、`const final = final + final;`、`return final ? final : final;`、`normalize(final, final, final);` 都不命中。不换行的连续 `stopped stopped ...` 灌水由重复检测处理。
   - 普通句子里偶尔出现 “final result”、“the server stopped”，代码里的 `const stopped`、`const final`，以及行内提及 `<|endoftext|>` 都不命中；标记出现在最后且模型确实停下，也不命中。

三类检测均针对本次实际流出的 delta；不会扫描用户输入、工具输出或整份历史上下文来误伤长任务。

## 命中后发生什么

1. 当前模型请求收到 DSH hook 取消：`think-brake: degeneration-repetition`、`think-brake: degeneration-whitespace` 或 `think-brake: degeneration-stop-marker`。
2. 已经流出的前缀无法从显示记录里撤回，但后续生成被截断；原轮标记为 `aborted` / `incomplete`。
3. 插件自动排入恢复回合，消息会明确告诉模型：上一段因哪种退化被中止，丢弃退化续写，不要重复内容、刷空行，也不要在写出 `stopped` / `final` 后继续。
4. 恢复回合的模型请求实际带有 `tools=[]`（通过 DSH `tools.restrict({ allow: [] })` 撤掉全部工具），输出上限 `finalMaxTokens=4096`，步数上限 `finalMaxSteps=1`，整轮超时 `finalTimeoutMs=45000ms`。
5. 若恢复回答再次退化，会再次截断并再给一次恢复机会。默认 `maxRecoveryAttempts=2`，即最多排队 **2 次恢复回答**；第 3 次仍失控时只取消、不再续接，避免无限重启。用户发出新的普通任务后计数重置。

这是“预算刹车 + 恢复重试”的实现，重点在止损和让模型重新输出正常终答，而不是只发一条提醒却让退化继续。

## 命令与会话模式

| 命令 | 作用 |
| --- | --- |
| `/think` 或 `/think status` | 查看模式、是否命中退化、输出字符数、累计命中统计 |
| `/think on` / `/think auto` | `auto`：检测并自动截断、恢复（默认） |
| `/think remind` | 只检测提醒，不取消、不撤工具、不自动终答 |
| `/think off` | 关闭退化检测和自动拦截 |
| `/think now` | 当前还没命中时手动要求立即收尾；沿用工具撤除和有界终答机制 |
| `/think history` | 最近回合记录 |
| `/stop-thinking ...` | `/think` 的别名 |

整条用户消息是 `stop braking` / `don't overthink` / `keep it simple` / `别压了` / `别想太多` / `简单点` 时关闭当前 Agent 的自动模式；是 `resume braking` / `think carefully` / `恢复压制` / `恢复刹车` / `仔细想` 时恢复 `auto`。模式按 Agent 隔离，不影响别的会话。

`remind` 仍会计算命中，并在下一次模型调用前通过系统提示提醒模型停止退化；打开 `injectSteeringMessages` 还会插入一条用户侧提醒。它不会中断生成，因此不能当作硬止损使用。`off` 完全不检测；显式 `/think now` 是手动指令，不受 `off` 限制。

## 安装与启用

源码目录：[I:\DS_Workplace\dsh-think-brake](I:\DS_Workplace\dsh-think-brake)。

本机 DSH 已按本地 bundle 安装。重新安装或从命令行注册并在 DSH CLI 可用时：

```powershell
dsh plugin --profile desktop add link:I:\DS_Workplace\dsh-think-brake
```

也可在 DSH 插件管理界面从本地目录安装。开发或升级本目录后，在插件管理里停用再启用即可重新加载入口。插件只对新加载的 Agent 或重新启用的当前 Agent 生效，不会追溯之前已经生成的流。

## 配置

编辑 profile 的 `cordis.patch.yml`（或通过 DSH 的插件配置注入）。下面是全部与退化检测相关的默认值；未写的字段使用默认值。

```yaml
- id: think-brake
  config:
    mode: auto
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
    finalTimeoutMs: 45000
    finalMaxTokens: 4096
    finalMaxSteps: 1
    finalFollowupWaitMs: 15000
    maxHistory: 200
    metricsDir: ""
```

调参提示：

- **更早截断复读**：调高 `repeatMaxUniqueRatio`（例如从 `0.38` 调到 `0.45`）会放宽唯一率门槛，更容易命中；调低则更严格。提高 `repeatMinOccurrences` 也会更严格。`repeatMinChars` 控制至少观察多少内容才判定。
- **空白灌水**：调高 `whitespaceMaxNonWhitespaceRatio` 会放宽对非空白字符的限制，更容易命中；上调 `whitespaceMinNewlines` / `whitespaceMinBlankChars` 会减少对正常格式化文本的影响。要保留正常长代码排版，不要只看换行或空白数量，比值与最小字符数会一起判断。
- **长块重复**：`longRepeatWindowChars` 是保存的原始尾窗，须至少容纳 3 个循环块（默认 32,768 可识别周期 80–10,922 字符的循环）；`longRepeatMinMatchChars` 决定短周期下界（约等于其一半；默认 160 对应 80），同时要求三个完整副本完全一致。更长的段落循环可增大尾窗；增大尾窗会增加每个 Agent 的状态内存与索引开销。
- **终止词**：用 `stopMarkers` 增删词；英文整词按词边界匹配，不区分大小写。普通单词必须独占一行、只以允许的空白或分隔标点连续出现达到 `stopMarkerMinRepeats` 次（整行可以很长，次数越多仍只会越明确）；独立单词行/哨兵或重复标记行要在后面继续生成 `stopMarkerContinueChars` 才判定。
- `maxRecoveryAttempts: 0` 时第一次命中只取消、不续接；`1` 表示截断后只恢复一次。
- `finalTimeoutMs` 会取消超时的最终/恢复回合，但不会再附送新的自由生成回合；输出过长会失败并保留未完成状态。
- `maxHistory` 控制保留轮数；统计每 10 秒以及回合结束落盘，快速失败时卸载也会尝试保存。

### 统计

默认写 `$DSH_HOME/think-brake/metrics.json`；`metricsDir` 非空时写 `<metricsDir>/metrics.json`。每轮记录 `tier`、`steps`、`reasoningChars`、`outputChars`、`degenerationTriggered`、`degenerationReason`、`recoveryAttempt`、`finalOutcome`、`incomplete` 等。`totals.degenerationHits` 是命中的回合数，`finalAnswers` 是成功完成的恢复/最终回合数，`forcedFinal` 只对该回合本身启用强制终答时为真，不把最初被中止的原轮混算进去。

## 源码结构

- `detector.js`：纯流式退化检测器及参数校验；维护滚动尾窗、空白比、终止词状态和重复片段统计。
- `config.js`：配置默认值与校验、内置工具分类。
- `engine.js`：每 Agent/回合状态机、软硬阈值（旧预算为可选）、退化归因、恢复队列、统计。
- `index.js`：真实 Cordis/DSH 接线：读取流帧、取消请求、排入恢复消息、限制最终请求 token、用 `tools.restrict({ allow: [] })` 撤去全部工具、清理定时器与权限。
- `metrics.js`：原子替换写入统计文件。
- `package.json`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`LICENSE`：插件清单和资源。
- `test/*.test.mjs`：检测器、引擎和伪宿主接线测试。

## 验证记录

```powershell
& 'C:\Users\yohaq\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe' --test `
  'I:\DS_Workplace\dsh-think-brake\test\detector.test.mjs' `
  'I:\DS_Workplace\dsh-think-brake\test\engine.test.mjs' `
  'I:\DS_Workplace\dsh-think-brake\test\index.test.mjs'
```

**自动化测试：58 个全部通过**；其中 22 个检测器单测覆盖：正常长文本/代码缩进/普通代码中的不同终止词/正常句中同词多次出现/`const final = final + final;`/`return final ? final : final;`/`normalize(final, final, final);`/Markdown 标题/行内哨兵不误报，中文与英文重复、长段落循环（700 字块按 7、100 字分片；3,000 字块；1,162 字块含 7 个相同页脚，按 166/332/1,162/整段一次推送；三副本后紧跟正常散文不被冲掉；第三个副本完成当下即命中），空格/Tab/CR/NBSP 空白灌水，独占一行的重复标记（含 20 词长行，单次或分两次追加均命中）、独立行与哨兵终止标记，以及恢复重试上限和真实 provider 事件契约。

**在本机真实 DSH `0.3.0-rc.4` 无头运行时 + 确定性本地 mock 模型上实测（隔离的临时 `DSH_HOME`）：**

| mock 流 | DSH 实际结果 |
| --- | --- |
| 推理循环输出 `I should inspect every possibility before answering.` | 原轮 `turn_end` 为 `aborted` / hook / `degeneration-repetition`；自动接上恢复回合，mock 实际收到 `isFinalNotice=true`、`tools=0`、`maxTokens=256`；恢复输出 `FINAL_ANSWER_OK`，`turn_end completed` |
| 推理连续输出大量 `\n` | 原轮因 `degeneration-whitespace` 中止；恢复请求 `tools=0`、`maxTokens=256`，正常完成 |
| 推理连续写出 20 次相同的 700 字符唯一文本块 | 第 3 个副本时原轮因 `degeneration-repetition` 中止；恢复请求 `tools=0`、`maxTokens=256`，正常完成 |
| 可见文本先写出独立一行 `stopped`，之后继续输出不同的散文 | 原轮因 `degeneration-stop-marker` 中止；恢复请求 `tools=0`、`maxTokens=256`，正常完成 |
| 恢复回合也继续复读 | 恰好原轮 + 2 个恢复回合被中止，之后不再排第 4 个请求；统计 `recoveryAttempt=1,2,3`，最后两轮 `finalOutcome=not-answered`，没有无限重试 |

真实 DSH 运行时验证证明事件钩子、取消、权限撤除、自动续接与上限循环都接通。模型提供方是用于可控复现的本地 mock，不是计费网络模型；真实模型的阈值/误报率仍需按实际体验调节。

## 原调研与可选预算模式

早期在公开网页读过 [dsh-think-brake](https://github.com/liuyong0426/dsh-think-brake)、[dsh-stop-overthinking](https://github.com/jigugumiao/dsh-stop-overthinking)、[dsh-loop-guard](https://github.com/MrWeiCodes/dsh-loop-guard)、[dsh-loop-breaker](https://github.com/CHIP-PHILO-GH/dsh-loop-breaker) 的说明。找到公开源码但未找到可直接安装的成品包；本插件未复制或运行第三方代码。后续按你的澄清，默认策略改为退化检测，旧的长度/步数预算不默认启用。

如确实还想试验旧策略，可显式加 `budgetEnabled: true`；保留的字段有 `softSteps: 12`、`hardSteps: 24`、`softToolCalls: 20`、`hardToolCalls: 44`、`reasoningCharBudget: 9000`、`reasoningSoftRatio: 0.5`、`shortPromptChars: 80`、`shortSoftSteps: 6`、`shortHardSteps: 12`、`shortMultiplier: 0.5`、`complexMultiplier: 2.5`、`shellGrace: 1.6`、`repeatAllowance: 2`、`maxSteersPerTurn: 3`、`maxBlockedAttempts: 40`、`requestTimeoutMs: 90000`、`softTurnMs: 300000`、`hardTurnMs: 600000`。开启后旧机制会与退化检测并行：达到预算时仍可能按长度/步数/时间强制终答或拦截只读工具；想要纯粹的退化截断应保持 `budgetEnabled: false`。

## 已知边界

- 只能截断尚未发生的生成；已经显示出来的重复前缀不会从 UI 记录或会话历史中删除。清理这些历史内容属于另一项回滚能力。
- 识别的是生成行为模式，不是语义理解；很短就结束的重复、或完全不重复的胡说不会被重复检测认出。不要单纯为了压低 `repeatMinChars` 到很小，否则正常列表、格式化输出可能误报。
- 长块周期检测保存的原始尾窗有限（默认 32KiB）：单个循环块超过 10,922 字符、或整块不完全相同且短片段也不重复时，不会保证命中；可增大 `longRepeatWindowChars`（约需 ≥ 3 × 目标周期）换取更大覆盖范围。
- 提前中止只能阻止后续生成；已经流到界面的内容不会撤回或改写历史。是否要自动删掉已显示片段属于 UI/会话回滚范围。
- `remind` 不强行止损；真正需要阻断请用 `auto`，需要人工判断时可先使用 `/think now`。
- 不提供上游那种网页仪表盘或侧栏图表；状态、历史和 `metrics.json` 是观测入口。
- 本机默认启用 `auto`，会影响新加载的会话。若正在手工观察模型行为，可先 `/think remind` 或 `/think off`。
