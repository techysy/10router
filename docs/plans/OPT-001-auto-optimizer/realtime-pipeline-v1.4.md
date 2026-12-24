# OPT-001 实时规则化 v1.4：报错即分析 + 历史流水线 + 分析记录

> **2026-12-18 起被 [requirements-v2.md](./requirements-v2.md) 取代**：本文保留为 v1.4 实现记录，不再是需求或验收依据。文中“不做 AI 协议重写/不改槽位键/保留定时分析/不做 30 天清理/限流只写冷却”等取舍与 v2 冲突，冲突处一律以 v2 为准；旧版从未投入使用，不保留兼容与迁移。
>
> 2026-12-18。本文件是 v1.4 阶段的实现记录；Phase 拆分可参考，但每个 Phase 的验收口径已被 v2 覆盖。
>
> 关系说明：v1.3（`rule-engine-v1.3.md`）已经定义了“请求报错实时规则化”的方向，但实现仍停在 v1.2（定时分析 + 5/10/20 阈值 + 5 分钟轮询 + 候选人工确认）。本计划只实现用户本轮口述的 4 条流程，并把 v1.3 中已有但未落地的部分收敛为可交付的最小闭环；页面大改、规则槽位键改造、归档保留期清理不在本轮范围。

## 1. 本轮用户流程（锁定）

1. 每次请求出错，先拿这条错误匹配现有规则，命中就按规则处理。
2. 匹配不到（或规则读取/匹配异常）就直接交给 AI 分析；**不再等待 5/10/20 累计阈值，不再 5 分钟轮询**。
3. 历史日志分析只由用户手动按钮触发，作为第一次初始化：先筛出错误数据 → 再按签名去重 → 再查是否已有规则 → 剩下的才送 AI。
4. 每条日志的“分析到没分析、结果是什么、为什么没分析”都要落库、可按单条日志查询。

## 2. 与 v1.3 的关系

### 2.1 v1.3 已有、本轮直接复用

| 能力 | 现有实现 |
|---|---|
| 错误签名归一化、结构化匹配、请求路径同步决策 | `open-sse/services/errorSignature.js`、`ruleMatcher.js`、`errorRouter.js`，由 `combo.js` 失败分支调用 |
| 模板库（限流/配额/授权/网络/5xx 等） | `src/lib/optimizer/ruleTemplates.js` |
| 规则表与 TTL/衰减/归档 | `src/lib/optimizer/ruleRepository.js`（`upsertRule`、`archiveExpiredErrorRules`、`decayErrorRules`） |
| AI 调用与降级模型 | `src/lib/optimizer/analysisModelClient.js` |
| AI 输出校验 | `src/lib/optimizer/ruleInduction.js`（`buildInductionPrompt`、`validateInductionOutput`） |
| 规则引擎日志前缀与采样 | `src/lib/optimizer/ruleEngineLog.js` |
| 规则运行时快照 | `src/sse/services/optimizerRuntime.js` |

### 2.2 v1.3 已有设计、但本轮才实现

- 未命中立即异步解析（v1.3 §5.4、§13 Phase 3.1）：`ruleEngine.handleRuleEngineOutcome` 未命中分支直接触发解析。
- 删除 5/10/20 出队阈值与 5 分钟轮询（v1.3 §2、§13 Phase 3.2）。
- 解析成功直接覆盖写规则、不产候选（v1.3 §7、§13 Phase 1.3）。
- 解析记录可观测（v1.3 §12.1 的 `optimizerAiParseRecords`，本轮落为 `optimizerAnalysisRecords`）。

### 2.3 用户本轮口述新增、v1.3 未明确的部分

- **历史日志四段流水线**：筛错误 → 按签名去重 → 查已有规则 → 剩余才分析。v1.3 只写了“保留手动补跑”，没有定义筛选/去重/查规则的顺序和逐条记录。
- **逐条日志分析记录**：v1.3 只规划了解析请求记录（按 AI 调用），本轮要求按“单条日志/单个签名代表”记录是否分析、结果与原因，支持按日志/签名/任务查询。
- **历史分析直接生成规则**：v1.3 倾向不设候选队列；本轮明确历史初始化的产物就是规则，不再要求人工确认。

### 2.4 本轮不做

- 不改 `ruleKey` 为 `auto|provider|category`（仍沿用现有 `namespace|provider|category|action`，避免迁移风险）。
- 不做页面大改、不删除手动新建规则/测试器/回放入口。
- 不做归档规则 30 天硬删除；TTL/衰减/归档继续由现有生命周期调度负责。
- 不改 `open-sse/services/combo.js` 的阻断语义；只在 `errorRouter.js` 的异常分支补一次回调，让宿主知道“读不出来”。

## 3. 阶段划分与验收点

### Phase 1：报错即匹配、未命中即异步调 AI

**行为**

1. `combo.js` 失败分支继续同步调用 `evaluateRoutingError`；命中规则立即按现有语义执行冷却/避让。
2. 未命中：`handleRuleEngineOutcome` 先写 `optimizerUnknownSignatures` / `optimizerErrorEvents` / 日志，然后 **fire-and-forget** 调 `triggerRealtimeParse`，不 await、不阻塞请求。
3. 解析顺序：模板优先 → 模板未命中才调 AI；限流类（short_rate_limit / quota_exhausted / queue）不生成持久规则。
4. 解析成功：直接 `upsertRule`（同 `ruleKey` 覆盖，version+1），立即刷新运行时快照，下一次同签名请求直接命中。
5. `errorRouter` 内部异常时仍回调宿主 `onResult({ matched:false, failedOpen:true })`，宿主同样触发解析。
6. 删除 `optimizerScheduler` 里的未知签名 5 分钟轮询；调度器只保留刷新/衰减/TTL 归档/命中计数 flush。
7. 删除“必须开启定时分析才轮询”的耦合：实时解析只依赖优化器总开关和 AI 配置。

**Token 控制**

- 模板/确定性优先，只有模板未命中的未知签名才调 AI。
- 同签名单飞：并发只发 1 次 AI；成功结果缓存 5 分钟；失败按 10 分钟/1 小时退避，最多 3 次。
- 每日 AI 调用上限默认 100（沿用 `aiInductionQuota.js`），超限只记录 `skipped_quota`，不调用 AI。
- 输入只带签名、供应商、状态码和最多 5 条截断样本；输出 `max_tokens` 沿用 1500。
- AI 调用使用现有内部鉴权头，宿主 `context.internal` 跳过规则引擎，避免递归。

**验收**

- 命中规则时 AI 调用次数为 0，请求路径无额外等待。
- 首次未命中：日志出现 `RULE_MISS`，随后异步出现 `ANALYZE_CANDIDATE`（或解析记录）；请求先返回，不被 AI 阻塞。
- 同一签名 10 个并发错误只调用 1 次 AI。
- AI 返回合法规则后，第二次同签名错误直接 `RULE_HIT`，不再调用 AI。
- 限流类未命中不产生持久规则。
- 调度器单测中不再出现 `runUnknownSignaturePoll` 调用。

**涉及文件**

- 新增：`src/lib/optimizer/ruleCategories.js`、`src/lib/optimizer/autoRuleWriter.js`、`src/lib/optimizer/realtimeRuleParser.js`
- 修改：`src/lib/optimizer/ruleEngine.js`、`src/sse/services/optimizerScheduler.js`、`open-sse/services/errorRouter.js`
- 测试：`tests/unit/optimizer-realtime-parser.test.js`、`tests/unit/optimizer-scheduler-timer.test.js`

### Phase 2：手动历史分析流水线

**行为**

1. 入口保持 `POST /api/optimizer/rules/jobs`（手动按钮），不新增定时触发。
2. 流水线严格按顺序：
   - **筛错误**：只保留 `status >= 400` 或 `status === 0`（网络层）的事件；非错误行记 `skipped_not_error`。
   - **去重**：按归一化签名分组；同一签名只有第一条进入后续阶段，其余记 `skipped_duplicate`。
   - **查规则**：用当前 `active/decaying` 错误规则快照做结构化匹配；命中记 `skipped_existing_rule`，不调 AI。
   - **模板**：未命中规则的签名先走模板；限流类只记 `skipped_rate_limit`（可保留慢性校准）。
   - **AI**：剩余签名才调用分析模型；合法输出直接写规则，非法/失败记对应原因。
3. 历史分析直接 `upsertRule`，不再产生 `pending` 候选；`optimizerRuleCandidates` 不再写入。
4. job 统计保留并扩展：`filtered`、`duplicates`、`matchedExisting`、`templateRules`、`aiRules`、`skippedRateLimit`、`failed`。

**验收**

- 构造 10 条同签名错误：1 条进入分析，9 条记 `skipped_duplicate`，AI 最多 1 次。
- 构造已存在规则能匹配的签名：记 `skipped_existing_rule`，AI 调用 0 次。
- 构造非错误行：记 `skipped_not_error`。
- 合法 AI 输出后规则表新增/更新 1 条 active 规则，job stats 与逐条记录一致。
- 历史分析不会写入候选表。

**涉及文件**

- 修改：`src/lib/optimizer/coldStartJob.js`
- 复用：`autoRuleWriter.js`、`ruleRepository.js`、`ruleMatcher.js`
- 测试：`tests/unit/optimizer-cold-start-job.test.js`

### Phase 3：分析记录落库与按单条日志查询

**表结构：`optimizerAnalysisRecords`（新增，schema v7 / 迁移 012）**

| 列 | 类型 | 说明 |
|---|---|---|
| id | TEXT PRIMARY KEY | 记录 UUID |
| source | TEXT NOT NULL | `realtime` / `history` |
| jobId | TEXT | 历史分析任务 ID |
| traceId | TEXT | 请求链路 ID |
| requestId | TEXT | 请求 ID |
| entryId | TEXT | 实时缓冲条目 ID |
| entryFingerprint | TEXT | 日志行指纹（去重/单条定位） |
| provider | TEXT | 规范供应商 |
| model | TEXT | 模型 |
| statusCode | INTEGER | 上游状态码 |
| signature | TEXT | 归一化错误签名 |
| rawLine | TEXT | 截断后的日志样本（≤1000 字符） |
| stage | TEXT NOT NULL | `filter` / `dedupe` / `match` / `template` / `ai` / `quota` / `error` |
| result | TEXT NOT NULL | `rule_created` / `rule_updated` / `rule_matched` / `template_rule` / `skipped_not_error` / `skipped_duplicate` / `skipped_existing_rule` / `skipped_out_of_scope` / `skipped_rate_limit` / `skipped_quota` / `skipped_no_model` / `ai_failed` / `invalid_ai_output` / `error` |
| reason | TEXT | 可读原因 |
| ruleId | TEXT | 写入/命中的规则 ID |
| category | TEXT | 规则类别 |
| action | TEXT | 规则动作 |
| aiModel | TEXT | 实际使用的分析模型 |
| promptTokens | INTEGER | 输入 token（上游返回时记录） |
| completionTokens | INTEGER | 输出 token |
| durationMs | INTEGER | AI 耗时 |
| createdAt | TEXT NOT NULL | 记录时间 |

索引：`(source, createdAt)`、`(signature, createdAt)`、`(jobId, result)`、`(traceId)`、`(entryFingerprint)`。

**写入点**

- 实时链路：`realtimeRuleParser` 每个终态写 1 条（命中模板、AI 成功、限流跳过、配额跳过、AI 失败、非法输出、异常）。
- 历史链路：`coldStartJob` 对每条事件写 1 条（包括被筛掉、重复、命中已有规则的事件）。
- 单条日志上限：`rawLine` 截断 1000 字符；历史任务沿用 `maxEvents`（默认 10000）限制总记录数。

**查询 API**

`GET /api/optimizer/analysis-records`

查询参数：`source`、`jobId`、`traceId`、`signature`、`result`、`limit`（默认 200，最大 1000）、`offset`。

返回：

```json
{
  "records": [],
  "total": 0,
  "filters": { "source": null, "jobId": null, "traceId": null, "signature": null, "result": null }
}
```

**页面**

- 规则引擎页新增“分析记录”页签，支持按 source / result / signature / jobId 过滤，表格展示：时间、来源、阶段、结果、供应商/模型、状态码、签名、规则、原因。
- 不新增独立页面，不删除现有页签。

**验收**

- 任意一次实时解析后，能按 traceId 或 signature 查到对应记录及结果。
- 手动历史任务完成后，能按 jobId 查到“总事件 / 跳过 / 去重 / 命中已有规则 / 写规则 / 失败”的逐条记录。
- 被筛掉的非错误日志也有记录，`result=skipped_not_error` 且 `reason` 可读。
- 查询 API 无记录时返回空数组和 0，不报错。

**涉及文件**

- 新增：`src/lib/optimizer/analysisRecordRepository.js`、`src/app/api/optimizer/analysis-records/route.js`
- 修改：`src/lib/db/schema.js`、`src/lib/db/migrations/012-optimizer-analysis-records.js`、`src/lib/db/migrations/index.js`、`src/lib/db/index.js`、`src/lib/optimizer/realtimeRuleParser.js`、`src/lib/optimizer/coldStartJob.js`、`src/app/(dashboard)/dashboard/optimizer/rules/RuleEngineClient.js`、`public/i18n/optimizer/{zh-CN,zh-TW,ja}.json`
- 测试：`tests/unit/optimizer-analysis-records.test.js`

## 4. 提交与验收节奏

1. **P0 计划留档**：本文件 + `plan.md` 增加指向；提交并推送。
2. **P1 实时链路**：代码 + 定向测试；对照 §3 Phase 1 验收点后提交推送。
3. **P2 历史流水线**：代码 + 定向测试；对照 §3 Phase 2 验收点后提交推送。
4. **P3 分析记录**：表/API/UI + 定向测试；对照 §3 Phase 3 验收点后提交推送。

每个阶段的提交信息格式：`feat(optimizer): <阶段名>`；提交前执行：

```bash
npm run check:open-sse
npx eslint <touched files>
cd tests && npx vitest run unit/optimizer-<area>.test.js
```

## 5. 风险与回滚

| 风险 | 处理 |
|---|---|
| 错误风暴导致 AI 风暴 | 同签名单飞 + 成功缓存 + 失败退避 + 每日配额 |
| AI 分析请求递归触发优化器 | 内部鉴权头 + `context.internal` 跳过规则引擎；补并发单测 |
| AI 生成错误规则误伤 | 只允许 cooldown/avoid/observe；严格校验；规则 TTL/衰减/归档；保留手动归档 |
| SQLite 写压力 | 解析全程异步；记录表按索引查询；历史任务限制 `maxEvents` |
| 历史任务重复点击 | 沿用 `createAnalysisJob` 的 running 防重入（409） |
| 规则写入后不立即生效 | 写规则后 `refreshOptimizerRuntime({ force: true })` |
| 改动 open-sse 越界 | 只改白名单内 `errorRouter.js`，且仅在异常分支补回调；提交前跑 `npm run check:open-sse` |

## 6. 明确不在本轮范围

- 规则槽位键从 `namespace|provider|category|action` 改为 `auto|provider|category`。
- 归档规则 30 天物理清理、候选/job/未知签名/错误事件的保留期清理。
- 删除定时聚合分析 UI、删除手动新建规则/测试器/回放入口。
- 把 AI 输出从“策略字段”改为“只输出 match”的协议重写。
