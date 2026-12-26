# OPT-001 实时规则化 v1.5 实施计划：删除定时分析 / 规则即时生效 / 降权 TTL 恢复 / 旧版清退

> 2026-12-18。**需求与验收口径以 [requirements-v2.md](./requirements-v2.md) 为唯一权威**；
> 本文件只负责把 v2 的四条硬要求拆成可执行阶段、文件改动、表结构/接口变更与测试节奏。
> 验收编号沿用 `docs/验收清单.md` §8 的 **OPT-RE10～RE14**，不新增、不改写编号。
>
> 本文件取代 [realtime-pipeline-v1.4.md](./realtime-pipeline-v1.4.md) 的执行口径：v1.4 中
> “保留定时分析、暂不删除旧 UI/候选”的范围约定作废；`rule-engine-v1.3.md` 中与 v2 冲突的条目同样作废。

## 1. 用户本轮决定（锁定，不再兼容旧版）

1. **旧定时日志分析彻底删除**：调度器定时分析、设置项、页面入口、默认值全部移除，不是“保留但不参与”。
   历史日志分析只保留用户手动触发的一条路。
2. **所有规则动态更新、即时生效**：限流这类错误经规则解析后写入规则/冷却，写入成功立即刷新运行时，
   不等下一次调度 tick（当前最长 60s）。
3. **降权必须有定时退出**：`avoid` / 降权规则必须有 TTL 上限；到期自动恢复到原权重和原状态，
   不允许“规则失效但权重/冷却还挂着”。
4. **旧版全部放弃**：旧版兼容代码、`unknownSignatureWorker` 这类死代码、候选确认链路、旧 UI 入口一并清掉。
   用户确认旧版尚未投产，没有历史包袱。

## 2. 现状与差距

| 决定 | 现状（本次核实） | 差距 |
|---|---|---|
| 1 删除定时分析 | `optimizerScheduler.tick` 按 `analysisScheduleEnabled` / `analysisIntervalMinutes`（默认 360）调用 `executeOptimizerAnalysis`；`settingsRepo.DEFAULT_AUTO_OPTIMIZER` 保留这两项；`OptimizerClient` 保留间隔输入、开关和“下次分析”卡片 | 调度器、默认值、归一化、页面入口都还在 |
| 2 规则即时生效 | `persistAutoRule` 写入后已 `refreshOptimizerRuntime({ force:true })`；但 `realtimeRuleParser` 对限流类别直接返回 `skipped_rate_limit`，不写规则、不刷新；`upsertRule` 更新分支不重置 `activatedAt` | 限流解析没有落成任何运行时状态；调度刷新窗口仍可能让规则晚生效 |
| 3 降权 TTL 恢复 | `autoRuleWriter` 给 `avoid` 配衰减但 TTL 随类别（部分为 0）；`archiveExpiredErrorRules` 归档后不刷新运行时；没有“恢复原权重”的记录 | 到期后最多 60s 才从运行时移除；无恢复事件/恢复值 |
| 4 旧版清退 | `unknownSignatureWorker` 仍存在且无人调用；候选确认链路（`ruleCandidateService`、`/api/optimizer/rules/candidates`、候选页签、`optimizerRuleCandidates` 表）仍在；旧分析 pipeline（`analysisRunner`/`analysisService`/`historyAdvisor`/`actionsService`、`analyze`/`history`/`issues`/`runs` 入口）仍在 | 需要一次性删除，不留半套 |

## 3. 阶段划分与验收点

### P0 计划留档（本次先做）

- 新增本文件；`plan.md` 增加 v1.5 实施计划指向。需求与验收条目已由 v2 文档固定在
  [requirements-v2.md](./requirements-v2.md) 与 `docs/验收清单.md` §8（OPT-RE10～RE14），本文件不重复定义。
- 只提交文档，不写代码。

### P1 删除定时分析

**行为**

1. `optimizerScheduler.tick` 只做：读取设置 → 总开关判断 → 到期恢复/归档 → 分段衰减 → 命中计数刷盘 → 强制刷新运行时。
   删除 `executeOptimizerAnalysis` / `isOptimizerAnalysisRunning` 依赖、`lastAnalysisAt`、`nextRunAt` 和 due 判断。
2. 调度状态只返回 `started` / `lastTick` / `running` / `lastError`，不再返回下次分析时间。
3. `DEFAULT_AUTO_OPTIMIZER` 删除 `analysisIntervalMinutes`、`analysisScheduleEnabled`；归一化只保留仍生效的字段，
   旧 JSON 中的这两个键在保存时被丢弃（不报错、不回填）。
4. `OptimizerClient` 删除“分析间隔”“后台定时分析”开关、“下次定时分析/上次调度检查”卡片；AI 区域只说明
   总开关、分析模型、自动动作和“历史分析需手动触发”。
5. 删除 `POST /api/optimizer/analyze` 及 `analysisRunner.js`；`/api/optimizer` 状态响应不再返回 `analysisRunning`。
6. 旧分析 pipeline 的入口（`history` / `issues` / `runs` / `actions`）与页面（Run Logs 页签、“Analyze now”、
   “生成策略”弹窗）在 P4 一并删除；P1 先把“由定时器触发”这条链断干净。

**验收（OPT-RE11 + OPT-RE10）**

- `grep -rn "analysisIntervalMinutes\|analysisScheduleEnabled\|executeOptimizerAnalysis\|nextRunAt" src` 为空。
- 启动调度器后只发生到期/衰减/刷盘/刷新，不产生任何分析 job。
- 设置接口保存后返回的 `autoOptimizer` 不含上述两个键。
- 页面基础设置中不存在定时分析控件。

### P2 限流类错误解析即生效

**行为**

1. 规则类别 `short_rate_limit` / `queue` / `quota_exhausted` 解析后**写 cooldown 规则**（不再 `skipped_rate_limit` 直接结束）：
   - `action = "cooldown"`，`ttlMs` 优先取上游 Retry-After / resetAt（受类别封顶），否则取类别默认；
   - `short_rate_limit` 上限 15 分钟，`queue` 上限 10 分钟，`quota_exhausted` 上限 24 小时；
   - 规则来源 `template` / `auto`，`namespace = "auto"`，同 `ruleKey` 覆盖。
2. `upsertRule` 更新分支允许重置 `activatedAt`（默认写当前时间），保证每次新信号重新起算 TTL。
3. `persistAutoRule` 写入成功后立即 `refreshOptimizerRuntime({ force:true })`；限流规则同样走这条路径。
4. 历史手动流水线对限流签名也落 cooldown 规则（保留慢性校准），不再只写 `cooldownPolicy` 覆盖。
5. 请求路径已由 `modelRateLimitCooldown` 记录的 429 冷却保持不变，不重复放大。

**验收（OPT-RE12 + OPT-RE13）**

- 首次 429 未命中 → 解析后 `optimizerActions` 出现 1 条 `action=cooldown` 的 active 规则，`activatedAt` 为新信号时间。
- 写入完成后运行时快照立即包含该规则（无需等待 60s tick）。
- 第二次同供应商请求被冷却过滤；TTL 到期后规则归档、候选恢复。
- 限流解析不产生持久 `avoid` 规则。

### P3 降权 TTL 与自动恢复

**行为**

1. 所有自动 `avoid` / 降权规则必须有 TTL：
   - `autoRuleWriter` 为 `avoid` 设默认 `ttlMs = 24h`、`maxTtlMs = 7d`；类别 TTL 为 0 时也回退这两个值；
   - `upsertRule` 对自动命名空间做夹取：`ttlMs ∈ [60s, 7d]`，`maxTtlMs ∈ [ttlMs, 7d]`，禁止 0/无限。
2. 新增恢复语义：`archiveRule` 在归档时记录 `restoredAt`、`restoredWeight`（原权重/基线），
   写 `restored` 生命周期事件；`evidenceJson` 保留 `restoredFrom` 便于审计。
3. `archiveExpiredErrorRules` / `decayErrorRules` 归档后立即 `refreshOptimizerRuntime({ force:true })`，
   到期即从运行时移除，不等下一次 tick。
4. `optimizerActions` 增加列：`restoredAt TEXT`、`restoredWeight REAL`（迁移 013，additive）。
5. 手动归档（用户点击）同样走恢复路径，避免“界面归档了但权重还挂着”。

**验收（OPT-RE14）**

- 构造 `avoid` 规则并把时间推进到 TTL 之后：规则 `status=archived`，`restoredAt` 非空，
  `optimizerRuleEvents` 出现 `restored`，运行时快照不再包含该规则。
- `ttlMs=0` 的自动 `avoid` 写入时被补成 24h；超过 7d 被夹到 7d。
- 衰减到权重 <1 的规则同样落 `restored` 事件并立即刷新。
- 归档后同 `ruleKey` 7 天冷却期仍生效（防止抖动重生）。

### P4 旧版清退

**行为**

1. 删除 `unknownSignatureWorker.js` 与 `tests/unit/optimizer-unknown-worker.test.js`；
   `unknownSignaturesRepo` 只保留审计所需的 upsert/get/list，删除出队阈值相关函数与常量。
2. 删除候选确认链路：`ruleCandidateService.js`、`analysisJobRepository` 的候选函数、
   `POST/GET /api/optimizer/rules/candidates`、`RuleEngineClient` 的“Cold-start Candidates”页签与勾选/确认/驳回状态。
   迁移 013 `DROP TABLE IF EXISTS optimizerRuleCandidates`，并移除 schema/备份/还原中的引用。
3. 删除旧分析 pipeline 与入口：
   - 模块：`analysisRunner.js`、`analysisService.js`、`analyzer.js`、`historyAdvisor.js`（保留 `stampLiveLogLines`，
     迁到 `logSnapshot.js` 或直接内联到 `coldStartJob`）、`actionsService.js`；
   - API：`/api/optimizer/analyze`、`/history`、`/issues`、`/runs/**`、`/actions/**`；
   - UI：`OptimizerClient` 的 Run Logs 页签、“Analyze now”、“生成策略”弹窗、运行记录/撤销入口；
   - 测试：对应单测一并删除，`optimizer-scheduler-timer` / `optimizer-api-contract` 改为新契约。
4. 删除旧的手动规则编辑入口：`RuleEngineClient` 的“New Rule / Tester / 批量回放”，
   以及 `/api/optimizer/rules/test`、`/rules/replay`；规则页只保留列表/详情/归档/审计/trace/分析记录。
5. 删除兼容 shim `expiryService.js`，调用方直接使用 `lifecycleScheduler.expireRules`。
6. `settings.rules` 的历史手工规则数据保留只读展示，不再提供新建/编辑入口；运行时继续按原语义应用。

**验收（OPT-RE10）**

- `grep -rn "unknownSignatureWorker\|ruleCandidateService\|saveRuleCandidate\|listRuleCandidates\|optimizerRuleCandidates\|analysisRunner\|analysisService\|historyAdvisor\|actionsService" src` 为空。
- 规则页无候选/新建/测试器/回放入口；基础设置无定时分析；历史分析只有“手动分析”一个按钮。
- 迁移 013 在旧库上可重复执行，候选表被删除，其余表数据不受影响。
- 手动历史分析仍可从 `POST /api/optimizer/rules/jobs` 触发，并写分析记录。

## 4. 接口与表结构变更

### 4.1 删除的接口

| 接口 | 原因 |
|---|---|
| `POST /api/optimizer/analyze` | 定时/立即日志分析入口，属旧版 |
| `POST /api/optimizer/history`、`POST /api/optimizer/issues` | 旧版“生成策略建议”扫描 |
| `GET/DELETE /api/optimizer/runs/**`、`PATCH /api/optimizer/actions/**` | 旧版运行记录/临时动作 |
| `GET/POST /api/optimizer/rules/candidates` | 候选确认链路 |
| `POST /api/optimizer/rules/test`、`POST /api/optimizer/rules/replay` | 手动测试器/回放 |

保留：`GET/PATCH /api/optimizer`（设置/状态）、`GET /api/optimizer/rules`、`/rules/[ruleId]`、`/rules/audit`、
`/rules/trace`、`POST /api/optimizer/rules/jobs`（唯一历史分析入口）、`GET /api/optimizer/analysis-records`、
`/api/optimizer/evaluate` 与 `/generate`（模型工具，与旧日志分析无关）。

### 4.2 表结构

| 表 | 变更 |
|---|---|
| `optimizerActions` | 新增 `restoredAt TEXT`、`restoredWeight REAL`；`activatedAt` 允许在 upsert 更新时重置 |
| `optimizerRuleCandidates` | **删除**（迁移 013） |
| `optimizerAnalysisRecords` | 不变（v1.4 已建，schema v7 / 迁移 012） |
| `optimizerAnalysisJobs` | 保留（手动历史分析任务防重入与统计） |

迁移 013（additive + drop）：`ALTER TABLE optimizerActions ADD COLUMN restoredAt TEXT`、
`ADD COLUMN restoredWeight REAL`、`DROP TABLE IF EXISTS optimizerRuleCandidates`；
`SCHEMA_VERSION` 升到 8，`db/index.js` 的备份/还原表清单同步移除候选表。

### 4.3 分析记录（不变，继续作为验收依据）

`optimizerAnalysisRecords` 继续记录实时/历史每条日志的 `stage`、`result`、`reason`、`ruleId`、`aiModel`、
token 用量与 `entryFingerprint`；查询 API `GET /api/optimizer/analysis-records` 支持
`source` / `jobId` / `traceId` / `signature` / `result` / `limit` / `offset`。

## 5. 实时链路 token 控制（沿用并收紧）

1. **模板优先**：限流/配额/授权/网络/5xx 走 `ruleTemplates`，不调 AI；本版把限流从“跳过”改为“写 cooldown 规则”，仍然 0 token。
2. **同签名单飞 + 缓存**：并发同签名只发 1 次 AI；成功缓存 5 分钟，失败缓存 10 分钟。
3. **每日配额**：默认 100 次/天（`aiInductionQuota`）；超限只记 `skipped_quota`。
4. **输入裁剪**：只带归一化签名、供应商、状态码、最多 5 条截断样本；输出上限不变。
5. **历史手动分析**：先筛错误 → 按签名去重 → 查已有规则 → 模板 → 剩余才 AI；
   `enableAi` 默认关闭，用户显式开启才消耗 token。
6. **无定时调用**：P1 后不存在任何后台定时 AI 分析，token 只由真实错误和历史手动任务产生。

## 6. 与 v1.3 / v1.4 的关系

| 条目 | 来源 | 本版处理 |
|---|---|---|
| 错误签名归一化、结构化匹配、请求路径同步决策 | v1.3 已有（open-sse 白名单） | 保留 |
| 未命中立即异步解析、模板优先、单飞/缓存/配额 | v1.3 设计、v1.4 落地 | 保留 |
| 历史四段流水线（筛错→去重→查规则→分析） | v1.4 新增 | 保留，限流分支改为写 cooldown 规则 |
| 逐条日志分析记录 + 查询 API/页签 | v1.4 新增 | 保留，作为验收依据 |
| 定时聚合分析、`analysisIntervalMinutes` / `analysisScheduleEnabled` | v1.2 遗留，v1.4 明确“暂不删除” | **本版删除**（v1.4 该条作废） |
| 候选确认、手动新建规则/测试器/回放、旧 Run Logs/生成策略入口 | v1.2 遗留，v1.4 明确“暂不删除” | **本版删除**（v1.4 该条作废） |
| “限流不生成持久规则” | v1.3 / v1.4 红线 | **本版修正**：限流生成带 TTL 的 cooldown 规则，仍禁止固化为 avoid |
| 规则 TTL/衰减/归档 | v1.3 已有设计，v1.4 沿用 | 本版补“到期恢复权重 + 立即刷新 + restored 事件” |

## 7. 风险与回滚

| 风险 | 处理 |
|---|---|
| 删除旧入口导致页面引用不存在 API | 同阶段删除 UI 与 API；提交前 `npx eslint` + 面板单测 |
| 限流规则写库过频 | 同 `ruleKey` 覆盖；写入受单飞/缓存约束；TTL 短（15 分钟级） |
| 冷却规则与实时 `modelRateLimitCooldown` 叠加导致过长 | TTL 取两者较小值，上限按类别封顶；单测覆盖 |
| 迁移 013 删表不可逆 | 旧版未投产；迁移前记录版本；`DROP TABLE IF EXISTS` 可重复执行 |
| 到期恢复后规则抖动重生 | 保留 7 天归档冷却期 |
| open-sse 越界 | 本版不改 `open-sse/`；提交前 `npm run check:open-sse` |

## 8. 提交节奏

1. P0：本文档 + `plan.md` + v1.3/v1.4 标注 + 验收清单重写 → 提交推送留档。
2. P1～P4：每阶段代码 + 定向测试，对照本文件验收点后提交推送；不 force。
3. 每阶段提交前：`npm run check:open-sse`、`npx eslint <改动文件>`、`cd tests && npx vitest run unit/optimizer-*.test.js`。
