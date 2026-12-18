# OPT-001 智能路由规则化改造方案（v1.3 自动化实时版）

> **2026-12-18 起作废（历史文档）**：本文的 v1.3 口径已被 [requirements-v2.md](./requirements-v2.md) 取代，不再作为开发或验收依据。本文中“定时分析、候选审核、限流不生成持久规则、保留兼容/迁移、旧 v1.2 规则迁移”等结论全部失效，不得据此继续开发；冲突处以 v2 为准。
>
> **2026-12-18 补充（AI 分析模型组合已废弃）**：本文所有“分析目标可选模型或组合”的表述（§1 第 4 条、§9 的 `analysisTarget.type`、§12/§13 的 `targetType=model/combo`、§15 的“下拉选已有组合”）一律废弃。AI 分析模型只允许单个具体模型；组合会带来多模型排队、耗时与 token 不可控、规则无法归因。设计与验收见 [analysis-model-single-select-v1.0.md](./analysis-model-single-select-v1.0.md)。
>
> 2026-12-17。本文件是 v1.3 阶段的计划，取代 [rule-engine-v1.2.md](./rule-engine-v1.2.md)（v1.2 仅作历史记录，不再作为开发依据）。
>
> 核心修正：从“批量日志 + AI 归纳策略 + 候选人工确认”改为“**请求报错实时规则化**：固定解析/模板优先，未识别错误**立即触发 AI 只做结构化规则解析**，系统按固定映射执行策略，规则覆盖更新并带完整退出与清理机制”。

## 1. 用户原始目标（锁定，不再扩展/改写）

1. **完全自动、实时规则化**：每次请求报错都实时识别；已知错误/限流直接解析，未知错误实时触发 AI 解析并生成匹配规则，不依赖定时任务或人工确认。
2. **AI 只做规则解析，不做策略分析**：AI 只输出结构化匹配条件（`status` / `bodyContains` / `bodyNotContains` / `headerContains`）；**禁止生成裸正则、禁止输出 category/action/confidence/reason 等策略字段**。策略由系统固定映射表决定。
3. **省 token**：模板/正则解析优先；相同签名单飞、缓存、失败退避、日配额；只有真正未匹配的错误才调用 AI。
4. **AI 分析目标可选模型或组合**：基础设置中删除定时分析相关配置，仅保留总开关、分析目标（单模型或已有组合）、超时与安全上限。
   > **2026-12-18 废弃**：组合选项作废，分析目标只允许单个具体模型；理由见 [analysis-model-single-select-v1.0.md](./analysis-model-single-select-v1.0.md)。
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
    > **2026-12-18 废弃**：`type: "combo"` 及“可选已有组合”作废；只允许 `type: "model"`，见 [analysis-model-single-select-v1.0.md](./analysis-model-single-select-v1.0.md)。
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
| `analysisModelClient.js` | 支持 targetType=model/combo，继续走内部鉴权 chat 接口（**2026-12-18 废弃组合：只允许具体模型**） |
| `coldStartJob.js` | 改为手动补跑历史日志解析（不再产候选确认）；不自动定时 |
| `ruleCandidateService.js` / 候选审核 API/UI | 废弃并从页面移除（表可保留不写） |
| `ruleDraft.js`、`/rules/test`、`/rules/replay`、`POST /rules` 手写创建 | 移除或仅内部复用；页面不提供手动加规则入口 |
| `settingsRepo.js` | 新设置结构，删除定时分析字段，迁移旧分析模型字段 |
| `OptimizerClient.js` / `RuleEngineClient.js` / `OptimizerLogView.js` | 页面改为“分析匹配规则”只读视图 + AI 解析记录 + 命中冷却 + 日志新前缀/traceId 联动 |

## 13. Phase 开发计划（文件级，每个任务可独立提交）

> 每个 Phase 按顺序执行；Phase 内任务按编号顺序提交，每个 commit 只对应一个任务。
> 白名单：`open-sse/` 可改 11 个文件（已有）；`src/` 全部可改。

### Phase 0：数据契约与迁移（先做，不跑业务逻辑）

#### 0.1 Schema v7：新表 + 字段 + 槽位 ruleKey 语义

**改哪些文件**：
- `src/lib/db/schema.js`：SCHEMA_VERSION=7；新增 `optimizerAiParseRecords` 建表；`optimizerUnknownSignatures` 加 `lastParseAt`/`parseStatus`/`parseError`/`nextRetryAt`/`parseAttempts`；`optimizerActions` 的 `ruleKey` 槽位语义（不再拼接 action）。
- `src/lib/db/migrations/index.js`：注册迁移 `012-optimizer-realtime-rules.js`。
- `src/lib/db/migrations/012-optimizer-realtime-rules.js`（新建）：
  - 建 `optimizerAiParseRecords`：`parseId` TEXT PK、`signature` TEXT NOT NULL、`provider` TEXT、`statusCode` INTEGER、`sampleHash` TEXT、`requestAt` TEXT、`durationMs` INTEGER、`targetType` TEXT、`targetName` TEXT、`resultStatus` TEXT、`matchJson` TEXT、`ruleId` TEXT、`ruleVersion` INTEGER、`overwritten` INTEGER(0/1)、`error` TEXT、`createdAt` TEXT；
  - `ALTER TABLE optimizerUnknownSignatures ADD COLUMN lastParseAt TEXT;` 等 5 列；
  - `UPDATE optimizerActions SET ruleKey = 'auto|' || provider || '|' || category WHERE namespace='auto';`（槽位化）；旧 `user_override` 保持原样不迁移；
  - 历史重复 active 行（同一槽位多条）：保留一条，其余归档并加 `archiveReason='v12_migrate_duplicate'`。
- `src/lib/db/index.js`：备份恢复列清单同步 6 张旧表 + `optimizerAiParseRecords` + 旧签名 5 新列。

**验收**：新建空库按默认 schema 建表正常；从 v6 库升级迁移不报错；备份恢复 round-trip 正常；可查到新表和新列。

#### 0.2 设置结构与旧字段迁移

**改哪些文件**：
- `src/lib/db/repos/settingsRepo.js`：
  - `DEFAULT_AUTO_OPTIMIZER` 改为：`{ enabled: false, analysisTarget: { type: "model", name: "" }, analysisTimeoutMs: 20000, aiDailyLimit: 100, applyToCombos: true, applyToAdapters: true }`；
  - `normalizeAutoOptimizer` 读取时：若存在旧 `analysisScheduleEnabled`/`analysisIntervalMinutes` 等定时字段**忽略**；若存在旧 `routerModel`/`analysisModel.model`，迁移到 `analysisTarget.name`（`type='model'`）；新字段保存后写回；
  - 删除 `analysisScheduleEnabled`/`analysisIntervalMinutes`/`minAnalysisIntervalSeconds`/`logWindowLines` 等定时字段的校验与读写。
- `src/lib/optimizer/analysisModelClient.js`：新增 `resolveAnalysisTarget(target)`：`type='model'` 直接用 `name`；`type='combo'` 查 `comboStrategies[name]` 取第一个成员 model；调用统一走内部 `/api/v1/chat/completions` + `Internal-Auth` 头，请求体加 `x-internal-request: "true"` 跳过规则引擎。

**验收**：旧配置文件升级到新版本不崩溃；定时字段全部被忽略不参与任何调度；`analysisTarget` 单测覆盖 `type='model'`/`type='combo'`/空值回退/旧字段迁移。

#### 0.3 结构化条件组与严格校验 schema

**改哪些文件**：
- `open-sse/services/ruleMatcher.js`：
  - `parseRuleMatch` 支持 `conditions: [match1, match2, ...]`（OR），旧单条格式（AND）兼容；
  - `matchRule` 改为：若有 `conditions` 则逐条 `matchRule` 返回 true 即命中；否则按旧逻辑 AND；
  - 禁止任何 `regex`/`bodyRegex`/`pattern` 字段——遇到即返回 false。
- `src/lib/optimizer/ruleEngineLog.js`：新增前缀常量 `AI_PARSE_REQUEST`/`AI_PARSE_RESULT`/`RULE_MISS`/`ERROR_EVENT`（`RULE_HIT`/`COOLDOWN_SET`/`RULE_LIFECYCLE` 已有）；`formatRuleEngineLine` 扩展新前缀字段序列化。
- `src/lib/optimizer/ruleDraft.js`（重写为**纯校验**，不创建规则）：
  - `validateParseMatch(match, { expectedStatus, sampleTexts })` → `{ ok, errors }`：
    - status 必须数组、包含 expectedStatus、范围 100-599；
    - bodyContains/bodyNotContains/headerContains 必须字符串数组、最多 10 项、单项 1-80 字符；
    - bodyContains 中每个关键词必须在 sampleTexts 中至少一条包含（大小写不敏感，防幻觉）；
    - 至少一个区分条件（status 之外至少 bodyContains/headerContains/bodyNotContains 其一有值）；
    - 任何 regex 字段出现直接 reject。
  - `validateParseOutput(output, context)` → `{ ok, match?, errors }`：
    - 只允许顶层 `match` 键，其他顶层键（action/category/confidence/reason/cooldownMs/ttlMs 等）出现即 reject；
    - `match` 内部同上校验。

**验收**：单测覆盖 reject 正则字段/拒绝策略字段/拒绝幻觉关键词/拒绝无区分条件/拒绝 status 不包含观测值；兼容旧单条 match 格式。

---

### Phase 1：实时 AI 规则解析

#### 1.1 重写 AI 解析器 prompt 与输出约束

**改哪些文件**：
- `src/lib/optimizer/aiRuleParser.js`（重写/新建，替换旧 `ruleInduction.js`）：
  - `buildParsePrompt({ provider, statusCode, signature, samples, retryAfterMs, resetAtMs, accountLockMs })`：
    - System：严格身份（只输出 JSON，禁止解释/策略/动作），输出 schema 只允许 `{ match: { status: [...], bodyContains: [...], bodyNotContains: [...], headerContains: [...] } }`；明确禁止任何正则语法、禁止 action/category/confidence/reason 等策略字段；
    - User：给出 provider/status/签名 + 3 条截断样本 + 确定性参数提示（如 "Retry-After=120s 说明是 short_rate_limit，不要在输出里写 short_rate_limit 这个词"）。
  - `runParse({ input, deps: { callAnalysisModel, validateParseOutput }, nowMs })`：
    - 调模型 → JSON parse → `validateParseOutput` → 返回 `{ ok:true, match, raw, durationMs }` 或 `{ ok:false, error }`；
    - 模型异常/超时 → `{ ok:false, error:"model_error" }`；不重试。
- `src/lib/optimizer/analysisModelClient.js`：（Phase 0 已改）。

**验收**：mock 模型返回含 `bodyRegex` 被拒；含 `action` 被拒；`bodyContains` 含样本不存在关键词被拒；合法输出通过。

#### 1.2 实时解析服务（单飞 + 退避 + 配额 + 缓存）

**改哪些文件**：
- `src/lib/optimizer/realtimeRuleParser.js`（新建，替换旧 `unknownSignatureWorker.js`）：
  - 模块级单飞 Map：`inflight = new Map(signature → Promise)`；缓存 Map：`resolved = new Map(signature → { result, expiresAt })`（成功缓存 5 分钟，失败 10 分钟）；
  - `triggerParse(input)`：
    - 缓存命中 → 直接返回缓存结果（跳过 AI）；
    - 单飞命中 → 返回 inflight Promise（合并并发）；
    - 配额检查（`aiDailyLimit` + 日期 key 计数器）→ 用完返回 `{ skipped: "quota" }`；
    - 构造 inflight Promise → 写 `optimizerUnknownSignatures.parseStatus='parsing', lastParseAt=nowIso`；
    - 调 `runParse` → 成功调 `applyParseSuccess`（Phase 1.3）→ 写 `optimizerAiParseRecords` + `AI_PARSE_REQUEST/AI_PARSE_RESULT` 日志；
    - 失败 → 写 `optimizerAiParseRecords`（resultStatus='failed', error）→ 计算退避下次重试时间（10m/1h/24h，超过后 nextRetryAt 置 null 等待清理）→ `optimizerUnknownSignatures.parseStatus='pending', nextRetryAt, parseAttempts++`；
    - finally → 从 inflight 删除，写 cache（成功 5m，失败按退避）；
  - `retryDueParses()`（供调度调用）：查 `optimizerUnknownSignatures WHERE parseStatus='pending' AND nextRetryAt <= now`，对每条触发 `triggerParse`；
  - `dailyParseCount()`：读/写 `optimizerAiParseRecords` 当日计数；
- `src/lib/db/repos/unknownSignaturesRepo.js`：新增 `markParsing/signParseResult/getPendingParses/getDailyParseCount/updateNextRetry`；
- `src/lib/db/repos/ruleRepository.js`：新增 `insertParseRecord` 写 `optimizerAiParseRecords`。

**验收**：单测 10 并发同签名只调 1 次 AI（spy 模型调用）；超配额后 triggerParse 返回 `{skipped:"quota"}` 且不调模型；失败 3 次后 nextRetryAt 置 null；`retryDueParses` 只调到期项；缓存命中跳过 AI。

#### 1.3 解析成功 → 槽位覆盖 + 立即刷新运行时

**改哪些文件**：
- `src/lib/optimizer/realtimeRuleParser.js` 中的 `applyParseSuccess(parseResult)`：
  - 读取运行时快照中的现有槽位规则（同 provider+category）；
  - 调用 `ruleRepository.upsertSlotRule({ provider, category, matchJson, version, ttlMs, activatedAt, source, signature })` → 返回 `{ rule, overwritten }`；
  - 写 `optimizerRuleEvents`（`eventType='overwritten'` 若 overwritten，`eventType='created'` 若新建）；
  - `refreshOptimizerRuntime({ force: true }).catch(()=>null)`（立即刷新，不等 1 分钟定时）；
  - 写 `AI_PARSE_RESULT ok=true overwritten=true/false version=N ruleId=xxx` 日志 + `RULE_LIFECYCLE eventType=overwritten/created`；
  - 更新 `optimizerUnknownSignatures.parseStatus='resolved', nextRetryAt=null, parseError=null`；
- `src/lib/optimizer/ruleRepository.js`：（Phase 2 改，接口先占位）`upsertSlotRule(input)`、`listSlotRules`、`archiveDuplicateSlots`。

**验收**：集成测试用 mock 规则运行时 + mock AI：第一次错误 → AI 返回 match → 槽位创建 + 运行时刷新 → 第二次同签名请求直接命中（不走 AI）；DB 中 active 规则始终只有 1 条（槽位唯一）。

#### 1.4 日志与持久化（AI_PARSE_REQUEST/RESULT）

**改哪些文件**：
- `src/lib/optimizer/ruleEngineLog.js`：`formatRuleEngineLine` 已在 0.3 扩展；新增 `shouldSampleRuleMiss()`/`shouldSampleErrorEvent()` 保持采样（避免刷屏），但 `AI_PARSE_REQUEST`/`AI_PARSE_RESULT` 不采样（每次都记）。
- `src/lib/optimizer/cooldownPolicy.js`：**不再**重导出 computeCooldownMs/cooldownDefaults；改为只读校准表 + 把确定性限流解析结果（retryAfterMs/resetAtMs）直接写入 `optimizerCooldownConfig`（provider|category 覆盖表）；
- `open-sse/services/errorRouter.js`：CATEGORY_COOLDOWN_DEFAULTS 保留（默认值），`resolveCooldownConfig` 优先读宿主传入的 `runtime.cooldownConfigs`（校准覆盖），没有时用默认值——引擎层完全不碰 DB。

**验收**：日志可 grep 到 `[AI_PARSE_REQUEST]` 和 `[AI_PARSE_RESULT]` 带 traceId；`optimizerAiParseRecords` 可查；限流错误能解析出 Retry-After 并写入 `COOLDOWN_SET`（不调 AI）。

---

### Phase 2：槽位覆盖 + 系统策略映射 + 退出清理

#### 2.1 规则槽位覆盖 upsert（ruleKey 改 auto|provider|category）

**改哪些文件**：
- `src/lib/optimizer/ruleRepository.js`：
  - 新增 `upsertSlotRule({ provider, category, matchJson, version?, ttlMs, activatedAt?, source, signature })`：
    - 计算 `ruleKey = 'auto|${provider}|${category}'`；
    - 查现有 active 行；存在则 version++、替换 matchJson（conditions 合并：同 signature 条件组覆盖，新 signature 追加到 conditions 数组末尾）、刷新 activatedAt=nowIso、ttlMs 默认 24h；不存在则 insert；
    - 写生命周期事件：overwritten/created；
  - 新增 `listSlotRules({ provider?, category?, status?, limit? })`：按 ruleKey 前缀过滤；
  - 新增 `archiveDuplicateSlots()`：查同 ruleKey 多条 active 行，只留 version 最高的，其余归档并记录 archiveReason='duplicate_slot'；
  - `listActiveErrorRules` 增加 `ruleKey LIKE 'auto|%|%'` 过滤（只取自动槽位）。
- `src/lib/optimizer/ruleEngine.js`：`evaluateErrorEvent` 匹配后不再累加 ruleKey 中的 action——直接用槽位 rule 的 action（来自第 2.2 节策略映射）。

**验收**：同一 (provider, category) 连续解析 3 次 → DB active 始终 1 条、version=3、conditions 合并 3 个条件组；`listActiveErrorRules` 返回 1 条。

#### 2.2 系统固定策略映射（分类→动作）

**改哪些文件**：
- `src/lib/optimizer/errorRouter.js`（宿主层，不是 open-sse）：新增 `mapCategoryToAction(category)` → 返回 `{ action, ttlMs, maxTtlMs, decayed?: boolean }`，按第 4 节映射表硬编码（**常量，不做 AI 输出**）；
- `open-sse/services/errorRouter.js`：`evaluateRoutingError` 从 `runtime` 里读取 `strategyMap`（宿主传入），按 category 取 action——引擎层不内嵌映射表（避免重复维护）；没传 strategyMap 则按默认映射兜底（兼容测试）；
- `src/lib/optimizer/ruleTemplates.js`：确认模板命中后生成的槽位规则 action 也是 mapCategoryToAction 的结果（不是模板自己硬编码）；
- 删除路径：所有自动策略生成代码（AI 解析后、模板命中后、未知签名 worker）**不再**写 exclude/excludeAll/pause 等动作；只允许 cooldown/avoid（observe 可选）。

**验收**：单测 cover 所有 category → action 映射表行；AI 解析结果写槽位时 action 由系统映射而非模型输出；限流类模板命中后只写 cooldown 状态 + 校准参数，不生成持久规则。

#### 2.3 TTL + 衰减 + 归档 + 归档清理（生命周期调度）

**改哪些文件**：
- `src/lib/optimizer/ruleRepository.js`：
  - `listExpiringSlotRules(nowMs)`：TTL 到期未归档；
  - `archiveRules(ids, reason, nowIso)`：归档并写生命周期事件；
  - `listDecayableSlotRules(nowMs)`：avoid 类、命中次数 > 0、距上次衰减 ≥ 6h；
  - `applyDecay(ids, nowIso)`：权重 ×0.5、衰减步进 +1、步进达到 3 归档；
  - `listExpiredArchives(retentionDays=30, nowIso)`：归档超保留期；
  - `purgeArchived(ruleIds)`：从 optimizerActions/optimizerRuleEvents/optimizerAiParseRecords 中硬删；
- `src/sse/services/optimizerScheduler.js`：
  - 每 5 分钟（或与现有生命周期调度合并）依次执行：
    1. `retryDueParses()`（实时解析退避重试）；
    2. 衰减 avoid 类；
    3. 归档 TTL 到期；
    4. 归档清理（保留期 30 天）；
    5. `flushHitCounters()`；
  - **删除**：每 5 分钟触发 AI 定时分析轮询（旧 unknownSignatureWorker）。
- `src/lib/optimizer/ruleLifecycle.js`：状态机补全 `decayed` 状态迁移；归档事件加 `reason` 字段。

**验收**：调度器单测：每 5 分钟跑上述 5 步；不会触发 AI 定时分析；avoid 类 3 步 ×0.5 后归档；归档 30 天后 purge；active 规则永远不被 purge；`retryDueParses` 能取到到期重试项。

#### 2.4 v1.2 旧规则迁移与去重

**改哪些文件**：
- `src/lib/db/migrations/012-optimizer-realtime-rules.js`（Phase 0 已做，这里补）：`archiveDuplicateSlots` 函数调用；
- `src/lib/optimizer/ruleRepository.js`：新增 `migrateLegacyAutoRules()`：
  - 查 namespace='auto' 且 ruleKey 包含 action 的旧 active 规则；
  - 按 (provider, category) 分组合并 conditions（保留所有条件组，取最高 version/最新 activatedAt）；
  - 重复槽位归档，只留合并后一条；
  - 标记 `namespace='auto'` 不变、`ruleKey=auto|provider|category`、`source='migrated'`；
- **不再新增**用户手动加规则入口；旧 `user_override` 保留原样不迁移但页面隐藏。

**验收**：从 v6 库升级后 `listActiveErrorRules` 返回数量 = min(旧 active 数量，新槽位唯一数量)；旧 namespace='auto' + 含 action 的 ruleKey 全部被合并或归档。

---

### Phase 3：请求路径收敛 + 调度删定时分析

#### 3.1 handleRuleEngineOutcome → 未命中立即触发实时解析

**改哪些文件**：
- `src/lib/optimizer/ruleEngine.js`：
  - `handleRuleEngineOutcome({ input, result })`：
    - **命中**：写 RULE_HIT/COOLDOWN_SET 日志 + 命中计数 + 错误事件（已有）；
    - **未命中**：写 RULE_MISS/ERROR_EVENT + 错误事件；**立即调** `import("@/lib/optimizer/realtimeRuleParser.js").then(m => m.triggerParse({ ...normalized, traceId: input.traceId, model: input.model })).catch(()=>null)`；
    - **删除**：旧“入队等 5/10/20 次阈值”逻辑；
  - 宿主 `evaluateErrorEvent`：不再等待阈值即触发解析。
- **确认** open-sse `combo.js` 不调 AI（已在 Phase 1.2 保证：ruleEngine 回调只做同步处理，实时解析通过宿主异步触发）。

**验收**：请求路径不同步阻塞（mock runtime.onResult 立即返回）；第一次错误 → RULE_MISS + 立即 triggerParse；同签名第二次请求立即命中（模拟：解析后手动触发运行时刷新）。

#### 3.2 scheduler 只保留刷新/衰减/清理/flush/retryDueParses

**改哪些文件**：
- `src/sse/services/optimizerScheduler.js`：
  - 删除旧定时分析触发：`setInterval` 定时调 unknownSignatureWorker 的代码删掉；
  - 保留：每 1 分钟刷新运行时快照；每 5 分钟跑衰减/归档/清理/retryDueParses/flushHitCounters；
  - 调度器不再依赖定时分析设置字段（那些字段已在 0.2 normalize 时忽略）。

**验收**：scheduler 单测 spy 定时触发：5 分钟周期里没有任何 AI 调用；刷新运行时快照正常；retryDueParses 能取到到期项。

#### 3.3 combo.js 行为回归

**改哪些文件**：
- **不改动 open-sse/combo.js**（请求路径规则阻断语义在 Phase 1.2 就已正确：命中 cooldown/avoid 回退 + 跳过同供应商后续成员；未命中时不阻塞请求）；
- **回归测试**：`tests/unit/combo-rate-limit-cooldown.test.js`、`combo-fusion.test.js`、`optimizer-error-router.test.js` 跑完全绿，且新增 1 条：首次未命中规则 → combo 正常回退下一候选（不因实时解析阻塞）。

**验收**：既有 combo 回归测试全绿；新测试：未命中规则不延迟请求（实时解析异步不阻塞）。

---

### Phase 4：设置 UI + 页面简化 + 日志联动 + i18n

#### 4.1 设置 UI 简化

**改哪些文件**：
- `src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js`（设置卡片）：
  - **删除**：定时分析开关、分析间隔、分析周期、自动分析相关 UI 组件与保存字段；
  - **保留/新增**：
    - 总开关 `enabled`；
    - 分析目标：下拉选模型（`type='model'`）或下拉选已有组合（`type='combo'`）——数据来源分别是当前可用模型列表 + `comboStrategies`；
      > **2026-12-18 废弃**：不允许选组合，只允许具体模型；不得恢复 `type='combo'` 或 `comboStrategies` 下拉。
    - 分析超时（毫秒），范围校验 1000-120000；
    - 每日 AI 调用上限，范围校验 ≥1；
  - 保存时调用 `settingsRepo.update({ autoOptimizer: normalizeAutoOptimizer({ ...old, ...new }) })`（0.2 normalize 已兼容旧字段）；
- i18n 词典：旧定时相关文案标记废弃或删除；新文案：`analysisTarget_label`/`analysisTarget_model`/`analysisTarget_combo`/`analysisTimeoutMs_label`/`aiDailyLimit_label`。

**验收**：设置页打开无定时分析 UI；保存后数据库 settings.autoOptimizer 新结构正确；旧字段不存在或被忽略。

#### 4.2 规则引擎页改为“分析匹配规则”只读

**改哪些文件**：
- `src/app/(dashboard)/dashboard/optimizer/rules/RuleEngineClient.js`（重写/大改）：
  - **删除**：手动新建规则表单、草稿测试器、批量回放、候选确认/驳回队列、旧策略建议 tab；
  - **保留/新增**：
    - 匹配规则 tab（只读）：槽位规则列表（provider/category/action/version/状态/TTL 剩余/命中/误伤/条件组摘要）；展开看结构化 match/conditions 与生命周期事件；仅允许手动归档（POST/PATCH 到 `POST /api/optimizer/rules/[ruleId]` archived 状态）；
    - AI 解析记录 tab：按时间倒序展示 `optimizerAiParseRecords`（签名/provider/status/targetType+Name/durationMs/ok/失败原因/ruleId/version/overwritten）；
    - 命中与冷却 tab：RULE_HIT 统计、当前供应商冷却状态（`inspectModelRateLimits`）、`optimizerCooldownConfig` 校准参数；
    - 手动补跑历史日志按钮（点击触发一次性解析，走旧 `coldStartJob` 的手动模式但产槽位规则不产候选）；
- **废弃但暂不删的后端**：
  - `src/app/api/optimizer/rules/test/route.js`、`src/app/api/optimizer/rules/replay/route.js`、`src/app/api/optimizer/rules/candidates/route.js`、`src/lib/optimizer/ruleDraft.js`、`ruleCandidateService.js`、旧 `POST /api/optimizer/rules`（手动创建）——这些代码**保留但不在页面/设置里暴露**，等 v1.3 全部跑通后在后续 commit 里统一清理。

**验收**：页面无“手动新建规则”按钮、无候选队列、无批量回放、无草稿测试器；归档按钮正常；手动补跑按钮存在且能触发解析。

#### 4.3 日志查看器新前缀 + traceId 链路

**改哪些文件**：
- `src/app/(dashboard)/dashboard/optimizer/OptimizerLogView.js`：
  - 规则引擎视图前缀筛选标签更新为：`ERROR_EVENT` / `RULE_HIT` / `RULE_MISS` / `COOLDOWN_SET` / `AI_PARSE_REQUEST` / `AI_PARSE_RESULT` / `RULE_LIFECYCLE`（兼容展示旧 `ANALYZE_*` 前缀）；
  - 每个规则引擎行加 traceId 列；点击 traceId 可跳转/展开筛选（当前日志中该 traceId 的所有行）；
  - AI_PARSE_RESULT 行可展开看 match 摘要 + ruleId/version/overwritten；
- `src/lib/optimizer/ruleEngineLog.js`：采样逻辑：RULE_HIT/COOLDOWN_SET/RULE_MISS/ERROR_EVENT 采样避免刷屏；AI_PARSE_REQUEST/AI_PARSE_RESULT 不采样（每次都写）。

**验收**：日志查看器可切换到规则引擎视图并按新前缀筛选；traceId 点击能看到完整链路（ERROR_EVENT → RULE_MISS → AI_PARSE_REQUEST → AI_PARSE_RESULT → RULE_LIFECYCLE → 下次 RULE_HIT）。

#### 4.4 i18n 三语言同步

**改哪些文件**：
- `src/lib/i18n/locales/zh-CN.js`、`zh-TW.js`、`ja.js`：
  - 删除旧定时分析相关 key（`analysisScheduleEnabled_label`/`analysisIntervalMinutes_label` 等）；
  - 新增 v1.3 设置页、规则引擎页、日志查看器的所有新文案 key；
- `tests/unit/optimizer-i18n-literals.test.js`：同步更新 expected keys。

**验收**：三语言词典 JSON 解析正常；i18n literals 测试 expected keys 与新文案一致；浏览器切语言能看到正确翻译。

---

### Phase 5：测试 + 验收

#### 5.1 定向单测 + 集成测试

**改哪些文件（新建/更新）**：
- `tests/unit/optimizer-realtime-parser.test.js`：单飞/缓存/退避/配额/并发 10 次只调 1 次；
- `tests/unit/optimizer-slot-rules.test.js`：槽位覆盖/条件组合并/version 递增/去重；
- `tests/unit/optimizer-ttl-cleanup.test.js`：TTL 到期归档/30 天清理/avoid 衰减 3 步归档；
- `tests/unit/optimizer-rule-lifecycle.test.js`：状态机迁移/overwritten 事件；
- `tests/unit/optimizer-settings.test.js`：新字段 normalize + 旧字段迁移 + 忽略定时字段；
- `tests/unit/optimizer-error-router.test.js`：open-sse evaluateRoutingError 接受宿主 strategyMap；
- `tests/unit/combo-rate-limit-cooldown.test.js`、`combo-fusion.test.js`：回归 + 新增“未命中规则不阻塞请求”。

**验收**：所有新增测试全绿；既有 optimizer 测试基线无新增失败（既有红 baseline 保持不变）。

#### 5.2 提交前门禁

**命令**：
```bash
npm run check:open-sse   # 白名单检查
npx eslint .             # 全量 lint
cd tests && npx vitest run unit/optimizer-*.test.js unit/combo-*.test.js
```

**验收**：全部通过。

#### 5.3 docs/验收清单.md 同步 v1.3 验收项

**改哪些文件**：
- `docs/验收清单.md`：§7 重写为 v1.3 验收项（OPT-RE01~RE09，对应第 14 节验收标准）；
- `docs/plans/OPT-001-auto-optimizer/rule-engine-v1.3.md`：§14 验收标准保持与清单对应。

**验收**：清单里的每项验收都能在实机操作中观测到结果。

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
