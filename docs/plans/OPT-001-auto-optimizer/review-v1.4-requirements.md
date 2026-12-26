# OPT-001 v1.4 需求评审：覆盖完整性与边界闭合

> **2026-12-18 后续说明**：需求口径已变更为 [requirements-v2.md](./requirements-v2.md)（现行唯一权威）。本文是变更前的静态评审记录，仅作追溯；§7 建议的 OPT-RE10～RE14 编号已被 v2 重新定义，冲突处以 v2 为准。

> 评审对象：`local/optimizer-v1.8.7-new`，tip `a7c21d45`（阶段一/二/三已提交）
>
> 评审依据：`realtime-pipeline-v1.4.md`、`rule-engine-v1.3.md`、`plan.md`、`docs/验收清单.md` §7（OPT-RE01～RE09），并逐项对照 `realtimeRuleParser.js`、`coldStartJob.js`、`ruleEngine.js`、`analysisRecordRepository.js`、`/api/optimizer/analysis-records`、迁移 `012`。
>
> 评审方式：本轮只做需求与代码的静态对照，不修改业务代码，不连接真实数据库/真实模型。当前工作区未安装 `node_modules`，未运行 vitest；下文“通过/不通过”均指**按现有验收文案可判定的口径**，不是实机回归结论。

## 0. 结论摘要

1. **四条原始需求的代码主路径都已存在，但没有一条在验收口径上完全闭合。**
   - 需求 1（报错即匹配）：主路径已接，但“按系统映射执行”没有实现，AI 输出仍自带 `category/action`。
   - 需求 2（未命中即 AI）：实时链路已改成 fire-and-forget，但旧的定时日志分析仍在跑，且没有 v1.4 文档写的失败退避/最多 3 次。
   - 需求 3（历史四段流水线）：`coldStartJob` 已实现，但没有任何验收项；逐条记录顺序与 job stats 不一致，`maxEvents` 未生效。
   - 需求 4（每条日志可查）：历史链路是逐条记录，实时链路只按“每次解析终态”记录；命中规则、单飞合并、缓存命中、无签名都没有记录。

2. **OPT-RE01～RE09 不能直接作为本轮验收基线。** 它们写于 2026-12-17 的 v1.3，其中至少 5 项与 v1.4 的明确取舍冲突（AI 协议、槽位键、30 天清理、设置页、页面入口）；另有 2 项要求的日志前缀在代码中不存在。按原文逐项判定，**没有一项可以判定“通过”**：RE01/RE04/RE05/RE09 只能算部分实现，RE02/RE03/RE06/RE07/RE08 与实现或本轮范围直接冲突。

3. **三个高风险功能缺口必须先处理：**
   - 旧的“定时日志分析”仍在调度器和设置默认值里运行，与需求 3“历史日志只由用户手动按钮触发”冲突。
   - 限流类别由 AI 决定而不是系统确定性判定，未知文案的 429/quota 可能被写成持久 `avoid` 规则。
   - 规则覆盖仍是 `namespace|provider|category|action`，不是“provider+category 槽位”；`overwritten` 事件、旧条件快照、覆盖后 TTL 续期都没有落地。

4. **文档层面存在“两套说法”**：`plan.md` 同时称 v1.3 为“现行权威”、v1.4 为“现行执行依据”；验收清单继续按 v1.3 全量待开发；v1.4 又把 AI 协议、槽位键、页面、30 天清理列为不做。后续开发者按任意一份文档都能得出不同结论，必须先把“本轮验收范围”写死。

## 1. 四条原始需求覆盖矩阵

| 原始需求 | 主要代码落点 | 对应验收项 | 判定 | 主要缺口 |
|---|---|---|---|---|
| 1. 每次请求报错先匹配现有规则，命中按规则处理 | `open-sse/services/combo.js` 失败分支调用 `evaluateRoutingError`；`src/lib/optimizer/ruleEngine.js` 的 `handleRuleEngineOutcome`；运行时规则快照 | RE04（下次同签名 RULE_HIT）、RE05（限流冷却） | **部分闭合** | 没有 `mapCategoryToAction`/`strategyMap`；动作由 AI 或模板自带；命中路径不写分析记录 |
| 2. 匹配不到（或规则读取/匹配异常）立即交给 AI；不等 5/10/20、不 5 分钟轮询 | `ruleEngine.js:170-183` fire-and-forget 调 `triggerRealtimeParse`；`realtimeRuleParser.js` 模板优先 → AI | RE01 | **部分闭合** | 日志前缀不是 RE01 要求的 `AI_PARSE_*`；失败退避未按文档实现；旧定时分析仍在调度器 |
| 3. 历史日志只由用户手动按钮触发：筛错 → 去重 → 查规则 → 剩余才 AI | `coldStartJob.js:350-498` 四段流水线；`buildHistoryAnalysisRecords:270-333` 逐条记录 | **无验收项** | **部分闭合** | 没有 RE 项；记录顺序与文档相反；`maxEvents` 未生效；job 防重入/重启恢复不可靠 |
| 4. 每条日志“分析到没分析、结果、为什么没分析”落库，可按单条日志查询 | `optimizerAnalysisRecords` 表、`analysisRecordRepository.js`、`GET /api/optimizer/analysis-records`、规则引擎页“分析记录”页签 | **无验收项** | **未闭合** | 实时只按解析终态记录，不是每条日志；命中/合并/缓存命中无记录；未传 `entryId/entryFingerprint`；无保留期 |

> 结论：四条需求都存在“实现了但没验收项”或“有验收项但实现口径不同”的情况，不能只用“代码已提交”判断本轮完成。

## 2. OPT-RE01～RE09 逐项判定

| 编号 | 清单原文要点 | 判定 | 依据 |
|---|---|---|---|
| OPT-RE01 | 未匹配错误立即出现 `RULE_MISS` + `AI_PARSE_REQUEST`，AI 返回 `AI_PARSE_RESULT`，请求不阻塞，同签名并发只调 1 次 | **按原文不通过（行为部分通过）** | `RULE_MISS` 有；`AI_PARSE_REQUEST/AI_PARSE_RESULT` 在全仓不存在。`ruleEngineLog.js:4-12` 的 7 个前缀里没有 `AI_PARSE_*`（只有 `ANALYZE_JOB/ANALYZE_CANDIDATE` 两枚旧前缀）；实时解析终态只输出 `ANALYZE_CANDIDATE`（`realtimeRuleParser.js:88-98`），且不带 traceId。同签名单飞有单测覆盖（`optimizer-realtime-parser.test.js:89-106`）。 |
| OPT-RE02 | AI 输出含 `bodyRegex`/`action`/`category` 等非法字段，或 `bodyContains` 含样本不存在关键词，应拒绝且不生成规则 | **不通过（与实现方向冲突）** | `ruleInduction.js:26-28` 的 prompt 明确要求输出 `category/action/confidence/reason`；`validateInductionOutput:77-98` 把这些字段当作必需项校验。当前只拒绝 `bodyRegex` 和幻觉关键词，**不会拒绝 `action/category`**。v1.4 §2.4/§6 又明确把“只输出 match”的协议重写列为不做。 |
| OPT-RE03 | 同一 provider 同类错误再次解析，更新已有槽位规则 version+1（`overwritten` 事件），DB active 始终 1 条 | **不通过（槽位语义未落地）** | `ruleRepository.js:22-24` 的 `ruleKey` 仍是 `namespace|provider|category|action`；action 变化会生成新键。更新分支写的是 `eventType="updated"`，不是 `overwritten`（`:139`），且只记录 `ruleKey/version`，不保存旧 `matchJson` 快照。唯一索引是“同一 ruleKey 活跃唯一”（`schema.js:268`），不是“同一 provider+category 唯一”。 |
| OPT-RE04 | 同签名下一次请求直接 `RULE_HIT`，并按系统映射执行冷却/避让，无需再次调 AI | **部分通过** | `evaluateRoutingError` 命中 + `refreshOptimizerRuntime` 强制刷新后，下一次请求可以命中；但“系统映射”不存在：全仓 grep 无 `mapCategoryToAction`/`strategyMap`，`autoRuleWriter.js` 直接使用候选里的 `candidate.action`。动作实际来自模板或 AI，不是系统映射表。 |
| OPT-RE05 | 限流错误解析 Retry-After/resetAt 写入 `COOLDOWN_SET`，到期解除；限流不生成持久规则 | **部分通过（有关键漏洞）** | 模板命中 429 时限流类会跳过持久规则（`realtimeRuleParser.js:145-149`），引擎层也会计算冷却；但模板未命中时，是否限流完全看 `validated.rule.category`（`:199-200`），而 category 由 AI 输出。429/quota 的未知文案可能被 AI 判成 `server_error`/`unknown`，从而写成持久 `avoid` 规则，直接违反“禁止把 429/quota 固化为持久 avoid 规则”。 |
| OPT-RE06 | 所有自动规则最终过期/衰减/归档；归档超过 30 天清理任务删除；active 不无限累积 | **不通过（本轮明确未做）** | TTL 归档和衰减已实现（`ruleRepository.js:239-330`），但全仓没有 `purgeArchived`/`listExpiredArchives`/30 天保留期实现。v1.4 §2.4/§6 明确“不做归档规则 30 天硬删除”。清单却仍写“归档超过 30 天清理任务删除”，两套口径并存。 |
| OPT-RE07 | 基础设置中没有定时分析配置；分析目标可选模型或已有组合 | **不通过（本轮未做）** | `settingsRepo.js:27-29` 仍以 `analysisIntervalMinutes: 360`、`analysisScheduleEnabled: true`、`minAnalysisIntervalSeconds: 60` 为默认值；`:257/:287-289` 仍在规范化这些字段。`OptimizerClient.js:2613-2615、2664-2684` 仍展示“定时分析/间隔/开关”。没有 `analysisTarget`，也没有 `aiDailyLimit` 设置项。 |
| OPT-RE08 | 原“生成策略建议”页变为“分析匹配规则”；无手动新增规则、草稿测试器、候选确认/驳回入口 | **不通过（本轮未做）** | `RuleEngineClient.js:583-586` 仍有 `Cold-start Candidates`、`Audit & Review` 页签；`:600` 仍有 `New Rule / Tester`；`:797-825` 仍有 AI 开关、候选批量通过/拒绝；`:930-932` 仍有待审队列。v1.4 §2.4 明确“不做页面大改、不删除手动入口”。 |
| OPT-RE09 | 日志模块能看到 `ERROR_EVENT/AI_PARSE_REQUEST/AI_PARSE_RESULT/RULE_HIT/COOLDOWN_SET/RULE_LIFECYCLE`，可按 traceId 串联完整链路 | **按原文不通过（行为部分通过）** | 6 个前缀中的 `ERROR_EVENT/RULE_HIT/COOLDOWN_SET/RULE_LIFECYCLE` 存在；`AI_PARSE_REQUEST/AI_PARSE_RESULT` 不存在。`OptimizerLogView.js:254-256` 只从 `RULE_ENGINE_PREFIXES` 生成筛选；trace 页签 `/api/optimizer/rules/trace` 只查 `optimizerErrorEvents` + 当前内存日志缓冲（`:18-27`），不查 `optimizerAnalysisRecords`，日志滚动或重启后无法复原 AI 解析结果。 |

> 判定口径说明：RE01/RE09 的“行为”有相当部分已经实现，失败在**日志契约和验收文案**；RE02/RE03/RE06/RE07/RE08 不是“测试没跑”，而是**按原文根本不可能通过**，因为 v1.4 已经明确不做或实现方向相反。

## 3. 四条需求逐条展开

### 3.1 需求 1：报错即匹配

**已实现：**

- `combo.js` 失败分支同步调用 `evaluateRoutingError`，命中 `cooldown/avoid/exclude/pause` 会阻断当前供应商并回退下一候选（`open-sse/services/combo.js:679` 附近）。
- `optimizerRuntime.js:371-391` 把活跃规则快照和冷却覆盖注入引擎运行时；`handleRuleEngineOutcome` 负责命中计数、日志和错误事件落库。
- 规则写入后 `autoRuleWriter.js` 会 `refreshOptimizerRuntime({ force: true })`，下一次请求可立即命中。

**未闭合：**

1. **没有系统策略映射。** v1.3 §4 要求“AI 只输出 match，动作由系统映射”；当前 `autoRuleWriter.js` 直接使用 `candidate.action`，AI prompt 也要求输出 action。`mapCategoryToAction`/`strategyMap` 全仓不存在。
2. **动作可能来自错误类别。** 同上，限流类是否持久化依赖 AI 的 category，而不是确定性的 status/模板判定。
3. **命中路径不写分析记录。** `handleRuleEngineOutcome` 的命中分支只写 `optimizerErrorEvents`、命中计数和日志，不写 `optimizerAnalysisRecords`。如果需求 4 的“每条日志”包含命中日志，则命中路径也没有“为什么没分析”的记录。

### 3.2 需求 2：未命中即 AI

**已实现：**

- `ruleEngine.js:170-183` 未命中后动态 import `realtimeRuleParser`，不 await，请求先返回。
- `realtimeRuleParser.js:145-168` 模板优先；模板未命中才 `resolveAnalysisModelConfig` + 配额 + AI。
- 同签名单飞（`:239-263`）和成功/失败短期缓存已实现；单测覆盖 10 并发只调 1 次。
- `errorRouter.js:154-168` 在异常分支回传 `failedOpen`，宿主同样会触发解析。

**未闭合：**

1. **旧定时分析仍在跑。** `optimizerScheduler.js:3、42-52` 仍按 `analysisScheduleEnabled` + `analysisIntervalMinutes` 调用 `executeOptimizerAnalysis`；`settingsRepo.js:27-29` 默认开启、默认 360 分钟。用户开启优化器后，系统每 6 小时仍会自动读日志做一次 AI 分析，违反“历史日志分析只由用户手动按钮触发”。这不是旧的“未知签名 5 分钟轮询”，但仍是自动历史分析。
2. **失败退避没有按文档实现。** v1.4 Phase 1 Token 控制写“失败按 10 分钟/1 小时退避，最多 3 次”；代码只有失败缓存 10 分钟（`realtimeRuleParser.js:16、252-254`），没有 1 小时/24 小时，没有 `parseAttempts/nextRetryAt`，也没有 `retryDueParses`。全仓 grep `nextRetryAt/parseAttempts` 只命中无关的日志解析字段。
3. **没有持久化解析状态。** `optimizerUnknownSignatures` 仍是 v1.2 的 `collecting/aiAttemptCount` 结构；v1.4 §2.2 声称“解析记录可观测”已落为 `optimizerAnalysisRecords`，但没有把“同签名已解析/退避/失败次数”持久化。进程重启后单飞和缓存清空，同一签名会重新调 AI。
4. **不同签名没有并发上限。** 只做了同签名单飞；错误风暴里多个不同签名可以同时打到 AI，只靠每日配额兜底（100 次/天），可能瞬时产生大量并发调用。

### 3.3 需求 3：历史「筛错 → 去重 → 查规则 → 分析」

**已实现：**

- `coldStartJob.js:350-353` 筛错误 + 聚合去重；`:355-393` 读活跃规则并做结构化匹配；`:395-498` 模板优先、剩余才 AI；`:475` 直接 `persistRule`，不再写候选。
- `buildHistoryAnalysisRecords:270-333` 为非错误、已有规则、重复、代表事件分别生成记录。
- API `POST /api/optimizer/rules/jobs` 保留手动入口，`background: true` 立即返回 jobId。

**未闭合：**

1. **没有验收项。** OPT-RE01～RE09 全部围绕实时链路/生命周期/页面，没有一条验证“10 条同签名只分析 1 条、9 条 skipped_duplicate、已有规则 0 次 AI、非错误行 skipped_not_error”。代码有单测，但验收清单没有对应条目，产品/用户无法按清单验收。
2. **逐条记录顺序与文档相反。** v1.4 Phase 2 和需求 3 都要求“先去重，再查规则”；`buildHistoryAnalysisRecords` 先判断 `matchedRules`（`:310-314`），再判断 `seenSignatures`（`:322-326`）。结果是：同一签名命中已有规则时，10 条日志全部记 `skipped_existing_rule`，没有一条 `skipped_duplicate`；而 `stats.duplicates` 仍是 9。`optimizer-cold-start-job.test.js:151-155` 还把“3 条全部 skipped_existing_rule”写成了期望，等于把偏差固化。v1.4 Phase 2 验收“job stats 与逐条记录一致”在这种情况下不成立。
3. **`maxEvents` 未生效。** `params.maxEvents` 在 `:250` 写入 job 参数，但 `collectColdStartEvents`、`processColdStartJob` 和 `buildHistoryAnalysisRecords` 都没有使用；v1.4 §3 Phase 3 写“历史任务沿用 maxEvents（默认 10000）限制总记录数”，实际没有上限。14 天日志可以一次写入任意多条记录。
4. **job 防重入不可靠。** `createAnalysisJob` 是“先查 running 再 insert”（`analysisJobRepository.js:29-53`），表上没有 `status='running'` 的唯一约束，也不是事务；并发双击可能创建两个 running job。v1.4 风险表写“沿用 createAnalysisJob 的 running 防重入（409）”，但在并发窗口下不成立。
5. **AI 开关默认关闭且语义混乱。** `RuleEngineClient.js:79` 的 `enableAi` 默认 `false`，用户点“Start Rule Analysis”默认只跑模板；需求 3 的“剩下的才送 AI”需要用户额外打开开关。AI 未开启时 `coldStartJob.js:444` 记为 `skipped_no_model`（reason `ai_disabled`），把“用户主动关闭”误标成“没有模型”，也会让 `stats.failed` 增加。

### 3.4 需求 4：每条日志可查

**已实现：**

- 新表 `optimizerAnalysisRecords`、迁移 `012`、仓储、API、规则引擎页“Analysis Records”页签都已存在。
- 历史链路对 `events` 逐条生成记录，包含 `skipped_not_error/skipped_duplicate/skipped_existing_rule/skipped_out_of_scope` 等。
- `rawLine` 在仓储层统一截断 1000 字符（`analysisRecordRepository.js:23`），API 支持 `source/jobId/traceId/signature/result/entryFingerprint/limit/offset`。

**未闭合：**

1. **实时链路是“每次解析一条”，不是“每条日志一条”。** `recordOutcome` 只在 `runParse` 的终态调用一次（`realtimeRuleParser.js:246-250`）。同一签名 10 个并发错误只产生 1 条记录；缓存命中直接返回（`:239-240`），不再记录；命中规则不进入解析器，也没有分析记录。需求 4 要求每条日志都能回答“分析到没分析、结果、为什么没分析”，当前做不到。
2. **没有传单条日志标识。** `handleRuleEngineOutcome` 触发解析时只传 `traceId/requestId/model/rawText`，没有 `entryId/entryFingerprint`（`ruleEngine.js:171-182`）。`recordOutcome` 只能退化为 `entryFingerprint = result.signature`（`:55`），所以即使有多条日志，也无法按单条日志定位。
3. **命中路径没有“未分析原因”。** 需求 4 的“为什么没分析”包括“已有规则命中所以没送 AI”。历史链路有 `skipped_existing_rule`，实时链路没有；只能去 `optimizerErrorEvents` 查，且语义不是分析记录。
4. **没有保留期/清理。** v1.4 §6 只列了“候选/job/未知签名/错误事件”的保留期清理，没有提 `optimizerAnalysisRecords`。新表是逐条/逐次写入，且 `maxEvents` 未生效，长期会无限增长；归档清理策略没有结论。
5. **没有验收项。** RE09 只要求日志模块看前缀和 traceId，不要求 `optimizerAnalysisRecords` 的逐条可查；需求 4 实际上是“无验收项”。

## 4. 边界条件逐项结论

| 边界 | 当前实现 | 结论 | 说明 |
|---|---|---|---|
| AI 配额耗尽 | 实时/历史都调用 `consumeAiDailyQuota`；超限返回 `skipped_quota` 并写记录 | **部分闭合** | 配额计数在进程内 `Map`（`aiInductionQuota.js`），重启归零；多进程/多实例各自计数；配额耗尽只写分析记录，没有日志前缀或页面告警。实时超限不缓存，后续每条错误都会重新走模板/配额检查。 |
| AI 返回非法结构 | `parseInductionJson` + `validateInductionOutput` 校验 JSON、正则、动作、类别、置信度、status、幻觉关键词 | **未闭合** | 只校验“结构像不像”，没有校验“这条规则能不能匹配本次错误”：AI 可以返回 `status:[403]` 而本次是 500，规则会被写入但永不命中；`status` 只接受 400-599，网络层 `status=0` 的未知错误永远无法生成 AI 规则；顶层未知字段（如 `cooldownMs/ttlMs`）不会拒绝；`samples` 为空时幻觉关键词校验直接跳过（`ruleInduction.js:98` 的 `samples.length &&`）。 |
| 同一签名并发 | 模块级 `inflight` + `cache` 单飞；10 并发单测通过 | **部分闭合** | 只覆盖单进程、同一 signature。不同签名争用同一 `ruleKey` 时，唯一索引会让其中一个 insert 失败，`runParse` 把异常转成 `result:"error"` 并缓存失败 10 分钟，文档没有说明这种“同槽位并发失败”的语义；历史 job 与实时解析之间也没有共享单飞，可能对同一签名各调一次 AI。 |
| 进程重启 | 启动时 `refreshOptimizerRuntime` 恢复规则快照；分析记录/规则/job 已落库 | **未闭合** | `inflight/cache/settingsCache/每日配额` 全部丢失；更严重的是历史 job：如果进程在 job 运行中重启，`optimizerAnalysisJobs` 会永久留下 `status='running'`，之后所有手动 job 都被 409 拒绝（`analysisJobRepository.js:29-45`），没有超时回收或启动清理。 |
| 规则被覆盖后旧规则去向 | 同一 `ruleKey` 走 UPDATE：覆盖 `matchJson/extractJson/decayJson/evidenceJson/ttl/status`，version+1 | **未闭合** | 旧 `matchJson` 没有快照，只写 `updated` 事件（`ruleRepository.js:139`），无法回答“旧规则的条件是什么、为什么被替换”；`activatedAt` 不在 UPDATE 字段里（`:132-135`），覆盖不会续期 TTL，`archiveExpiredErrorRules` 仍按旧 `activatedAt` 归档（`:251-257`）；`action` 变化会生成新 `ruleKey`，同一 provider+category 可能出现两条 active；同一槽位第二个签名覆盖第一个签名后，旧签名立即不再命中，会再次触发 AI，形成“覆盖—重解析”循环。 |
| 规则到期与衰减 | TTL/maxTtl 归档、avoid 类分段衰减、归档保留审计 | **部分闭合** | 生命周期逻辑存在，但有三个缺口：覆盖不刷新 `activatedAt`；`maxTtl` 按 `createdAt` 计算，覆盖也不会延长；归档后 7 天冷却期内同键不能重建（`ruleRepository.js:143-146`），新签名会持续 miss、持续触发 AI（受日配额限制）。 |
| 归档与清理 | 归档不硬删；`archiveExpiredErrorRules`/`decayErrorRules` 由调度器每分钟检查 | **未闭合** | 30 天 purge 没有实现且被 v1.4 明确延后；`optimizerAnalysisRecords`、`optimizerAnalysisJobs`、`optimizerErrorEvents`、`optimizerUnknownSignatures` 都没有保留期；`maxEvents` 未生效；新表没有清理策略。RE06 的“归档超过 30 天清理任务删除”无法验收。 |

## 5. v1.3 与 v1.4 的差异记录是否清楚

### 5.1 已记录的差异

v1.4 §2.4 和 §6 明确记录了四项不做：

- `ruleKey` 不改槽位键，继续 `namespace|provider|category|action`；
- 不做页面大改、不删除手动新建/测试器/回放入口；
- 不做归档规则 30 天硬删除；
- 不把 AI 输出改成“只输出 match”的协议。

这些“不做”本身可以作为范围收缩接受，但**只写在 v1.4 正文，没有同步到验收清单和 plan.md**。

### 5.2 没有记录或记录不完整的差异

| 差异点 | v1.3 说法 | v1.4 说法/实际 | 风险 |
|---|---|---|---|
| 权威文档 | `plan.md:5` 称 v1.3 为“现行权威” | `plan.md:9` 称 v1.4 为“现行执行依据”；`plan.md:50` 仍把验收指向 v1.3 RE01-RE09 | 后续开发者不知道以哪份为准；按 v1.3 做会与 v1.4 的范围冲突 |
| 定时分析 | v1.3 §9 要求删除定时分析配置与调度 | v1.4 §2.2 声称删除阈值/轮询已实现；但 `optimizerScheduler.js:42-52` 仍定时调 `executeOptimizerAnalysis`，设置默认仍开启 | 需求 3“只手动”被后台 6 小时任务绕过 |
| 删除 5/10/20 阈值 | v1.3 §2 明确删除 | 实时链路确实不用阈值；但 `unknownSignatureWorker.js` 和 `optimizer-unknown-worker.test.js` 仍保留旧 5/10/20 逻辑，只是没有生产调用 | 死代码 + 旧测试会让人误判“仍在用阈值”；清理时容易误删/误改 |
| 日志前缀 | v1.3 §11/§14 要求 `AI_PARSE_REQUEST/AI_PARSE_RESULT` | v1.4 Phase 1 验收改成 `ANALYZE_CANDIDATE（或解析记录）`；代码没有 `AI_PARSE_*` | RE01/RE09 按原文不通过；日志页无法按 v1.3 链路筛选 |
| 解析记录粒度 | v1.3 `optimizerAiParseRecords` 按 AI 调用记录 | v1.4 改为 `optimizerAnalysisRecords`，并同时承担逐条日志记录 | 表名/粒度变了，但验收清单没有新增对应项；实时只按解析终态记录，达不到“每条日志” |
| 槽位与覆盖 | v1.3 §7 要求 `auto|provider|category`、条件组合并、旧版本快照 `overwritten` | v1.4 明确不改 ruleKey；代码 `updated` 事件、无快照、无 conditions 合并 | RE03 无法通过；“覆盖而不是追加”只在 action 不变时成立 |
| AI 协议/系统映射 | v1.3 §6 要求只输出 match，动作系统映射 | v1.4 §2.4/§6 明确不重写协议；代码仍要求 AI 输出 `category/action` | RE02/RE04/RE05 与实现冲突；限流/授权类别可被 AI 误判 |
| 页面与设置 | v1.3 §9/§10/§14 要求去掉定时分析、手动入口、候选队列 | v1.4 明确不做页面大改；设置页/规则页仍保留旧字段和入口 | RE07/RE08 无法通过；用户仍能看到“定时分析”和“候选审核” |
| 归档清理 | v1.3 §8.5 要求 30 天清理，含旧解析记录 | v1.4 明确不做 30 天清理；新表 `optimizerAnalysisRecords` 连保留期都没写 | RE06 无法通过；数据无限增长 |

### 5.3 结论

差异**记录了一半**：v1.4 正文写清了“本轮不做什么”，但没有把“不做什么”翻译成验收清单状态和 `plan.md` 的权威关系。结果是：

- 按 `docs/验收清单.md` 验收，会得到“大面积未完成”；
- 按 v1.4 §2.4 验收，会放过与 v1.3 核心目标冲突的实现（AI 决定动作、无槽位、无清理）；
- 两份文档同时存在，后续很容易“又改错”。

## 6. 缺口分级

### 6.1 必须补（不补则本轮不能算覆盖完整）

| 编号 | 缺口 | 建议动作 | 验收影响 |
|---|---|---|---|
| M1 | 验收基线没有随 v1.4 更新 | 在 `docs/验收清单.md` §7 增加“v1.4 状态”列：`本轮通过/部分/延期/不适用`；把 RE02/RE03/RE06/RE07/RE08 明确标为“延期”或“口径变更”，不要继续写“待开发”；同时新增 §7.1 的 RE10～RE14（见 §7） | 否则任何“本轮完成”的结论都不可复核 |
| M2 | 旧定时日志分析仍在运行 | 二选一：① 按 v1.3 §9 删除 `executeOptimizerAnalysis` 调度和 `analysisScheduleEnabled/analysisIntervalMinutes` 设置；② 如果本轮确实保留，必须在 v1.4/验收清单写明“定时分析仍存在，需求 3 只约束手动按钮触发的四段流水线”，并给出关闭方式 | 直接违反需求 3“历史日志只由用户手动按钮触发” |
| M3 | 限流类别由 AI 决定，且没有系统动作映射 | 在调 AI 前用确定性 status/模板判定 category；`429/quota/queue` 一律走仅冷却，不写持久规则；补 `mapCategoryToAction`（或明确“AI action 可接受”并改 RE04/RE05） | RE05 的“禁止把 429/quota 固化为持久 avoid”当前无法保证 |
| M4 | 覆盖/槽位语义不闭合 | 明确 `(provider, category)` 槽位与 `action` 的关系：要么改 ruleKey/迁移，要么在文档写清“action 是槽位的一部分”；更新时写 `overwritten` 事件并保存旧 `matchJson` 摘要；刷新 `activatedAt`；处理 action 变化 | RE03、RE06 无法按原文验收；旧规则去向无法追溯 |
| M5 | AI 输出语义校验不足 | `validateInductionOutput` 增加：`status` 必须包含本次观测状态（含 0 的显式处理）；拒绝 `cooldownMs/ttlMs` 等未知顶层字段；样本为空时拒绝 `bodyContains` 或要求至少一个非 body 条件 | 当前可能写入“永不命中”的规则，违反需求 1/2 |
| M6 | 实时链路不是“每条日志可查” | 在 `handleRuleEngineOutcome` 传 `entryId/entryFingerprint`；命中/单飞合并/缓存命中/无签名也写一条分析记录（结果可为 `rule_matched/coalesced/cache_hit/no_signature`）；或把需求 4 明确收窄为“每次解析可查”并改验收 | 需求 4 当前未闭合 |
| M7 | 进程重启后历史 job 永久阻塞 | 启动时把超时 `running` job 标记 `failed/interrupted`，或增加 job 超时；`createAnalysisJob` 用唯一约束/事务保证单 running；单飞/配额如需跨重启，落库 `nextRetryAt/parseAttempts` | 一次崩溃后用户再也无法手动分析 |
| M8 | 清理策略与记录上限缺失 | 实现或明确延期 30 天 purge；给 `optimizerAnalysisRecords` 定保留期/上限；真正使用 `params.maxEvents`；在 job stats 里记录截断数 | RE06 不能验收；新表无限增长 |

### 6.2 建议补（不阻塞主路径，但会影响可信度/可运维性）

| 编号 | 缺口 | 建议 |
|---|---|---|
| S1 | 失败退避与 v1.4 文档不符 | 实现 10 分钟/1 小时/24 小时、最多 3 次并持久化；或把文档改成“失败缓存 10 分钟，靠日配额兜底” |
| S2 | 配额是进程内 `Map` | 持久化到 `optimizerAnalysisRecords` 按日计数，或明确“单进程部署、重启重置”的限制 |
| S3 | 日志/trace 链路不完整 | `ANALYZE_CANDIDATE` 加 `traceId/requestId/signature`；trace API 合并 `optimizerAnalysisRecords`；日志前缀要么补 `AI_PARSE_*`，要么改 RE09 |
| S4 | 历史记录顺序与 stats 不一致 | 把 `buildHistoryAnalysisRecords` 改成“先 duplicate 后 matchedExisting”，或把 stats 的 `duplicates` 改为“未命中已有规则的重复数”，并加一致性测试 |
| S5 | 模型过滤下的记录归属 | `outcomeBySignature` 只按签名索引，模型过滤后同签名不同模型的事件可能被记成代表事件/重复，而不是 `skipped_out_of_scope`；建议 key 加 provider+model 或先按 scope 过滤事件再聚合 |
| S6 | `enableAi` 默认关闭且 `skipped_no_model` 误标 | 明确手动分析的默认是否启用 AI；为“用户关闭 AI”增加独立 `skipped_ai_disabled`，不要把 `stats.failed` 算进去 |
| S7 | 缓存无上限、不同签名无全局并发上限 | 给 `cache` 加 LRU/上限；给 AI 调用加全局并发信号量；错误风暴时先排队/丢弃而不是无限并发 |
| S8 | 归档后 7 天冷却导致重复 AI | 在分析记录里记录 `archive_cooldown`；考虑同签名在冷却期内直接跳过 AI，避免每 10 分钟重试 |
| S9 | 文档/注释与实现不一致 | `realtimeRuleParser.js:249` 注释写“逐条日志可查”但实际是每次解析；`coldStartJob.js:1` 顶部仍写“生成规则候选”；统一注释和文案 |

### 6.3 可接受（作为本轮范围收缩，但必须写明）

| 编号 | 事项 | 可接受的前提 |
|---|---|---|
| A1 | 页面仍保留手动新建规则、候选审核、测试器 | 在验收清单把 RE08 标为“延期”，并在 v1.4 明确“页面大改下一轮”；不能既保留入口又写“无人工入口” |
| A2 | 30 天归档清理本轮不做 | 把 RE06 标为“部分延期”，同时给出 `optimizerAnalysisRecords` 的保留期/容量结论；不能只延后规则清理而放过新表 |
| A3 | 用 `ANALYZE_CANDIDATE` 替代 `AI_PARSE_REQUEST/RESULT` | 同步修 RE01/RE09 的前缀文案，或在 `ruleEngineLog.js` 补 `AI_PARSE_*`；不能两份文档各说各的 |
| A4 | `unknownSignatureWorker.js` 旧 5/10/20 代码保留 | 标注废弃、不在调度器注册，并在后续清理；当前它确实没有生产调用，不算功能回归 |
| A5 | 单进程内存单飞/配额 | 如果产品只保证单实例本地运行，可接受；但要在文档写明“多实例/重启不保证去重和配额” |

## 7. 建议新增的 v1.4 验收项（RE10～RE14）

> 目的：把四条口述需求变成可执行、可复核的验收，不再借用 v1.3 的 RE01～RE09。

| 编号 | 验收项（用户可观察） | 禁止项 | 验收方式 |
|---|---|---|---|
| OPT-RE10 | 手动历史分析严格按“筛错 → 去重 → 查规则 → 模板 → AI”执行；构造 10 条同签名错误，AI 最多 1 次，9 条 `skipped_duplicate`；已有规则时 AI 0 次且记 `skipped_existing_rule`；非错误行记 `skipped_not_error` | 禁止先查规则后去重导致 stats/记录不一致；禁止写候选表 | mock 事件 + job stats + 逐条记录一致性断言 |
| OPT-RE11 | 任意一条实时错误日志都能按 `traceId/requestId/entryFingerprint` 查到分析记录，包含：是否分析、结果、原因；命中规则/单飞合并/缓存命中/配额耗尽/无模型也各有一条明确结果 | 禁止只按“每次解析”记录；禁止命中路径完全无记录 | 构造命中、miss、并发、缓存、配额场景，逐条查询 API |
| OPT-RE12 | 优化器开启后，历史日志分析只由用户手动按钮触发；调度器周期内没有任何 AI 调用；设置页没有定时分析开关/间隔 | 禁止后台定时读日志做 AI 分析 | 调度器单测 + 设置页检查 + 日志 grep |
| OPT-RE13 | 同一 `(provider, category)` 的覆盖语义有唯一结论：要么 DB active 始终 1 条（槽位键），要么明确 action 是槽位维度；覆盖时写 `overwritten` 事件并保留旧条件摘要，TTL 续期 | 禁止“更新但不留旧条件/不续期”；禁止同一 provider+category 因 action 变化无限追加 | 连续解析不同 action/不同签名 + 查 `optimizerActions`/`optimizerRuleEvents` |
| OPT-RE14 | 边界有明确结论：AI 配额重启后是否保留、AI 非法 status 是否拒绝、进程重启后 running job 是否恢复、分析记录保留期/上限是多少 | 禁止“只写代码不写结论” | 文档审查 + 针对性单测/故障注入 |

## 8. 评审限制与后续建议

- 本轮未运行测试：工作区没有 `node_modules`，且任务要求“只评审、不改代码”；上述结论基于源码与文档静态对照。建议合入前在完整依赖环境跑 `cd tests && npx vitest run unit/optimizer-*.test.js`，并用 `verify-no-regression.mjs` 判定回归。
- 建议先完成 M1（验收基线）和 M2（定时分析去留）两项决策，再决定 M3/M4 是“本轮实现”还是“本轮明确延期”。这两项决定会直接改变 RE02/RE03/RE05/RE06/RE07/RE08 的验收结论。
- 如果本轮目标只是“先跑通四条主路径”，可以把 M3/M4/M8 标记为下一轮，但必须在 v1.4 和验收清单里写成“已知缺口 + 下一轮编号”，不能继续保留 v1.3 的“必须项/待开发”表述。
