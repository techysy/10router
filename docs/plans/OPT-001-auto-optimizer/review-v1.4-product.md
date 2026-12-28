# OPT-001 实时规则化 v1.4 产品评审

> 评审对象：`local/optimizer-v1.8.7-new`，tip `a7c21d45`（阶段一 `ab4efb0a`、阶段二 `3acea8f1`、阶段三 `a7c21d45`）。
>
> 评审依据：`realtime-pipeline-v1.4.md`、`rule-engine-v1.3.md`、`plan.md`、`docs/验收清单.md` 的 `OPT-RE01`～`OPT-RE09`。
>
> 评审方式：代码静态走查 + 既有测试断言阅读；本沙箱未安装 `node_modules`，未执行 vitest。`node scripts/check-open-sse-boundary.mjs` 已执行并通过。
>
> 结论口径：本文只回答“是否符合设计意图、闭环是否成立、哪些必须改”，不评价代码风格，不改代码。

## 0. 结论摘要

**整体结论：不建议按“v1.4 闭环完成”验收。**

理想路径（组合请求、已配置分析模型、规则未过期、未触发归档冷却）可以走通“报错 → 未命中 → 异步 AI → 写规则 → 下次命中”的主链路，分析记录也能落库。但当前有 **5 条 P0** 会让用户直接感知“没生效 / 又乱了 / 钱花了没结果”，不修完不宜宣称闭环：

| 优先级 | 问题 | 用户感知 |
|---|---|---|
| P0-1 | 只有组合/Fusion 请求进入规则引擎，单模型直连报错完全不参与匹配与 AI 解析 | “我直接调模型报错，规则一条都没学” |
| P0-2 | 规则键仍含 `action`，且 `matchJson` 是整段覆盖、不合并条件组 | 同供应商同类别不同错误互相覆盖，规则“学了 A 忘了 B” |
| P0-3 | TTL 命中不续期；规则过期归档后，重新学习先调 AI、再被 7 天归档冷却拒绝 | 连续错误 24 小时后失去保护，之后 7 天只烧 token 不恢复 |
| P0-4 | 历史分析记录没有落 `jobId`；任务页仍显示永远为空的“候选” | 按 job 查不到逐条记录，跑完任务像“什么都没发生” |
| P0-5 | 旧的定时 AI 分析仍在调度器与设置页运行，与“历史只手动触发”冲突 | 用户没点按钮，后台仍可能分析/改路由/耗 token |

另有 7 条 P1（失败与配额提示、成本可见、记录可查性、日志链路、撤回恢复、任务可靠性、AI 输出语义与策略映射）建议在本轮收尾或紧随一轮完成，否则“能用”但“不敢用”。

**可接受的部分**：异步不阻塞请求、同签名单飞、模板优先、限流不落持久规则、非法正则拒绝、分析记录表 additive 迁移、空查询返回空数组、归档不硬删、`open-sse` 边界未越界。这些可以保留，不作为阻塞项。

---

## 1. 用户四步流程走查

| 步骤 | 实际入口 | 状态是否可见 | 失败提示 | 结论 |
|---|---|---|---|---|
| 1. 报错即匹配 | 自动，无按钮；仅组合/Fusion 失败分支 | 只有 `RULE_MISS`/`RULE_HIT` 日志（且采样），页面无“最近一次匹配”状态 | 基本没有 | **半通**：单模型直连不进入；用户不知道规则是否在工作 |
| 2. 未命中即 AI | 自动，跟在步骤 1 后异步执行 | 分析记录页签可见终态 | 只在记录表里看到 `ai_failed`/`skipped_quota` 等原始代码，无横幅、无重试按钮 | **半通**：失败/配额耗尽没有可操作提示 |
| 3. 历史「筛错-去重-查规则-分析」 | 规则引擎页 → “Cold-start Candidates”页签 → 选范围 → 开 AI 开关 → Start | 有 job 状态，但只显示总数/签名数/Passed/Rejected/Cooldown only | 失败只有一句“Analysis task failed”，无原因；AI 开关默认关闭 | **不通**：四段统计不展示、候选永远为空、jobId 不落到记录 |
| 4. 每条日志可查 | 规则引擎页 → “Analysis Records”页签 | 可按 source/result/signature/jobId 过滤 | 无记录时只有空表 | **半通**：只记录“发生了解析”的终态，命中规则/单飞合并/缓存命中不落记录；jobId 过滤对历史记录失效；无 traceId、无原始日志、无 token、无 AI 输出 |

### 1.1 用户实际会怎么点

1. 在“基础设置”打开优化器总开关，配置“AI 分析模型”。
2. 触发一次组合请求报错 → 日志里有 `RULE_MISS`，但页面没有提示。
3. 等几秒 → “分析记录”里出现一条 `rule_created`，规则页出现一条新规则。
4. 再报一次同签名错误 → 组合路径命中，单模型直连仍然不命中。
5. 去“Cold-start Candidates”跑历史：默认 AI 关闭，未知签名只得到 `skipped_no_model`；打开 AI 后任务完成，但“Candidates: 0 / No candidates yet”，用户不知道规则其实已经写了。
6. 去“Analysis Records”按 jobId 过滤 → 空；只能按 source=history 或签名查，且结果是英文代码。
7. 发现某条规则写错 → 规则页“Archive”可以撤回，但之后同错误 7 天内不再自动学习，页面没有解释。

这条路径说明：**功能件都在，但用户无法从界面判断每一步是否成功、失败在哪里、下一步该做什么。**

---

## 2. 闭环断点（按优先级）

### P0-1 单模型直连完全不进入规则引擎

**现状**

- 组合路径：`open-sse/services/combo.js:670` 在失败分支调用 `evaluateRoutingError`，宿主 `ruleEngine.js:156-183` 在未命中时异步 `triggerRealtimeParse`。
- 单模型路径：`src/sse/handlers/chat.js:323` 直接进入 `handleSingleModelChat`，`src/sse/handlers/chat.js:342-620` 是账号轮换/渠道熔断，**没有 `optimizeCandidates`、没有 `evaluateRoutingError`、没有 `ruleEngine`**。
- 因此单模型请求即使命中已存在的错误规则，也不会 `RULE_HIT`、不会写冷却、不会触发 AI 解析。

**用户影响**

- 用户直接调用 `provider/model` 报错时，优化器看起来“完全没工作”。
- 通过组合学到的规则也无法保护同一供应商的单模型请求，能力覆盖与宣传不一致。
- 这是“每次请求出错”的第一步就缺失，不是边缘场景。

**建议改动**

- 在 `handleSingleModelChat` 的最终错误返回前接入宿主层统一入口（复用 `handleRuleEngineOutcome`/`triggerRealtimeParse`），或在 `handleChatRequest` 外层对单模型错误响应统一评估一次。
- 必须避免组合内部成员重复评估：组合 seat 仍由 `combo.js` 统一评估，单模型只在顶层评估。
- 补充测试：单模型未知 500 → 产生实时分析记录；下一次单模型同签名 → `RULE_HIT`；组合路径不重复。

**验收**：直接调用单模型产生未知错误后，分析记录页出现 realtime 记录；下一次同签名请求命中规则；AI 调用次数符合预期。

---

### P0-2 规则覆盖语义会让不同签名互相覆盖

**现状**

- `src/lib/optimizer/ruleRepository.js:22` 的 `buildRuleKey` 仍是 `namespace|provider|category|action`，与 v1.3 §7 的 `auto|provider|category` 槽位键不同；v1.4 §2.4 明确本轮不改键。
- `upsertRule` 更新分支（`src/lib/optimizer/ruleRepository.js:117-135`）直接用新 `matchJson` 覆盖旧值，没有按签名合并 `conditions`。
- 因此同一 provider、同一 category、同一 action 下，签名 A 和签名 B 会互相覆盖：
  - A 先学会 → 规则匹配 A；
  - B 报错未命中 → AI 生成 B 的条件 → 覆盖 A；
  - A 再报错 → 又未命中 → 再覆盖回 A。
- 若 AI 对同一类别给出不同 action（例如先 `cooldown` 后 `avoid`），则 `ruleKey` 不同，会同时存在两条 active 规则，违反“同一槽位只保留一条”的设计意图。

**用户影响**

- 用户看到规则“时灵时不灵”，或同一供应商/类别出现多条规则。
- 两种签名交替出现时会持续调用 AI，配额被快速消耗。
- `OPT-RE03` 的“DB active 规则始终只有 1 条”只在“同签名同 action”的理想情况下成立。

**建议改动**

- 至少实现 `matchJson.conditions` 合并：同签名覆盖对应条件组，新签名追加条件组；不同 action 也必须落到同一槽位键，或明确禁止同类别多 action 并存。
- 如果本轮坚持不改 `ruleKey`，则把 `action` 从键中剥离或建立“槽位唯一”约束，否则 P0-2 无法真正解决。
- 补充测试：A、B 两种签名交替触发，第二次 A 不应再调 AI；DB active 仅 1 条；`conditions` 同时包含 A、B。

**验收**：同 provider/category 的多个未知签名连续学习后，规则同时覆盖所有签名；交替报错时 AI 调用不反复发生；active 规则数不随签名数增长。

---

### P0-3 规则过期/归档后进入“只烧 token、不恢复”的状态

**现状**

- 规则生命周期：`src/lib/optimizer/autoRuleWriter.js:12-21` 给 `server_error` 等 24h TTL、7 天 maxTtl。
- 命中只累加内存计数（`src/lib/optimizer/ruleRepository.js:431-442`），**不刷新 `activatedAt`**；`archiveExpiredErrorRules`（`src/lib/optimizer/ruleRepository.js:239-267`）按 `activatedAt + ttlMs` 归档。
- 规则一旦 TTL 到期归档，下一次同签名错误会：
  1. 未命中 → 触发实时解析；
  2. 调 AI（消耗配额与 token）；
  3. `upsertRule` 在 `src/lib/optimizer/ruleRepository.js:143-146` 检查 7 天归档冷却，返回 `archive_cooldown`；
  4. 规则没有写成，冷却也没有应用，只在分析记录里留下 `error`/`archive_cooldown`。
- 失败结果只缓存 10 分钟（`src/lib/optimizer/realtimeRuleParser.js:15-16`、`252-254`），10 分钟后同签名错误会再次调 AI，再次被拒。

**用户影响**

- 一个持续发生的错误，规则在 24h 后自动失效；接下来 7 天里每次错误都可能反复调 AI，但都不会生成规则，用户看到“AI 一直在分析，规则一直不出现”。
- 这段时间里该供应商/模型也失去了原本的 cooldown/avoid 保护。
- 用户无法从界面知道“正在归档冷却”，只会觉得“又没生效”。

**建议改动**

- 命中时刷新 `activatedAt`/TTL（滚动续期），或明确“TTL 从首次激活起算”的产品语义并调整验收。
- 在调用 AI 之前先检查归档冷却：命中 `archive_cooldown` 时直接写一条可解释记录并跳过 AI，不要先花钱再拒绝。
- 提供“立即重新学习/恢复规则”的显式入口，或允许用户解除归档冷却。
- 记录中明确展示 `archive_cooldown` 的中文原因与剩余天数。

**验收**：持续命中的规则不会在 24h 后无声失效；归档冷却期内同签名不再调用 AI；页面能看到“冷却中/剩余 X 天/立即恢复”。

---

### P0-4 历史分析记录没有 jobId，任务页又显示永远为空的候选

**现状**

- `buildHistoryAnalysisRecords`（`src/lib/optimizer/coldStartJob.js:270-333`）组装的每条记录**没有 `jobId` 字段**；`insertAnalysisRecords` 直接按列写入，因此 `optimizerAnalysisRecords.jobId` 全为 `NULL`。
- `GET /api/optimizer/analysis-records?jobId=...` 依赖该列（`src/lib/optimizer/analysisRecordRepository.js:86`），所以按 job 查询永远为空。
- 任务页仍从 `optimizerRuleCandidates` 读候选（`src/app/api/optimizer/rules/jobs/route.js:20-28`），但新流水线明确不写候选；`RuleEngineClient.js:779-895` 仍展示“Candidates”“No candidates yet”，即使规则已经写入。
- 任务页只展示 `totalEvents/distinctSignatures/passed/rejected/cooldownOnly`（`RuleEngineClient.js:809-817`），没有 v1.4 要求的 `filteredOut/duplicates/matchedExisting/templateRules/aiRules/skippedRateLimit/failed`。
- 逐条记录的顺序与 v1.4 相反：`buildHistoryAnalysisRecords` 先判 `matchedRules`、后判 `seenSignatures`（`coldStartJob.js:310-326`）。同一签名命中已有规则时，10 条日志会全部记 `skipped_existing_rule`，而 `stats.duplicates` 仍然是 9，job stats 与逐条记录对不上。

**用户影响**

- 用户跑完历史任务，无法按 job 查看“哪条日志被筛掉、哪条重复、哪条命中已有规则、哪条写了规则”。
- 候选为空 + “No candidates yet”会让用户误以为任务没有产出；实际规则可能已经写入。
- 四段流水线在 UI 上不可见，用户无法判断是“筛错了”“去重了”还是“AI 没过”。
- stats 与逐条记录不一致时，用户/运营无法判断哪一边可信。

**建议改动**

- 每条历史记录写入 `jobId`；job 完成页提供“查看本次逐条记录”按钮，自动带上 `jobId`。
- 任务页展示四段统计：总事件、筛掉、去重、命中已有规则、模板规则、AI 规则、限流跳过、失败；候选区改成“本版不产候选，规则已直接写入”的说明或删除。
- 统一“先去重、后查规则”的记录顺序，或把 stats 的 `duplicates` 改成“未命中已有规则的重复数”，并加一致性测试。
- `jobId` 过滤增加从任务页一键跳转，不让用户手抄 UUID。

**验收**：任意历史任务完成后，按 `jobId` 能查到全部逐条记录；UI 上四段数字与记录聚合一致；用户不再看到“0 candidates”的误导空态。

---

### P0-5 旧的定时 AI 分析仍在运行，与“历史只手动触发”冲突

**现状**

- `src/sse/services/optimizerScheduler.js:41-55` 仍按 `analysisScheduleEnabled`（默认 `true`）和 `analysisIntervalMinutes`（默认 360 分钟）调用 `executeOptimizerAnalysis`。
- 设置页仍保留“Scheduled analysis (background)”、分析间隔、下次运行时间等 UI（`OptimizerClient.js:2613-2686`），文案仍写“Scheduled analysis of redacted logs generates suggestions”。
- 旧分析走 `analysisRunner.js:21-39` → `analysisService.js`，使用 `settings.routerModel` 而不是新的 `analysisModel`；它还可以按 `autoDisable/autoReorder` 自动应用建议。
- 这条链路与新的 `coldStartJob`、`realtimeRuleParser` 是两套 AI/策略管线，互不加锁。

**用户影响**

- 用户把“历史日志分析只由我点按钮触发”理解成手动模式，但后台仍每 6 小时跑一次旧分析，可能消耗 token、修改路由。
- 两套分析同时跑时，配额互相抢占，行为难以解释。
- 设置页的“Scheduled analysis on”与 v1.4 的“历史只手动”直接矛盾，属于产品口径错误。

**建议改动**

- 删除或彻底停用调度器里的 `executeOptimizerAnalysis`，只保留刷新/衰减/归档/flush；设置页删除定时分析相关字段或明确标为废弃。
- 如果短期必须保留旧能力，至少默认关闭、加显著“旧版”标签，并在页面说明它与实时规则化是两套东西。
- 统一分析模型配置来源，避免 `routerModel` 与 `analysisModel` 两套字段分别驱动不同管线。

**验收**：不开手动任务时，后台不产生任何 AI 分析调用；设置页不再出现“定时分析”主开关；daily limit 与模型配置只有一套来源。

---

### P1-1 AI 失败/配额耗尽后的用户路径不完整

**现状**

- 实时失败只写一条分析记录（`realtimeRuleParser.js:246-254`），没有页面横幅、没有“重试”按钮、没有“下次重试时间”。
- `unknownSignaturesRepo.js` 仍是旧队列（`UNKNOWN_DEQUEUE_RULES`），没有 v1.4/v1.3 需要的 `parseStatus/nextRetryAt/parseAttempts` 落库；失败退避只在内存缓存 10 分钟，进程重启即丢失。
- `aiInductionQuota.js:13` 的每日配额是进程内 `Map`，重启清零；`canAttemptAiInduction` 存在但实时解析未使用，因此“10 分钟/1 小时/最多 3 次”没有真正实现。
- 历史任务默认 `enableAi=false`（`coldStartJob.js:248`、`RuleEngineClient.js:79`）；未知签名会被记成 `skipped_no_model`/`ai_disabled`，用户可能以为“模型没配”，实际只是没开 AI 开关。
- 配额耗尽时 `skipped_quota` 不缓存（`realtimeRuleParser.js:252`），错误风暴期间每条错误都会写一条记录，放大 SQLite 写入。

**用户影响**

- 用户看不到“为什么没分析、什么时候会再试、我该点哪里”。
- 配额重启后重置，成本上限不可信；错误风暴时记录表可能被 `skipped_quota` 刷屏。
- 历史任务“AI 关闭”与“模型未配置”使用同一个结果码，误导排查方向。

**建议改动**

- 持久化每日配额与解析状态（`parseStatus/nextRetryAt/parseAttempts`），失败按 10m/1h/3 次退避；提供“立即重试”入口。
- 记录页增加“AI 状态”摘要：今日已用/上限/剩余、最近失败原因、下次重试时间。
- 把 `disabled`、`no_model`、`quota` 拆成三个可读原因；历史任务在 AI 关闭时明确提示“本次只跑模板，不调用 AI”。
- `skipped_quota` 按签名+时间窗去重记录，避免风暴刷表。

**验收**：用户能从页面知道“为什么没分析、何时重试、如何恢复”；重启后配额不重置；配额耗尽不会每条错误写一条记录。

---

### P1-2 成本不可见

**现状**

- `optimizerAnalysisRecords` 已存 `aiModel/promptTokens/completionTokens/durationMs`（`analysisRecordRepository.js:6-9`），但记录页表格只展示时间/来源/阶段/结果/供应商/模型/状态/签名/ruleId/原因（`RuleEngineClient.js:1043-1052`），**没有 token、耗时、AI 模型**。
- 任务页只展示通过/拒绝数，没有 token 汇总，也没有“今日 AI 调用次数/上限”。
- 设置里没有 `aiDailyLimit` 字段（`settingsRepo.js:251-340` 未归一化该字段），用户无法调整每日上限；实际永远是默认 100。
- AI 失败/非法输出分支没有保存 `usage`（`realtimeRuleParser.js:192-197`、`215-228`），即使上游已经计费，记录里也是空 token。
- 只做了同签名单飞，没有不同签名的全局并发上限；错误风暴里多个签名可以同时打 AI，只靠每日配额兜底。
- 旧定时分析的 token 与实时/历史的 token 不在同一处汇总。

**用户影响**

- 用户无法判断“今天 AI 花了多少次、多少 token、值不值”，也无法为成本设上限。
- 出现“又没生效但 token 没了”时，没有证据链。

**建议改动**

- 记录表增加 AI 模型、prompt/completion token、耗时列；任务页增加本次 token 汇总。
- 设置页增加“每日 AI 调用上限”，并持久化配额计数；展示今日已用/剩余/重置时间。
- 若有多套 AI 管线，至少按来源（realtime/history/scheduled）分别汇总。

**验收**：用户不查数据库即可看到今日调用次数、token 用量和上限；历史任务完成页有本次 token 汇总。

---

### P1-3 分析记录不足以支撑“继续改程序”

**现状**

- 记录页没有 `traceId` 过滤（API 支持，UI 未提供），也没有原始日志 `rawLine`、AI 输出 `match`、规则版本/是否覆盖。
- `result` 是自由文本输入，用户必须知道 `skipped_existing_rule`、`invalid_ai_output` 等精确代码；这些代码在中文词典里没有翻译（`public/i18n/optimizer/zh-CN.json` 无对应 key）。
- “Total”显示的是已加载条数，不是服务端 `total`；没有分页。
- 记录只存 `ruleId`，不存本次 AI 输出的 matchJson；规则被后续覆盖后，无法回看“当时 AI 到底写了什么”。
- 实时链路只在解析终态写 1 条：命中规则、单飞合并、缓存命中、无签名都不写分析记录。用户看到的“每条日志”实际是“每次真正发起解析”。

**用户影响**

- 开发者能看出“失败了”，但无法复现“为什么 AI 判错”“为什么这条签名没命中”“它覆盖了哪条规则”。
- 产品/运营无法用这张表判断模板、prompt、匹配器该改哪里。

**建议改动**

- 增加 `traceId` 过滤、结果下拉、时间范围、供应商/状态过滤。
- 行展开显示 `rawLine`、AI 输出 match/条件组、`ruleId` 链接、规则版本与 `overwritten`。
- 结果码与原因做三语言翻译；保留原始 code 作为 tooltip。
- 使用服务端 `total` 与分页；表头“Total”改为“本次加载/总数”。
- 补齐实时链路记录粒度：`handleRuleEngineOutcome` 传入 `entryId/entryFingerprint`；命中规则写 `rule_matched`，单飞合并写 `coalesced`，缓存命中写 `cache_hit`，无签名写 `no_signature`。

**验收**：用户从一条失败记录能直接看到原始日志、AI 输出、写入/覆盖结果，并跳转到对应规则；命中/合并/缓存也能在记录里回答“为什么没分析”。

---

### P1-4 日志链路不满足 OPT-RE01/RE09

**现状**

- `ruleEngineLog.js:4-12` 只有 `ERROR_EVENT/RULE_HIT/RULE_MISS/COOLDOWN_SET/ANALYZE_JOB/ANALYZE_CANDIDATE/RULE_LIFECYCLE`，没有 `AI_PARSE_REQUEST/AI_PARSE_RESULT`。
- 实时解析日志 `logParseOutcome`（`realtimeRuleParser.js:88-98`）输出 `ANALYZE_CANDIDATE`，字段里**没有 traceId、没有 signature、没有 stage/result 枚举**。
- trace 时间线 API（`src/app/api/optimizer/rules/trace/route.js:19-31`）只查 `optimizerErrorEvents` + 控制台缓冲中包含 traceId 的日志行；分析记录不参与，因此看不到“AI 解析结果”。
- 结果：`OPT-RE01` 的 `AI_PARSE_REQUEST` 与 `OPT-RE09` 的完整链路在实机上不可观测。

**用户影响**

- 用户无法用 traceId 串起“错误 → 未命中 → AI 请求 → AI 结果 → 写规则 → 下次命中”。
- 只能分别看日志页和记录页，靠人工对时间/signature。

**建议改动**

- 二选一并统一口径：实现 `AI_PARSE_REQUEST/AI_PARSE_RESULT`，或继续用 `ANALYZE_*` 但补齐 `traceId/signature/stage/result/durationMs` 并更新验收清单。
- 实时日志不要只写 `ANALYZE_CANDIDATE`；把 traceId 带上，让 trace 页可串联。
- trace 页合并分析记录（按 traceId 查询），或提供“查看该 trace 的分析记录”跳转。

**验收**：用一次真实请求的 traceId，能在同一视图看到错误事件、未命中、AI 解析请求/结果、规则写入、下次命中。

---

### P1-5 “撤回规则”只有归档，没有恢复与解释

**现状**

- 规则页有 `Archive`（`RuleEngineClient.js:372-387`），API 会归档并刷新运行时（`src/app/api/optimizer/rules/[ruleId]/route.js:37-44`），这一步可用。
- 但归档后同 key 进入 7 天冷却（`ruleRepository.js:8`、`143-146`）；没有“撤销归档/恢复规则”的 API 或按钮。
- 页面上归档后只提示“Rule archived”，不会告诉用户“同错误 7 天内不会再自动学习”。

**用户影响**

- 用户发现 AI 规则写错，点 Archive 后以为什么都恢复了；实际同错误 7 天内不再自动生成规则，保护消失。
- 想恢复误归档的规则，只能手工新建（且要理解 namespace/action/key 的差异），普通用户不会。

**建议改动**

- 增加“恢复归档规则”或“立即重新学习”的显式操作；至少允许在规则详情里解除归档冷却。
- 归档确认弹窗写明“归档后同签名 7 天内不会自动重建，直到冷却结束”。
- 规则详情展示“当前学习状态：active/archived/冷却至 X”。

**验收**：用户能撤回错误规则并在需要时恢复；归档后的行为在 UI 上有明确说明。

---

### P1-6 历史任务可靠性：running 卡死、无进度、无取消

**现状**

- `createAnalysisJob` 只要 DB 里有 `running` 就 409（`analysisJobRepository.js:29-45`），没有 bootId/超时恢复；进程重启或后台任务异常退出后，job 会永久停在 `running`。
- 后台任务只在完成/失败时更新一次 job（`coldStartJob.js:505-515`），运行中无进度；UI 每 1.5s 轮询但只看到 `running`。
- 没有取消入口。

**用户影响**

- 一旦卡住，用户再点“Start Rule Analysis”永远 409，只能改数据库；这是手动入口的致命可靠性问题。
- 长任务（大量签名 × 20s AI 超时）期间用户不知道还要多久。

**建议改动**

- 启动时把其他 bootId 的 `running` job 标记为 `interrupted`，或按 `startedAt` 超时回收。
- 增加进度字段（已处理/总数/当前阶段）并在页面展示；提供取消按钮。
- 409 时返回现有 job 的详情和“查看/取消”入口，而不是只给错误。

**验收**：服务重启后手动任务可再次启动；运行中能看到进度；用户可取消。

---

### P1-7 AI 输出语义与限流分类仍不可靠

**现状**

- 当前校验（`src/lib/optimizer/ruleInduction.js:71-120`）只检查 `status` 是 400-599 的非空数组，**没有要求包含本次观测状态**。AI 对一次 500 返回 `status:[403]` 也会通过，规则写进去但永远不会命中，用户看到“规则已创建”却没有任何效果。
- `status` 只接受 400-599，网络层 `status=0` 的未知错误永远无法生成 AI 规则；`samples` 为空时，`bodyContains` 的幻觉校验被跳过（`:96-99` 的 `samples.length &&`）。
- 限流类是否持久化完全取决于 AI 返回的 `category`（`realtimeRuleParser.js:199-200`）。模板只覆盖已知文案；未知的 429/quota 文案可能被 AI 判成 `server_error`/`unknown`，从而写成持久 `avoid`，直接违反“429/quota 不得固化为持久规则”。
- 动作也来自 AI（`autoRuleWriter.js:27`），不是 v1.3 要求的系统映射；`mapCategoryToAction/strategyMap` 在仓库中不存在。

**用户影响**

- 用户看到规则创建成功，但错误重复出现，表现为“规则没生效”。
- 一次未知的 429 可能被固化成长期 avoid，误伤整个供应商；用户只看到“模型被避让”，不知道原因。
- 这类错误不会在记录里暴露，因为 AI 输出本身“合法”。

**建议改动**

- 调 AI 前先用确定性规则判定类别：429/402/queue 文案优先模板/状态码；命中限流类直接只走冷却，不写持久规则，不采信 AI 的 category。
- 校验 `status` 必须包含本次观测状态（`status=0` 单独处理）；拒绝未知顶层字段；`samples` 为空时拒绝 `bodyContains` 或要求至少一个非 body 条件。
- 如果坚持 AI 输出 action，至少对 429/quota 强制覆盖为 `cooldown`，并记录“AI 建议被系统覆盖”的原因。
- 长期按 v1.3 §6 改为“AI 只输出 match，动作系统映射”，否则 RE02/RE04/RE05 的口径永远对不上。

**验收**：AI 返回 `status:[403]` 但本次是 500 时被拒绝；未知 429 文案不会生成持久 avoid；创建成功的规则一定能匹配本次错误。

---

## 3. OPT-RE01～RE09 对照

| 编号 | 结论 | 证据与差距 |
|---|---|---|
| OPT-RE01 | **未达成** | `RULE_MISS` 有；`AI_PARSE_REQUEST/RESULT` 不存在，实际是 `ANALYZE_CANDIDATE` 且无 traceId；单模型直连不进入；并发单飞有测试 |
| OPT-RE02 | **未达成（口径冲突）** | 裸正则/幻觉关键词会被拒；但当前 `ruleInduction.js:71-120` **要求** AI 输出 `category/action/confidence`，与 v1.3 §6“AI 只输出 match、出现 action/category 即拒绝”相反；v1.4 §2.4 明确把协议重写排除在本轮外 |
| OPT-RE03 | **部分达成** | 同签名同 action 会 version+1 且 active 1 条；不同签名同 action 互相覆盖（丢失旧签名）；不同 action 会并存多条 active |
| OPT-RE04 | **组合路径基本达成，单模型未达成** | 写规则后 `refreshOptimizerRuntime({force:true})` 生效；单模型请求不经过规则引擎，无法命中 |
| OPT-RE05 | **部分达成** | 限流不落持久规则；429 冷却由 `modelRateLimitCooldown` 处理；但首次 429 没有规则命中，不会产生 `COOLDOWN_SET` 日志；验收要求的“COOLDOWN_SET + 到期解除”在规则引擎侧不可见 |
| OPT-RE06 | **部分达成** | TTL/衰减/归档存在；TTL 命中不续期；归档 7 天冷却会让重建失败；30 天归档清理 v1.4 明确不做 |
| OPT-RE07 | **未达成** | 设置页仍有定时分析开关/间隔/下次运行；没有 `analysisTarget` 模型/组合选择；没有 `aiDailyLimit` 可配置 |
| OPT-RE08 | **未达成** | 页面仍有“New Rule / Tester”、批量回放、候选审核/待审队列；v1.4 §2.4 明确本轮不做页面大改，但与 v1.3 验收目标仍冲突 |
| OPT-RE09 | **未达成** | 前缀缺 `AI_PARSE_REQUEST/RESULT`；trace 页只看错误事件+控制台日志，不含分析记录；实时解析日志无 traceId |

> 备注：`docs/验收清单.md` 中 OPT-RE01～RE09 仍全部标“待开发”，与本轮代码状态不一致。无论最终是否达标，验收清单需要同步更新，否则无法作为发布闸门。

---

## 4. 可以接受、本轮不必改的项

这些不阻塞发布，但建议在文档里明确标为“已知限制”：

1. **AI 输出协议仍是旧结构**（category/action/confidence）。v1.4 §2.4 已明确本轮不做；但必须同步修改 OPT-RE02 的验收口径，否则验收永远过不了。协议可以延后，“语义校验（status 必须包含本次状态、限流类不写持久规则）”不能延后，见 P1-7。
2. **页面未收敛**：手动新建规则/测试器/批量回放/候选审核仍在。v1.4 §2.4 明确本轮不做页面大改；建议在页面加“旧版入口”说明，避免用户误解为 v1.4 能力。
3. **归档规则 30 天物理清理未做**。v1.4 明确排除；但需要监控 `optimizerActions`/`optimizerAnalysisRecords` 增长。
4. **归档规则不硬删、只归档**。符合安全预期，可接受。
5. **模板只异步生效**：请求路径只匹配已存在规则，模板在异步解析里才写入；首次错误不会立即被模板保护。这与 v1.4 “模板优先（异步解析内）”一致，可接受，但不要对外宣称“模板实时保护”。

---

## 5. 需改清单（可执行粒度）

### 5.1 本轮必须改（P0，5 条）

1. **单模型接入**：`handleSingleModelChat` 错误返回前统一进入规则评估与实时解析；组合 seat 不重复。验收：单模型未知错误产生记录，下一次命中。
2. **规则覆盖语义**：同 provider/category 的条件组合并，或实现槽位键；保证不同签名不互相覆盖、不同 action 不并存。验收：A/B 交替触发不再反复调 AI，active 仅 1 条。
3. **过期/归档闭环**：命中续期 + 归档冷却前置检查 + 可恢复/可解释。验收：持续错误不因 24h TTL 失去保护；冷却期不调 AI；UI 显示原因与剩余时间。
4. **历史记录 jobId + 四段统计 + 候选空态**：每条历史记录带 `jobId`；任务页展示筛错/去重/命中/模板/AI/失败；候选区改为“直接写规则”。验收：按 jobId 能查到全部逐条记录。
5. **停用旧定时分析**：调度器删除 `executeOptimizerAnalysis`，设置页删除/废弃定时分析 UI，统一模型与配额来源。验收：无手动任务时后台无 AI 调用。

### 5.2 本轮收尾或紧随一轮（P1，7 条）

6. **失败与配额体验**：持久化配额与解析状态，实现 10m/1h/3 次退避、下次重试时间、立即重试；拆分 `disabled/no_model/quota` 原因；配额跳过按签名去重记录。
7. **成本可见**：记录表与任务页展示 AI 模型/token/耗时/今日用量/上限；设置页可配置每日上限。
8. **记录可查性**：traceId 过滤、结果下拉、原始日志/AI 输出展开、结果码本地化、分页与服务端 total。
9. **日志链路**：实现 `AI_PARSE_REQUEST/RESULT` 或统一 `ANALYZE_*` 并带 `traceId/signature`；trace 页纳入分析记录；同步更新 OPT-RE01/09 验收口径。
10. **撤回与恢复**：归档后可恢复/立即重新学习；归档确认写明 7 天冷却；规则详情显示学习状态。
11. **任务可靠性**：重启回收 `running` job、进度、取消、409 返回可操作详情。
12. **AI 输出语义与限流分类**：`status` 必须包含本次观测状态；未知 429/quota 不写持久规则；AI action 至少对限流类强制覆盖为 cooldown，长期改为系统映射。

### 5.3 下一轮（P2，不阻塞）

13. `maxEvents` 真正生效（当前 `coldStartJob.js:250` 只存参数，未截断事件），并给分析记录加保留期。
14. 归档规则 30 天清理与记录保留策略。
15. 页面收敛：移除手动新建/测试器/回放/候选审核，改为只读“分析匹配规则”（v1.3 §10 / OPT-RE08）。
16. 规则编辑/条件组预览/误伤反馈入口。

---

## 6. 发布建议

- **不建议**在 release note 写“v1.4 闭环完成”。建议口径：
  > 实时规则化 MVP：组合请求路径可用，支持报错未命中异步 AI、历史手动四段流水线与分析记录查询；单模型直连覆盖、规则覆盖合并、过期恢复、成本可见仍在收尾。
- 若必须本周发版，至少在设置页/规则页加“Beta/已知限制”提示，列出 P0-1～P0-5 对用户的影响。
- 验收清单先改口径再验收：OPT-RE02、RE07、RE08、RE09 与 v1.4 的范围存在冲突，不能用旧条目直接判定“未完成”或“已完成”。

---

## 7. 证据索引

| 主题 | 位置 |
|---|---|
| 单模型路径不进入规则引擎 | `src/sse/handlers/chat.js:323`、`342-620` |
| 组合路径调用规则引擎 | `open-sse/services/combo.js:670`、`1003` |
| 未命中异步解析 | `src/lib/optimizer/ruleEngine.js:156-183` |
| 实时解析模板/AI/配额 | `src/lib/optimizer/realtimeRuleParser.js:137-228` |
| 实时解析失败缓存 | `src/lib/optimizer/realtimeRuleParser.js:246-254` |
| 规则键仍含 action | `src/lib/optimizer/ruleRepository.js:22` |
| upsert 覆盖 matchJson | `src/lib/optimizer/ruleRepository.js:117-135` |
| 归档冷却拒绝写入 | `src/lib/optimizer/ruleRepository.js:143-146` |
| TTL 按 activatedAt 归档 | `src/lib/optimizer/ruleRepository.js:239-267` |
| 历史逐条记录无 jobId | `src/lib/optimizer/coldStartJob.js:270-333` |
| 历史记录先查规则后去重 | `src/lib/optimizer/coldStartJob.js:310-326` |
| 实时只记录解析终态 | `src/lib/optimizer/realtimeRuleParser.js:246-254` |
| 实时失败/非法输出不存 token | `src/lib/optimizer/realtimeRuleParser.js:192-197`、`215-228` |
| AI 输出不校验本次 status | `src/lib/optimizer/ruleInduction.js:89-99` |
| 历史任务统计与记录写入 | `src/lib/optimizer/coldStartJob.js:370-389`、`499-506` |
| 历史任务默认 AI 关闭 | `src/lib/optimizer/coldStartJob.js:248`、`RuleEngineClient.js:77-79` |
| 候选仍从旧表读取 | `src/app/api/optimizer/rules/jobs/route.js:20-28` |
| 记录查询过滤 | `src/lib/optimizer/analysisRecordRepository.js:81-118` |
| 分析记录 UI | `RuleEngineClient.js:1022-1075` |
| 任务统计 UI | `RuleEngineClient.js:806-819` |
| 旧定时分析仍在跑 | `src/sse/services/optimizerScheduler.js:41-55` |
| 旧定时分析 UI | `OptimizerClient.js:2613-2686` |
| 旧分析使用 routerModel | `src/lib/optimizer/analysisService.js:90` |
| 配额在内存 Map | `src/lib/optimizer/aiInductionQuota.js:13`、`38-49` |
| 未知签名无 parseStatus/nextRetryAt | `src/lib/db/repos/unknownSignaturesRepo.js:6-21` |
| 日志前缀缺 AI_PARSE | `src/lib/optimizer/ruleEngineLog.js:4-12` |
| 实时解析日志无 traceId | `src/lib/optimizer/realtimeRuleParser.js:88-98` |
| trace 页只看错误事件+控制台缓冲 | `src/app/api/optimizer/rules/trace/route.js:19-31` |
| 归档 API 与刷新 | `src/app/api/optimizer/rules/[ruleId]/route.js:29-45` |
| 设置默认字段无 aiDailyLimit/analysisTarget | `src/lib/db/repos/settingsRepo.js:14-29`、`251-340` |
| open-sse 边界检查 | `node scripts/check-open-sse-boundary.mjs` → PASS |

---

## 8. 一句话回答三个问题

1. **四步能否在界面走通？** 组合请求 + 已配置分析模型的理想路径可以；单模型直连、历史任务按 job 查询、失败提示三条走不通，整体只能算“半通”。
2. **闭环断在哪？** 断在“覆盖、过期、归档、单模型、jobId”五个点：AI 规则会互相覆盖，规则过期后 7 天无法重建，单模型完全不参与，历史记录无法按任务回溯。
3. **成本是否可见？** 不可见。token 只存在 DB 列里，页面不展示；每日配额在内存、重启清零、不可配置；失败/配额跳过没有可操作提示。

**最终建议：需改 P0 5 条后再宣称闭环；P1 7 条建议同轮或紧随一轮收尾。**
