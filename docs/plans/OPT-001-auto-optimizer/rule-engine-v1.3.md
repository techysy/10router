# OPT-001 智能路由规则化改造方案（v1.3 自动化实时版）

> 2026-12-17。本文件是现行唯一权威计划，取代 [rule-engine-v1.2.md](./rule-engine-v1.2.md)（v1.2 仅作历史记录，不再作为开发依据）。
>
> 核心修正：从“批量日志 + AI 归纳策略 + 候选人工确认”改为“**请求报错实时规则化**：固定解析/模板优先，未识别错误**立即触发 AI 只做结构化规则解析**，系统按固定映射执行策略，规则覆盖更新并带完整退出与清理机制”。

## 1. 用户原始目标（锁定，不再扩展/改写）

1. **完全自动、实时规则化**：每次请求报错都实时识别；已知错误/限流直接解析，未知错误实时触发 AI 解析并生成匹配规则，不依赖定时任务或人工确认。
2. **AI 只做规则解析，不做策略分析**：AI 只输出结构化匹配条件（`status` / `bodyContains` / `bodyNotContains` / `headerContains`）；**禁止生成裸正则、禁止输出 category/action/confidence/reason 等策略字段**。策略由系统固定映射表决定。
3. **省 token**：模板/正则解析优先；相同签名单飞、缓存、失败退避、日配额；只有真正未匹配的错误才调用 AI。
4. **AI 分析目标可选模型或组合**：基础设置中删除定时分析相关配置，仅保留总开关、分析目标（单模型或已有组合）、超时与安全上限。
5. **请求策略改为“分析匹配规则”**：自动化处理，**不提供手动新增规则、手动测试器、候选确认队列等人工入口**；页面展示匹配规则、AI 解析记录/结果、策略命中与冷却记录，保留用户手动补跑历史日志（不自动定时）。
6. **覆盖而不是追加**：同一 `(provider, category)` 只保留一条自动策略槽位；新的解析结果覆盖更新该规则版本，不新增第二条 active 规则。
7. **退出机制**：所有自动规则都有 TTL / 分段衰减 / 归档 / 归档保留期后定期清理；限流与冷却到期自动解除，不永久存在。
8. **日志完整可观测**：日志与日志页新增错误事件、AI 解析请求/结果、规则命中、冷却写入、规则生命周期记录，可按 traceId / provider / 规则过滤查看。

## 2. 明确不做 / 从 v1.2 移除

- 不做“定时分析”配置与定时 AI 轮询（删除 `analysisScheduleEnabled`、分析间隔等设置项及其调度触发）。
- 不做未知签名“累计 5/10/20 次或 5 分钟轮询才分析”的出队阈值；首次未匹配错误即触发实时解析（同时做单飞去重，避免并发风暴）。
- 不做 AI 策略归纳（AI 不再输出 action/category/confidence/reason），不要求回放通过后才上线（改为严格 schema + 样本包含校验 + 系统固定策略 + TTL 退出）。
- 不做请求策略页的手动新增规则、草稿测试器、批量回放按钮、候选确认/驳回审核队列、手动应用动作。
- 不生成 `exclude` / `excludeAll` / `pause` 等高风险动作；自动策略只允许系统映射表中的 `cooldown` / `avoid`（以及仅记录的 `observe`，如映射需要）。
- 不再把“生成策略建议”作为主概念；对应页面改为“分析匹配规则”。

## 3. 总体架构

```text
请求路径（combo.js 失败分支 / fusion 面板）
   │  仅同步做：错误归一化 + 模板/规则匹配 + 固定策略决策 + 供应商冷却写入
   ▼
evaluateRoutingError（open-sse/services/errorRouter.js，已有白名单）
   ├─ 命中模板/活跃规则 ──► 按系统映射执行 cooldown/avoid ──► 写 COOLDOWN_SET 日志并回传到宿主
   └─ 未命中 ──► 记录 ERROR_EVENT/RULE_MISS ──► 立即异步触发实时 AI 解析服务
                                                   │
                    ┌──────────────────────────────┴──────────────────────────────┐
                    ▼                                                             ▼
          确定性限流解析（Retry-After / resetAt / 队列）              AI 规则解析（只输出 match）
          → 仅写 cooldown 状态与冷却参数校准，不生成持久规则            → 严格 schema 校验
                                                                       → 覆盖写入 (provider, category) 槽位
                                                                       → 刷新活跃规则快照（下一次请求立即生效）
                                                                       → 写 AI_PARSE_REQUEST/RESULT 日志与解析记录表
```

- 请求路径不等待 AI：异步触发解析，请求按当前错误状态立即回退；下一次同签名请求命中新规则。
- 同签名并发/短时间重复错误由单飞锁 + 解析结果缓存合并为一次 AI 调用。

## 4. 固定策略映射表（系统决定，不由 AI 决定）

类别判定优先由确定性解析得到（状态码 + 模板/关键词 + 时间参数提取）；AI 只负责为未识别错误产出结构化匹配条件，类别取触发时的确定性分类结果。

| category | 判定依据（确定性） | action | 冷却/时长上限 | 持久规则 | 退出机制 |
|---|---|---|---|---|---|
| `short_rate_limit` | 429 且无配额信号，或限流模板 | `cooldown` | Retry-After/resetAt，默认 30s，封顶 900s | 否（只写冷却状态 + 校准 provider/category 冷却配置） | 到期自动解除 |
| `quota_exhausted` | 配额/余额/credit 模板，或 resetAt 远未来 | `cooldown` | resetAt 差值，封顶 24h（不被 900s 截断） | 否（只写冷却状态 + 校准参数） | 到期自动解除 |
| `queue` | 排队/繁忙模板 | `cooldown` | 默认 30s，封顶 600s | 否 | 到期解除 |
| `auth_or_forbidden` | 401/403 模板或状态码 | `avoid` | TTL 24h，maxTtl 7d，分段衰减 | 是（槽位规则） | TTL/衰减/归档/清理 |
| `server_error` | 5xx 非限流 | `cooldown` | 按配置退避，封顶 600s；规则 TTL 24h | 是（槽位规则，命中续期） | TTL/归档/清理 |
| `transport` | 超时/连接/网络错误 | `cooldown` | 封顶 300s | 是（可选，TTL 1h） | TTL/归档/清理 |
| `model_not_found` / 内容/上下文错误 | 模板或状态码 | `avoid` | TTL 24h，maxTtl 7d，衰减 | 是（槽位规则） | TTL/衰减/归档/清理 |
| `unknown` | 状态无法归类且未匹配模板 | `observe` 或短 `cooldown` | 按状态兜底封顶 600s；规则 TTL 24h | 是（槽位规则） | TTL/归档/清理 |

- 所有上限与默认值集中在配置常量中维护，禁止散落硬编码；限流类参数写 `optimizerCooldownConfig` 做 `(provider, category)` 校准。
- 不生成永久规则：每条持久规则必须带 `ttlMs`；`avoid` 走分段衰减，`cooldown` 规则到期自动退出匹配。

## 5. 实时错误处理流程（请求路径）

1. 上游错误返回后，组合/fusion 调用 `evaluateRoutingError`（已有 open-sse 引擎边界不变）。
2. 同步执行：归一化签名 → 提取 `retryAfterMs/resetAtMs/accountLockMs` → 先模板库匹配 → 再活跃规则快照匹配。
3. 命中：
   - 按第 4 节映射执行策略；需要冷却时写供应商级冷却（已有 `recordRuleCooldown`）。
   - 记录命中（内存计数 + 定时 flush），输出 `RULE_HIT` / `COOLDOWN_SET` 日志，持久化错误事件。
4. 未命中：
   - 写入/更新未知签名记录与 `optimizerErrorEvents`，输出 `RULE_MISS` / `ERROR_EVENT`。
   - **立即异步提交实时 AI 解析任务**（不等待请求结束，不阻塞主路由）。
   - 同签名单飞：已有解析中或缓存命中（成功/失败退避期内）直接跳过 AI 调用；重复错误只累加证据计数与样本。
   - 解析失败按退避策略重试（建议：首次后 10 分钟、1 小时、24 小时，最多 3 次）；超过后保持失败记录，等待后续日志/手动重试或清理。
   - 每日解析调用上限（默认 100 次/天，可配置）用完后不再调用 AI，只记录未知签名，确保 token 可控。
5. AI 解析成功：
   - 严格校验通过后，立即覆盖写入 `(provider, category)` 槽位规则（见第 6 节）。
   - 立即刷新请求路径活跃规则快照（不等定时刷新），保证下一次同签名请求命中。
   - 写入解析记录表 + `AI_PARSE_REQUEST`/`AI_PARSE_RESULT` 日志 + 规则生命周期日志。

## 6. AI 规则解析协议（只输出结构化条件）

### 6.1 输入

- provider、statusCode、归一化签名文本、脱敏后的少量错误样本（最多 3 条、每条截断）、确定性提取参数（retryAfterMs/resetAtMs/accountLockMs）。
- 不给 AI 策略选项、不给 action 列表、不让 AI 决定冷却时间。

### 6.2 输出（严格 JSON，仅此结构）

```json
{
  "match": {
    "status": [429],
    "bodyContains": ["insufficient_quota"],
    "bodyNotContains": [],
    "headerContains": []
  }
}
```

- **禁止字段**：`bodyRegex`、`regex`、`pattern`、`action`、`category`、`confidence`、`reason`、`cooldownMs`、`ttlMs` 等；出现即判校验失败。
- **校验规则**：
  - `status` 为非空整数数组，必须包含本次观测状态码，范围 100-599；
  - `bodyContains` / `bodyNotContains` / `headerContains` 仅允许字符串数组（最多 10 项、单项 1-80 字符）；`bodyContains` 中每个关键词必须真实出现在样本归一化/原始文本中（防幻觉）；
  - 至少一个结构化条件用于区分错误（`status` 之外至少 `bodyContains` / `headerContains` 之一，或 `bodyNotContains` 有值）；
  - 禁止任何正则语法字段；匹配器本身仍只支持第 6.3 节白名单条件。
- 校验失败：记录 `AI_PARSE_RESULT`（failed + 错误原因），进入退避重试，绝不写入规则。

### 6.3 匹配器能力

- 继续支持 `status` / `bodyContains` / `bodyNotContains` / `headerContains` 四个结构化字段；不解析、不编译任何正则字符串。
- 为支持同一策略槽位覆盖多个错误样本，`matchJson` 允许条件组：`conditions: [{status, bodyContains, bodyNotContains, headerContains}, ...]`（组间 OR，组内 AND）；单条旧格式继续兼容。
- 已知错误的确定性正则/模板只存在于系统内置解析库（`ruleTemplates.js` / 限流时间解析），AI 不接触正则。

## 7. 规则覆盖与槽位模型

- **策略槽位**：同一 `(provider, category)` 只允许一条 active/decaying 自动规则。
- `ruleKey` 改为稳定槽位键：`auto|${provider}|${category}`（历史 `migrated|...` 保留隔离；不再拼接 action）。
- 新解析结果写入时：
  1. 按槽位查找现有规则；
  2. 用新 `matchJson` 中对应签名的条件组替换/补充（同签名覆盖，不同签名以 `conditions` 分组并存于同一策略槽位）；
  3. `version + 1`、刷新 `activatedAt/lastHitAt/ttl`，原版本快照写入 `optimizerRuleEvents`（`eventType='overwritten'`）；
  4. 不再新增第二条 active 行；历史重复 active 行在迁移/清理时归档。
- 模板命中：直接生成/覆盖槽位规则（`source='template'`），无 AI 调用。
- 旧 v1.2 规则迁移：`ruleKey='${namespace}|${provider}|${category}|${action}'` 的 active 规则按槽位合并去重，重复归档；`user_override` 旧规则保留现状但页面不再提供新增/编辑入口，到期归档。
- 规则版本更新同样立即刷新请求路径运行时快照。

## 8. 退出机制与定期清理

1. **冷却类**：`cooldown` 是状态而非永久策略，到期自动失效；`optimizerCooldownConfig` 校准值带更新时间，可按周期重新校准。
2. **持久规则 TTL**：所有自动规则创建/覆盖时写入 `ttlMs`、`maxTtlMs`、`activatedAt`。
3. **分段衰减**：`avoid` 类每 6h 权重 ×0.5，3 步归零归档；命中可刷新步进但不突破 `maxTtlMs`（默认 7 天）。
4. **到期归档**：TTL/maxTtl 到期转 `archived`（不直接硬删），记录 `archiveReason/archivedAt`。
5. **归档保留期清理**：新增周期性清理任务（默认每 6 小时，与生命周期调度合并）删除 `archived` 超过保留期（默认 30 天）的规则及其生命周期事件、旧解析记录，避免规则库无限膨胀；active/decaying 规则永不直接删除。
6. **重新生成**：归档后若再次出现同签名未命中，按新解析覆盖/新建槽位规则（可保留 7 天冷却避免抖动，冷却期内只写冷却状态与日志）。
7. 清理任务不调用 AI，不产生 token 消耗。

## 9. 基础设置调整

- **删除**：定时分析开关、分析间隔/周期、自动分析相关旧配置项及其 UI；调度器不再执行 AI 定时分析（只保留生命周期/衰减/清理/命中 flush）。
- **保留/调整**：
  - `enabled`：自动规则总开关；
  - `analysisTarget`：分析目标，`{ type: "model" | "combo", name: string }`，UI 下拉可选单个模型或已有组合；调用仍走本机内部 `/api/v1/chat/completions`（请求标记 internal，跳过规则引擎防递归）；
  - `analysisTimeoutMs`：默认 20s，范围 1000-120000；
  - `aiDailyLimit`：每日 AI 解析次数上限，默认 100；
  - 旧 `analysisModel.model/fallbackOrder/routerModel` 字段做迁移兼容（读取时映射到新 target，保存新结构后忽略旧字段）。
- **冷启动/历史日志**：不再自动定时；保留页面上的“手动补跑历史日志”按钮（用户选择时间范围/供应商，触发一次性解析，不自动循环），解析结果同样自动写入/覆盖规则并记录日志，不做候选确认队列。

## 10. 请求策略页面（“分析匹配规则”）

页面路径沿用 `src/app/(dashboard)/dashboard/optimizer/...`，主视图改为“分析匹配规则”，移除人工操作入口：

- **匹配规则 tab（只读）**：槽位规则列表（provider/category/action/version/状态/TTL 剩余/命中次数/最近命中/误伤率/条件组摘要）；展开看结构化条件、系统策略、生命周期事件；仅允许手动归档（应急开关，不做手动新增/编辑/测试/回放）。
- **AI 解析记录 tab**：按时间倒序展示 `optimizerAiParseRecords`（签名、provider/status、模型或组合、耗时、成功/失败/退避/单飞合并、AI 输出 match、写入/覆盖结果、错误原因）；失败项展示重试次数与下次重试时间。
- **命中与冷却 tab**：`RULE_HIT` 统计、`COOLDOWN_SET` 当前供应商冷却状态、`optimizerCooldownConfig` 校准参数、过期/归档/清理统计。
- **手动补跑**：选择历史日志范围执行一次解析补跑（保留原手动冷启动能力，去掉策略建议/候选概念）。
- **删除**：旧“生成策略建议”策略建议 UI、候选确认/驳回队列、手动新建规则表单、测试器、批量回放 UI 及相关 API（`POST /api/optimizer/rules` 手写创建、`/rules/test`、`/rules/replay`、`/rules/candidates` 审核等按第 12 节处置）。

## 11. 日志与日志模块

新增/调整结构化前缀（统一写入现有应用日志与控制台缓冲）：

| 前缀 | 含义 | 关键字段 |
|---|---|---|
| `[ERROR_EVENT]` | 上游错误归一化事件 | traceId, requestId, provider, model, status, sig, retryAfterMs/resetAtMs |
| `[RULE_HIT]` | 模板/规则命中 | ruleId, category, action, version, cooldownMs, model |
| `[RULE_MISS]` | 未命中并触发 AI 解析 | sig, provider, status, parseJobId/coalesced |
| `[AI_PARSE_REQUEST]` | AI 解析请求 | parseId, sig, provider, status, targetType/targetName, sampleCount |
| `[AI_PARSE_RESULT]` | AI 解析结果 | parseId, ok, durationMs, matchJson 摘要, ruleId, version, overwritten, error |
| `[COOLDOWN_SET]` | 供应商冷却写入 | provider, model, category, action, ruleId, cooldownMs, expiresAt, source |
| `[RULE_LIFECYCLE]` | 规则生命周期 | ruleId, eventType(created/overwritten/decayed/archived/purged), version, reason |

- 日志查看器（`OptimizerLogView.js`）：
  - 视图切换保留“路由决策 / 规则引擎 / 全部日志”，规则引擎视图筛选标签更新为上述前缀（兼容旧 `ANALYZE_*` 展示）；
  - 支持按 traceId 串联查看：一次请求的错误事件 → 规则未命中 → AI 解析请求/结果 → 规则覆盖 → 下次命中；
  - 解析结果详情可展开查看 AI 输出的结构化 match 与写入/覆盖的 ruleId/version。
- 日志采样：`RULE_HIT`/`COOLDOWN_SET` 可按规则或 provider 每分钟限流采样避免刷屏，但 DB 事件表全量保留；`AI_PARSE_REQUEST/RESULT` 不采样（每次调用都记录）。

## 12. 数据模型与现有代码处置

### 12.1 数据层

- 复用既有 `optimizerActions`（规则槽位）与 6 张表；schema 版本升至 v7，迁移 `012-optimizer-realtime-rules.js`：
  - 新增表 `optimizerAiParseRecords`：`parseId(PK)`、`signature`、`provider`、`statusCode`、`sampleHash`、`requestAt`、`durationMs`、`targetType`、`targetName`、`resultStatus`（success/failed/coalesced/skipped_quota）、`matchJson`、`ruleId`、`ruleVersion`、`overwritten`、`error`、`createdAt`；
  - `optimizerUnknownSignatures` 增加/调整字段：`lastParseAt`、`parseStatus`、`parseError`、`nextRetryAt`、`parseAttempts`（移除 5/10/20 窗口阈值依赖）；
  - `optimizerActions.ruleKey` 槽位键语义；`matchJson` 兼容 `conditions` 条件组；
  - 设置数据结构调整（`analysisTarget`/`aiDailyLimit`，忽略旧定时字段）。
- 备份恢复列清单/表清单同步更新。

### 12.2 现有模块处置

| 模块/文件 | 处置 |
|---|---|
| `open-sse/services/errorSignature.js`、`ruleMatcher.js`、`errorRouter.js` | **保留**；匹配器扩展支持 `conditions` 条件组；错误路由动作仅保留 cooldown/avoid/observe |
| `open-sse/services/combo.js`、`modelRateLimitCooldown.js` | **保留**，规则阻断语义不变；新增 `recordRuleCooldown` 已有 |
| `src/lib/optimizer/errorSignature.js`、`ruleMatcher.js`、`cooldownPolicy.js` | 保留 re-export/冷却封装 |
| `ruleEngineLog.js` | 扩展新前缀与解析/字段序列化 |
| `ruleRepository.js` | `ruleKey` 槽位覆盖写入、条件组合并、生命周期事件（overwritten/purged）、归档清理查询、解析记录 CRUD；移除/保留旧审核接口按兼容处理 |
| `ruleEngine.js` | `handleRuleEngineOutcome`：命中即记录；未命中立即调用实时解析服务（替换入队等阈值）；记录 `AI_PARSE_*` 与事件 |
| `unknownSignatureWorker.js` | 重写为实时解析服务/改为 `realtimeRuleParser.js`（单飞、缓存、退避、配额、并发限制）；不再由 5 分钟调度触发 |
| `optimizerScheduler.js` | 删除定时 AI 分析轮询；保留刷新运行时、衰减、归档、归档清理、命中 flush |
| `ruleInduction.js` | 重写为 `aiRuleParser.js`：prompt/输出只允许 `match` 结构化条件，严格校验禁止裸正则和策略字段 |
| `analysisModelClient.js` | 支持 targetType=model/combo，继续走内部鉴权 chat 接口 |
| `coldStartJob.js` | 改为手动补跑历史日志解析（不再产候选确认）；不自动定时 |
| `ruleCandidateService.js` / 候选审核 API/UI | 废弃并从页面移除（表可保留不写） |
| `ruleDraft.js`、`/rules/test`、`/rules/replay`、`POST /rules` 手写创建 | 移除或仅内部复用；页面不提供手动加规则入口 |
| `settingsRepo.js` | 新设置结构，删除定时分析字段，迁移旧分析模型字段 |
| `OptimizerClient.js` / `RuleEngineClient.js` / `OptimizerLogView.js` | 页面改为“分析匹配规则”只读视图 + AI 解析记录 + 命中冷却 + 日志新前缀/traceId 联动 |

## 13. Phase 开发计划

### Phase 0：文档与数据契约（先做）

| # | 任务 | 验收 |
|---|---|---|
| 0.1 | 更新 schema v7 与迁移 012：解析记录表、未知签名解析状态字段、槽位 ruleKey 语义 | 迁移测试通过，旧库可升级且备份恢复列清单同步 |
| 0.2 | 新设置结构与旧字段迁移（analysisTarget/aiDailyLimit，忽略定时字段） | 设置单测通过，旧配置不崩溃 |
| 0.3 | 定义结构化条件组 `conditions` 与严格校验 schema | 校验单测覆盖拒绝裸正则/策略字段/幻觉关键词 |

### Phase 1：实时 AI 规则解析

| # | 任务 | 验收 |
|---|---|---|
| 1.1 | 重写 AI 解析器：只输出 `{match}`，严格校验；分析目标支持模型或组合 | 单测：含 `bodyRegex`/action 等输出被拒；组合目标走内部 chat |
| 1.2 | 实时解析服务：首次未命中立即异步触发，单飞、缓存、失败退避（3 次）、日配额、并发限制 | 单测：10 并发同签名只调 1 次 AI；超配额不调用；失败按退避 |
| 1.3 | 解析成功即覆盖写入槽位规则并立即刷新运行时快照 | 集成测试：首次错误后下一次请求命中，不阻塞首请求 |
| 1.4 | 日志与持久化：`AI_PARSE_REQUEST/RESULT`、`optimizerAiParseRecords`、`RULE_MISS` 关联 parseId | 日志测试与表查询测试通过 |

### Phase 2：覆盖式规则与退出机制

| # | 任务 | 验收 |
|---|---|---|
| 2.1 | `ruleKey = auto|provider|category` 槽位覆盖 upsert；同签名替换条件组，旧版本归档事件 | 重复解析不新增 active 行；version 递增；旧版本事件可查 |
| 2.2 | 模板命中与规则命中统一按系统固定策略映射执行，移除 exclude/excludeAll/pending_review 自动路径 | 单测：分类→动作表稳定；限流不落持久规则 |
| 2.3 | 生命周期补全：所有规则 TTL/maxTtl、avoid 衰减、归档保留期清理任务（默认 30 天） | 定时任务单测：过期归档、超期清理、active 不删 |
| 2.4 | 旧 v1.2 规则迁移与去重合并 | 迁移测试：重复 active 归档，槽位唯一 |

### Phase 3：请求路径与调度收敛

| # | 任务 | 验收 |
|---|---|---|
| 3.1 | `handleRuleEngineOutcome` 接入实时解析服务；移除未知签名阈值与 5 分钟 AI 轮询 | 请求路径不调 AI 同步阻塞；首次错误即触发解析 |
| 3.2 | `optimizerScheduler` 只保留运行时刷新/衰减/清理/命中 flush；删除定时分析触发 | scheduler 单测不再调用 AI |
| 3.3 | `handleComboChat` 行为回归：命中 cooldown/avoid 回退与跳过同供应商；未知错误不阻塞 | combo 回归测试通过 |

### Phase 4：设置、页面与日志模块

| # | 任务 | 验收 |
|---|---|---|
| 4.1 | 基础设置：删除定时分析 UI/字段；新增分析目标（模型/组合下拉）、超时、每日上限 | 设置页可见项与保存结构符合第 9 节 |
| 4.2 | 优化器主页面改为“分析匹配规则”：规则只读列表、AI 解析记录、命中与冷却、手动补跑历史日志；移除手动加规则/测试器/候选审核入口及旧策略建议 | UI 文案/按钮验收，无人工新增规则入口 |
| 4.3 | 日志查看器新增/更新前缀筛选、traceId 链路、解析结果详情 | 日志页可按前缀/traceId 查看完整链路 |
| 4.4 | i18n 三语言同步新文案 | 词典校验通过 |

### Phase 5：测试与验收

| # | 任务 | 验收 |
|---|---|---|
| 5.1 | 定向单测 + 集成测试（实时解析/覆盖/TTL/清理/设置/日志） | 新增测试全绿，既有 optimizer 基线无新增回归 |
| 5.2 | `check:open-sse`、eslint、白名单检查 | 全部通过 |
| 5.3 | 更新 `docs/验收清单.md` §7 为 v1.3 验收项与实机验证步骤 | 文档与实现一致 |

## 14. 验收标准（可观察行为）

1. 触发一个未匹配任何模板/规则的错误：日志立即出现 `RULE_MISS` 与 `AI_PARSE_REQUEST`，AI 返回后出现 `AI_PARSE_RESULT`；请求本身不被 AI 阻塞；同签名并发只调用一次 AI。
2. AI 返回包含 `bodyRegex`/`action`/`category` 等非法字段，或 `bodyContains` 关键词不在样本中：被拒绝并记录失败，不生成规则。
3. 同一 provider 同类错误再次解析：更新已有槽位规则版本（`overwritten` 事件），数据库 active 规则仍只有 1 条，不是追加。
4. 下一次同签名请求直接 `RULE_HIT` 并按系统映射执行冷却/避让，无需再次调用 AI。
5. 限流错误能解析出 Retry-After/resetAt 并写入 `COOLDOWN_SET`，冷却到期自动恢复；限流不产生持久规则。
6. 所有自动规则最终会过期/衰减/归档；归档超过保留期会被清理任务删除；active 规则不会无限累积。
7. 基础设置中没有定时分析配置；分析目标可选择模型或已有组合。
8. 原“生成策略建议”页面已变为“分析匹配规则”，无手动新增规则、草稿测试器、候选确认/驳回入口。
9. 日志模块能看到错误事件、AI 解析请求/结果、策略命中、冷却写入、规则生命周期，并支持按 traceId 过滤。
