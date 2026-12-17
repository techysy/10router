# OPT-001 智能路由规则化改造方案（v1.2 落地版）

> **已废弃（2026-12-17）**：本文件仅作为历史记录，不再作为开发依据。用户确认原始需求为“完全自动、报错实时规则化、AI 只做结构化规则解析、规则覆盖更新、无手动加规则入口、所有策略有退出与清理机制”；以 [rule-engine-v1.3.md](./rule-engine-v1.3.md) 为唯一权威计划。

> 2026-12-17。把 Optimizer 从“AI 批量出策略建议”改为“实时规则匹配 + 后台 AI 归纳规则 + 规则全生命周期管理 + 规则可视化”。
>
> 实施口径以本文件为准（已吸收 7 点 schema/兼容修正与“冷启动改为用户手动 job”决策）；原 v1.2 评审稿见会话附件，不再单独维护。

## 1. 设计红线

1. 请求路径上绝不调 AI；AI 只在后台归纳，并经回放验证才上线。
2. 限流类信号（`short_rate_limit` / `quota_exhausted`）只驱动 cooldown，不生成持久规则；慢性限流升级是唯一例外且带 TTL。
3. 所有自动规则必须有退出机制：TTL / 分段衰减 / 归档 / 退出后 7 天冷却期。
4. AI 输出结构化规则描述（`status`/`bodyContains`/`headerContains`），不直接写裸正则；`bodyRegex` Phase 0-2 驳回。
5. 自动规则不覆盖用户规则：`namespace` + `ruleKey` 隔离 + 冲突优先级矩阵。
6. 退出不硬删，只归档（`status='archived'` + `archiveReason` + `archivedAt`）。
7. 规则用 `ruleKey` 幂等 upsert，不 append。
8. 分析任务自身错误标记 internal，不触发规则归纳（防递归）。
9. 失败 fail-open：匹配、入队、AI 归纳出错不阻塞主路由。

## 2. 与现有代码的落地修正（已确认）

| # | 决策 |
|---|---|
| 1 | **保留表名 `optimizerActions`，不 rename**；新增列与 6 张新表全部 camelCase，声明在 `src/lib/db/schema.js`，由 `migrate.js` 自动 `ALTER TABLE ADD COLUMN`；不手写 ALTER 迁移 SQL |
| 2 | 被引用缺列补齐：`ruleKey`、`provider`、`category`、`action`、`weight`、`ttlMs`、`maxTtlMs`、`activatedAt`、`currentStep`、`lastDecayAt`、`evidenceJson` 等 |
| 3 | 旧状态映射：`active→active`、`expired/released/undone→archived(+archiveReason/archivedAt)`、`override→active + namespace='user'`；`idempotencyKey` 保留，新规则由 `ruleKey` 派生 |
| 4 | `ruleKey` 隔离：旧行 `ruleKey='migrated|'||idempotencyKey`，新错误规则 `ruleKey='${namespace}|${provider}|${category}|${action}'`，两者格式不撞 |
| 5 | 同步改既有文件：`optimizerRepo.js`（`matchType` 过滤 / status 查询 / 归档）、`actionsService.js`、`runtimeActions.js`、`db/index.js`（备份恢复列清单 + 6 张新表） |
| 6 | `lifecycleScheduler.js` 吸收 `expiryService.processExpiredOptimizerActions`，不并存两套调度 |
| 7 | 文档/UI 路径统一为 `src/app/(dashboard)/dashboard/optimizer/...` |
| 8 | **冷启动改为用户手动 job**：复用现有“生成策略建议”页，用户选时间范围/供应商/模式，产出候选规则列表，确认后才入库；限流类只校准 cooldown 参数 |

## 3. 数据模型（已落地部分）

- `optimizerActions` 扩展为规则表：
  - `matchType`: `candidate`（旧动作语义）/ `error_signature`（错误规则语义），两条链路互不干扰
  - `ruleKey` partial unique index（active/decaying/pending_review）
  - `provider` / `category` / `action` / `weight` / `signature` / `matchJson` / `compiledJson` / `extractJson` / `decayJson` / `evidenceJson`
  - 生命周期字段：`ttlMs` / `maxTtlMs` / `activatedAt` / `hitCount` / `lastHitAt` / `falsePositiveCount` / `source` / `namespace` / `confidence` / `archivedAt` / `archiveReason` / `cooldownUntil` / `version` / `currentStep` / `lastDecayAt`
- 新表（均 camelCase）：
  - `optimizerCooldownConfig`：`(provider, category)` 级 cooldown 参数覆盖
  - `optimizerUnknownSignatures`：未知签名队列（去重计数、样本、窗口计数、出队状态）
  - `optimizerErrorEvents`：错误归一化 + 匹配 + 决策事件
  - `optimizerRuleEvents`：规则生命周期事件
  - `optimizerAnalysisJobs`：手动冷启动/分析 job
  - `optimizerRuleCandidates`：job 产出的候选规则（pending/approved/rejected）

## 4. 规则匹配与生命周期

### 4.1 Signature 归一化

```text
signature = `${canonicalProvider}|${status}|${normalizedText}`
```
- normalizedText：优先 body 错误字段 → 小写 → 剥离 UUID/时间戳/URL/req_id/epoch/时长/数字 → 压缩空白 → 截断 200
- 参数提取不进入签名：`retryAfterMs`（header → body.retry_after → reset_at → 文案）、`resetAtMs`、`accountLockMs`
- 中文「服务繁忙」与英文 `service busy` 不跨语言归一（不同签名，靠模板/AI 归纳）

### 4.2 简单匹配器（Phase 0 不上正则）

匹配条件只支持：`status: number[]`、`bodyContains: string[]`、`bodyNotContains: string[]`、`headerContains: string[]`。

### 4.3 冲突优先级矩阵

1. `namespace='user'`（用户手动创建）
2. `source='template'`
3. `source='cold_start' | 'auto'`
4. 同来源：`confidence` 高 > `hitCount` 高 > `createdAt` 早

多规则聚合取最强不叠加，其余记录到 `trace.conflicts`。

### 4.4 未知签名出队（3 条 OR 路径）

- 路径 1：10min 窗口内 ≥5 次
- 路径 2：累计 ≥10 次
- 路径 3：慢性兜底——跨度 >24h 且累计 ≥20 次

### 4.5 生命周期

- TTL 到期 / `maxTtlMs` 到期 → 归档
- `avoid`/`prefer` 分段衰减：每 6h ×0.5，3 次归零归档；再命中重置步进但不重置 `maxTtlMs`（7 天）
- 归档后 7 天冷却期：同 `ruleKey` 不重新生成（partial unique index + 归档查询）
- 命中统计：进程内计数 + 30s 批量 flush，不在请求路径写 DB

### 4.6 限流 cooldown

- `CATEGORY_CAPS` 分封顶：`short_rate_limit` 900s（base 30s）、`quota_exhausted` 86400s（不被 900s 截断）、`transport` 300s、`auth_or_forbidden` 3600s、`server_error` 600s
- provider+category 级覆盖表 `optimizerCooldownConfig`，无配置回退默认
- 慢性限流升级：同一 provider 连续 ≥3 天、每天 ≥20 次 → 24h TTL avoid 规则（走回放 + 衰减）

### 4.7 AI 归纳（Phase 2）

- 触发：未知签名出队 ∧ 模板未命中 ∧ `aiAttemptCount<3` ∧ 距上次 AI 尝试 >1h ∧ 日配额未耗尽（100/天）
- 输出严格 JSON：`category/action(cooldown|avoid|observe)/match/extract/confidence/reason`
- 校验：枚举、confidence≥0.6、`bodyContains` 必须出现在样本中（防幻觉）、AI 不得产出 `exclude/excludeAll`
- 分析模型配置：单模型 或 fallback 组合（`callAnalysisModel`，不复用 SSE 聊天链）
- 回放验证：采样 5% / 最多 10000 行，命中<20 再全量；跳过生成样本；`hit>=3` 且 `fpRate<=0.05`
- 分级启用：`observe/cooldown/rateLimit` 直接 active；`avoid` active + 24h TTL + 衰减；`exclude/excludeAll` → `pending_review`

### 4.8 冷启动手动 job

- 复用现有“生成策略建议”页：范围可选（hours/days、供应商、模型）、模式可选（模板优先/AI 归纳/回放验证）
- 单 job 防重入、可取消、失败不自动重试
- 限流类只写 `optimizerCooldownConfig`，不产 avoid 规则
- 结果进候选列表，用户确认才 `upsertRule`；`exclude/excludeAll` 强制人工审核

### 4.9 日志前缀

`[ERROR_EVENT]`、`[RULE_HIT]`、`[RULE_MISS]`、`[COOLDOWN_SET]`、`[ANALYZE_JOB]`、`[ANALYZE_CANDIDATE]`、`[RULE_LIFECYCLE]`；写现有 `app-YYYY-MM-DD.log`，`[RULE_HIT]` 日志按规则每分钟 ≤1 条采样（DB 全量）。

## 5. 引擎/宿主边界

- 引擎层（open-sse）：`errorSignature.js`、`ruleMatcher.js`、`errorRouter.js` 已获用户授权并加入白名单（共 11 个文件），三文件不依赖 `src/`。
- 宿主层 `src/lib/optimizer/errorSignature.js` / `ruleMatcher.js` 统一 re-export 引擎实现，`cooldownPolicy.js` 的冷却计算同样 re-export `errorRouter.js`，避免双份漂移。
- 宿主层：规则仓储/未知队列/模板/AI 归纳/回放/生命周期/调度/job/API/UI；请求路径规则运行时（规则快照/冷却覆盖/结果回调）由 `optimizeCandidates` 注入 `handleComboChat`。

## 6. Phase 任务拆解

### Phase 0 前置：signature 样本验证

| # | 任务 | 状态 |
|---|---|---|
| 0.0a | 导出 50-100 条真实错误样本 | ✅ 2026-12-17：扫描 `%APPDATA%/10router/logs/app-2026-12-16.log`，9218 行 / 2839 事件 / 355 个签名，抽检 top25 签名组 |
| 0.0b | 跑归一化规则检查撞签名，整理确认表 | ✅ 发现两处：① 日志里 `reset after 2m 47s` 与 `44s` 因时长正则缺 `m` 与复合时长导致签名分裂；② 旧控制台日志同一失败有 combo/auth/chat/error 多层重复行（签名仅供结构化 `errorEvent` 使用，不从控制台行取事件） |
| 0.0c | 调整归一化规则形成测试基线 | ✅ 修复复合时长合并（`2m 47s`、`1h 5m` → `<dur>`）与 `reset after Nm Ns` 重试时间提取；新增 2 项回归测试 |

### Phase 0：基础设施

| # | 任务 | 状态 |
|---|---|---|
| 0.1 | schema v6：`optimizerActions` 补列 + 索引 + 6 张新表 | ✅ 2026-12-17（commit f754c804） |
| 0.2 | 迁移 011：旧状态映射 + `ruleKey`/`namespace` 隔离 | ✅ 2026-12-17 |
| 0.3 | `normalizeErrorSignature` 纯函数 + 参数提取 | ✅ 2026-12-17（`src/lib/optimizer/errorSignature.js`） |
| 0.4 | 简单匹配器 + 冲突优先级矩阵 + 性能基准 | ✅ 2026-12-17（`src/lib/optimizer/ruleMatcher.js`，P95 < 1ms 测试通过） |
| 0.5 | 未知签名队列仓储（入队/去重/3 路径出队查询） | ✅ 2026-12-17（`src/lib/db/repos/unknownSignaturesRepo.js`） |
| 0.6 | 7 类日志前缀与 `logParser` 扩展 | ✅ 2026-12-17（`src/lib/optimizer/ruleEngineLog.js`；`logParser` 跳过新前缀行防重复计数） |
| 0.7 | `[ERROR_EVENT]`/`[RULE_MISS]` 写入 | ✅ 2026-12-17（请求路径结果回调 `handleRuleEngineOutcome` 已按采样写入 `ERROR_EVENT`/`RULE_MISS`，同时持久化 `optimizerErrorEvents`） |

### Phase 1：实时匹配 + 生命周期

| # | 任务 | 状态 |
|---|---|---|
| 1.1 | 匹配快照 + 30s 刷新 | ✅ 2026-12-17（`ruleEngine.getRuleSnapshot`：30s 快照缓存，刷新失败保留旧快照） |
| 1.2 | `routeError` 接入 `combo.js` | ✅ 2026-12-17（用户授权新增 `errorSignature.js`/`ruleMatcher.js`/`errorRouter.js`；`combo.js` 失败分支与 fusion 面板同步评估错误规则，命中 cooldown/avoid/exclude/pause 写供应商级冷却并跳过同供应商后续候选；宿主通过 `optimizeCandidates` 注入 `ruleEngine` 运行时与异步结果回调） |
| 1.3 | cooldown category 分封顶 | ✅ 2026-12-17（`cooldownPolicy.computeCooldownMs`；quota 86400s 不被 900s 截断；账号锁优先） |
| 1.4 | 限流不写规则表 | ✅ 设计与实现边界（限流只产生 cooldown 决策，不调用 `upsertRule`） |
| 1.5 | `optimizerCooldownConfig` 读取/覆盖 | ✅ 2026-12-17（`getCooldownConfig` / `setCooldownConfig`，缺省回退类别默认值） |
| 1.6 | TTL/衰减/归档调度器 | ✅ 2026-12-17（`lifecycleScheduler.expireRules/decayRules/flushRuleHitCounters`，已接入 `optimizerScheduler.tick`） |
| 1.7 | 退出冷却期 + `canGenerateRule` | ✅ 2026-12-17（`isRuleInArchiveCooldown`；归档 7 天内同 ruleKey upsert 返回 `archive_cooldown`） |
| 1.8 | `upsertRule`（乐观锁） | ✅ 2026-12-17（`ruleRepository.upsertRule`：ruleKey 幂等、版本乐观锁、用户规则保护、exclude 默认 pending_review） |
| 1.9 | 命中统计内存计数 + 30s flush | ✅ 2026-12-17（内存 Map 累计 + `flushHitCounters` 批量写回，调度器每分钟触发） |
| 1.10 | 生命周期日志行 | ✅ 2026-12-17（created/updated/archived/decayed + RULE_HIT/MISS/ERROR_EVENT + COOLDOWN_SET 写入点已接入请求路径；`optimizerErrorEvents` 持久化供 traceId 时间线查询） |
| 1.11 | 日志查看器结构化过滤 | ✅ 2026-12-17（日志查看器支持“路由决策/规则引擎/全部日志”视图切换 + 7 类前缀筛选与差异化着色） |

### Phase 2：AI 归纳 + 回放 + 分析模型配置

| # | 任务 | 状态 |
|---|---|---|
| 2.1 | 出队条件 + 滑动窗口 | ✅ 2026-12-17（3 路径出队查询 + `unknownSignatureWorker` 定时轮询：模板匹配/AI 归纳生成待确认候选、限流类跳过、AI 尝试次数与 1h 退避门控；已挂入 `optimizerScheduler` 每 5 分钟轮询） |
| 2.2 | 模板库 10-15 个 | ✅ 2026-12-17（`ruleTemplates.js` 9 个通用模板：限流/排队/配额/授权/传输/服务端/上下文/内容安全/模型不存在） |
| 2.3 | AI 归纳 + JSON schema 校验 | ✅ 2026-12-17（`ruleInduction.js` 提示词/解析/校验 + `analysisModelClient.js` 实际模型调用已接） |
| 2.4 | Prompt + 枚举约束 | ✅ 2026-12-17 |
| 2.5 | 回放验证器 | ✅ 2026-12-17（`replayVerifier.js`：确定性采样 5%/max 10000、命中<20 回退全量、排除生成签名、误伤率≤5%、命中≥3） |
| 2.6 | 分级启用 + 审核队列 | ✅ 2026-12-17（`gradeRuleActivation`：exclude/excludeAll→pending_review、avoid→active+24h TTL、其余 active；审核队列 API/UI 已落地：`approvePendingRule` + `/api/optimizer/rules/audit` + 审计与审核页签） |
| 2.7 | AI 配额与防抖 | ✅ 2026-12-17（`aiInductionQuota.js`：每日 100 次上限 + 单签名最多 3 次 + 1h 退避） |
| 2.8 | `analysisModelClient` 单模型 | ✅ 2026-12-17（`analysisModelClient.js`：走本机 `/api/v1/chat/completions` 内部鉴权，非流式，解析 content/usage） |
| 2.9 | fallback 组合 | ✅ 2026-12-17（`fallbackOrder` 顺序降级，记录每次尝试；兼容旧 `routerModel`） |
| 2.10 | internal 防递归 | ✅ 复用 `OPTIMIZER_INTERNAL_HEADER` 内部标记与 `isVerifiedOptimizerRequest` 防递归 |
| 2.11 | 分析模型配置 UI | ✅ 2026-12-17（`DEFAULT_AUTO_OPTIMIZER.analysisModel` + `normalizeAutoOptimizer` 校验主模型/fallback 去重最多 5 个/超时 0 或 1s-120s；优化器通用设置页新增“分析降级模型 / 分析请求超时”字段，主模型写入 `analysisModel.model`，旧 `routerModel` 兼容回退） |

### Phase 3：冷启动手动 Job

| # | 任务 | 状态 |
|---|---|---|
| 3.1 | 历史日志批量签名聚合 | ✅ 2026-12-17（`coldStartJob.js`：`collectColdStartEvents` + `aggregateColdStartSignatures`，支持 hours/days/供应商/模型范围） |
| 3.2 | 模板优先 + AI 归纳 | ✅ 2026-12-17（模板未命中且开启 `enableAi` 才调用 `analysisModelClient`，受每日配额约束） |
| 3.3 | 回放验证 + 分级启用 | ✅ 2026-12-17（`verifyRuleReplay` 排除样本事件实例而非整类签名；候选落库 `pending/rejected/cooldown_only`） |
| 3.4 | 限流类只写 cooldown 配置 | ✅ 2026-12-17（限流类不产规则候选；连续 ≥3 天每天 ≥20 次才写 `optimizerCooldownConfig`） |
| 3.5 | job/候选 API 与确认流程服务 | ✅ 2026-12-17（仓储/服务 + HTTP 路由：`/api/optimizer/rules/jobs` 后台执行/轮询、`/api/optimizer/rules/candidates` 批量确认/驳回、`/api/optimizer/rules` 列表/用户创建、`/api/optimizer/rules/[ruleId]` 详情/归档） |
| 3.6 | 生成规则页改造（范围选择 + 候选列表 + 批量启用） | ✅ 2026-12-17（新增 `/dashboard/optimizer/rules` 页面：日志范围/供应商/AI 开关、后台 job 轮询、候选勾选批量确认/驳回、未知签名与冷却校准提示；优化器首页生成策略卡片加入口；规则列表/详情/事件/归档 UI 同步落地） |
| 3.7 | 范围外未处理签名提示 | ✅ 2026-12-17（job stats 输出 `unknownSignatures` + 冷启动候选页展示模板/AI 未覆盖未知签名列表） |
| 3.8 | `[ANALYZE_JOB]`/`[ANALYZE_CANDIDATE]` 日志 | ✅ 2026-12-17 |
| 3.9 | 日志查看器分析记录/策略命中 Tab | ✅ 2026-12-17（规则引擎日志视图按 `ERROR_EVENT/RULE_HIT/RULE_MISS/ANALYZE_JOB/ANALYZE_CANDIDATE/RULE_LIFECYCLE/COOLDOWN_SET` 前缀筛选） |

### Phase 4：可视化

- 4a 只读（Phase 1 后）：规则列表 ✅（API + `/dashboard/optimizer/rules` 页面：展示、详情、生命周期事件、归档）；日志联动 ✅（日志查看器规则引擎前缀筛选）；生命周期状态机只读视图 ✅（`ruleLifecycle.js` + 规则详情内状态流/到达时间/允许迁移展示）；traceId 时间线 ✅（`GET /api/optimizer/rules/trace` + 规则引擎页“traceId 时间线”页签，聚合错误事件表与相关日志行）
- 4b 编辑/测试器（Phase 2 后）：结构化表单 ✅（`POST /api/optimizer/rules` + 规则引擎页“新建规则/测试器”面板，高风险 exclude 需显式确认）；单行测试器 ✅（`POST /api/optimizer/rules/test` + UI 测试事件与结果 JSON）；批量回放 ✅（`POST /api/optimizer/rules/replay` 基于最近日志回放并给出 verdict/matched/误伤率 + UI 展示）；命中统计与误伤审计 ✅（`GET /api/optimizer/rules/audit` 汇总规则命中/误伤率/总误伤率/高命中规则/未知签名队列 + 规则引擎页“审计与审核”页签）；审核队列 ✅（`PATCH /api/optimizer/rules/[ruleId]` 支持 `status=active` 审核通过 `pending_review` 规则并记录生命周期事件；审计页签展示待审队列并支持通过/驳回）；日志联动 ✅（日志查看器支持“路由决策/规则引擎/全部日志”视图切换与 7 类前缀筛选，规则引擎行差异化着色）

## 7. 验收标准（对应 `docs/验收清单.md` §7）

- 请求路径无 AI 调用；200 条规则匹配 P95 < 1ms
- 冲突优先级 4 级单测通过，多规则取最强不叠加
- 限流 quota 不被 900s 截断；限流不生成规则表持久规则
- 未知签名 3 种出队路径均触发
- AI 不产出 `bodyRegex` 与 `exclude/excludeAll`；回放采样与跳过生成样本生效
- 归档后 7 天同 `ruleKey` 不重新生成
- 冷启动手动 job：单 job 防重入、可取消、范围可选、候选确认后才入库
- 7 类日志前缀可过滤，同一 traceId 可串联 PREFILTER→ERROR_EVENT→RULE_HIT→COOLDOWN_SET

## 8. 进度记录

| 日期 | 内容 | 提交 |
|---|---|---|
| 2026-12-17 | 7 点决策落地 + commit 0：schema v6、迁移 011、repo/actions/db 备份/调度器收敛，定向测试 22 项通过 | `f754c804` |
| 2026-12-17 | Phase 0.3/0.4/0.5：`errorSignature` 归一化+参数提取、`ruleMatcher` 简单匹配器+冲突矩阵+性能基准、未知签名队列仓储+3 路径出队；新增 2 个单测文件 13 项通过 | `33a7bfe7` |
| 2026-12-17 | Phase 0.6：`ruleEngineLog` 7 类前缀格式化/解析 + `[RULE_HIT]` 每规则每分钟采样 + `logParser` 隔离新前缀行；单测补齐 3 项通过 | `c7768ccb` |
| 2026-12-17 | Phase 0.0 真实日志样本验证 + 复合时长归一化修复 | `24fd60a0` |
| 2026-12-17 | Phase 1 宿主层：`cooldownPolicy`、`ruleRepository`（upsert/归档/冷却期/衰减/TTL/命中计数）、`ruleEngine`（快照+evaluateErrorEvent）、调度器接入衰减与刷盘；新增 8 项单测通过 | `c3b40baf` |
| 2026-12-17 | Phase 2 宿主纯逻辑：`ruleTemplates` 模板库、`ruleInduction` 提示词/校验、`replayVerifier` 回放与分级启用；新增 6 项单测通过 | `19b76548` |
| 2026-12-17 | Phase 2.7-2.10：`analysisModelClient` 单模型/fallback + `aiInductionQuota` 配额防抖；新增 4 项单测通过 | 见提交 |
| 2026-12-17 | Phase 3 宿主层：`analysisJobRepository`、`coldStartJob`（聚合/模板/AI/回放/慢性限流校准）、`ruleCandidateService` 确认入规则表；新增 7 项单测通过 | `f4a2b3d9` |
| 2026-12-17 | Phase 3.5/4a API：`/api/optimizer/rules` 列表+用户创建、`/api/optimizer/rules/[ruleId]` 详情+事件+归档、`/api/optimizer/rules/jobs` 后台执行+轮询、`/api/optimizer/rules/candidates` 批量确认/驳回；冷启动 job 支持 `background=true` | `dfd2395a` |
| 2026-12-17 | Phase 3.6/4a UI：`/dashboard/optimizer/rules` 规则引擎页（规则列表/详情/归档 + 冷启动范围/供应商/AI 开关、后台轮询、候选批量确认/驳回、未知签名与冷却校准提示）；优化器首页生成策略卡片加入口；zh-CN/zh-TW/ja 词典同步 | `ce2eb9a4` |
| 2026-12-17 | Phase 4b 测试/回放：`ruleDraft.js` 草稿校验、`POST /api/optimizer/rules/test` 单行测试器、`POST /api/optimizer/rules/replay` 日志批量回放；规则引擎页新增新建/测试/回放面板与回放结果展示（6 项单测通过） | `f5a0f3c3` |
| 2026-12-17 | Phase 2.11 分析模型配置 UI：settingsRepo 增加 `analysisModel` 默认与规范化（fallback 去重最多 5、timeout 0/1s-120s）；设置页通用 tab 增加分析降级模型与超时字段并复用 `resolveAnalysisModelConfig` | `a7246166` |
| 2026-12-17 | Phase 4b 审计/审核：`approvePendingRule` + PATCH `status=active` 审核通过；`GET /api/optimizer/rules/audit` 命中/误伤汇总、待审队列、高命中规则、未知签名队列；规则引擎页新增“审计与审核”页签（待审规则通过/驳回） | `26251d5d` |
| 2026-12-17 | Phase 4b 日志联动：`filterRuleEngineLogs` 纯函数；日志查看器支持路由/规则引擎/全部日志视图切换与 7 类前缀筛选，规则引擎前缀行着色展示 | `31cef8e8` |
| 2026-12-17 | Phase 2.1 未知签名定时轮询：`unknownSignatureWorker`（出队→模板/AI→pending 候选，限流类跳过，AI 尝试/退避/配额门控）；`unknownSignaturesRepo.recordUnknownSignatureAttempt`；`optimizerScheduler` 每 5 分钟轮询；新增 3 项单测通过 | `a56a62d2` |
| 2026-12-17 | Phase 4a 状态机/traceId 时间线：`ruleLifecycle.js` 只读状态机视图（详情内展示状态流/到达时间/允许迁移）；`listErrorEventsByTraceId` + `GET /api/optimizer/rules/trace` + 规则引擎页“traceId 时间线”页签；新增 5 项单测通过 | `0ea69966` |
| 2026-12-17 | Phase 1.2/1.10 请求路径接线：新增 open-sse `errorSignature.js`/`ruleMatcher.js`/`errorRouter.js`（白名单扩至 11 文件）；`combo.js` 失败分支/fusion 面板接入规则评估；`recordRuleCooldown` 写供应商冷却；宿主 `handleRuleEngineOutcome` 写日志/命中/未知签名/错误事件；`optimizeCandidates` 注入 `ruleEngine` 运行时；新增 6 项单测通过 | 见提交 |
