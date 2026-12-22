# 智能路由（自动优化器）健康度评估

> **⚠️ 历史评估快照（基于分支 `trae/optimizer-remediation` HEAD `7a1cc02`）**：文中引用的 `optimizer-routing-review.md`、`api/optimizer/issues/route.js`、`optimizerScheduler.js` 定时分析 / `OptimizerClient.js` 4240 行等均为当时状态，其中 `api/optimizer/issues`、`docs/zh-CN/optimizer-routing-review.md` 已移除，`OptimizerClient.js` 已精简。现行架构与模块清单以 `docs/zh-CN/smart-routing-and-model-tools-technical-review.md` 与 `docs/zh-CN/ARCHITECTURE.md` 为准。
>
> 评估对象：分支 `trae/optimizer-remediation`（HEAD `7a1cc02`，含优化器工作区与上一轮修复方案/边界闸门）。
> 对比基线：`origin/v1.8.7` = `5234bd23`。
> 数据来源：`git diff 5234bd23 HEAD`（浅仓库，两棵树直接比较，不用三点）、逐行读码、定向 grep。
> 关联文档：`docs/zh-CN/optimizer-routing-remediation.md`（修复方案）、`docs/zh-CN/optimizer-routing-review.md`（19 条评审）。

---

## 1. 结论先行

| 维度 | 结论 | 一句话依据 |
| --- | --- | --- |
| **功能可用性** | **带病可用** | 默认 `DEFAULT_AUTO_OPTIMIZER.enabled = false`（`src/lib/db/repos/settingsRepo.js:9`），总开关关闭时冷却只记录、不过滤（`src/sse/services/optimizerRuntime.js:94-106` 的 `filter = enabled && moduleEnabled && authorized`），路由行为与 v1.8.7 一致；一旦打开总开关，R-01 会把"单个账号 429"放大成"整个供应商最长 24h 不参与组合"，且 R-02 让三条冷却保护同时失效。 |
| **是否达到预期** | **6 项目标：3 项达成、3 项部分达成、0 项未达成** | 达成：评估任务化、供应商三态全选、前置过滤日志（日志内）。部分达成：供应商维度限流"降权"（实为硬剔除）、不反复打限流供应商（全冷却兜底恒开）、模块改名（i18n 只覆盖 3/34 语言）。详见 §2、§3。 |
| **侵入性** | **高**（引擎层中、宿主层高、UI 高） | open-sse 13 个代码文件 +1731/−71（其中优化器 5 个 +1221/−11）；`src` 62 个文件 +12978/−53；`OptimizerClient.js` 单文件 4240 行；`DEFAULT_AUTO_OPTIMIZER` 35 个配置键。详见 §4。 |

**核心判断**：功能链路是**通的**（不是空壳、不是半成品），问题集中在"策略参数与默认值"和"激活时的放大效应"，而不是"没实现"。最危险的不是 bug 数量，而是 **总开关一旦打开，保护与风险同时反向**。

---

## 2. 功能面逐链路状态

约定：**达成** = 行为符合用户目标；**部分达成** = 主链路可用但有明确缺口；**未达成** = 目标不成立。

| 链路 | 现状 | 证据（文件:行） | 是否达预期 | 受哪条影响 |
| --- | --- | --- | --- | --- |
| **候选前置过滤** | `optimizeCandidates()` 在 chat 的三个入口（组合 / 能力适配器 / 递归组合）各调一次，产出 `models`（完整顺序）、`primary`（router 候选）、`excluded`（后置/排除）；媒体类端点不经过它 | `src/sse/handlers/chat.js:162-169`、`:286-291`、`:353-360`；`src/sse/services/optimizerRuntime.js:226-288` | 达成（但仅 chat 端点） | R-02（快速失败分支不可达）、R-04（`excluded` 的 paused 信息传不到 router 卡） |
| **供应商冷却记录** | 三层写入：账号层每次失败都写（`recordProviderCooldown`）、组合层 429 再写一次（`dedupeMs=5000` 去重）、fusion 面板事后补记；成功才清零 `consecutive` | `src/sse/services/auth.js:949`、`:1027-1055`；`open-sse/services/combo.js:646-659`、`:961-965`；清零 `combo.js:552`、`:963-964` | 部分达成 | **R-01**（账号级→供应商级、时长可达 24h）、R-08（409/502 并发信号组合层不记） |
| **冷却跳过** | 循环前按供应商整组剔除（`coolingProviders` 过滤 primary + `models: effectiveModels`）；循环内每成员再复查一次（并发 429）；fusion 完全不跳过，只记录 | `optimizerRuntime.js:135-198`；`combo.js:515-523`；fusion 无 `inspectModelRateLimits` 调用（`combo.js:914-998`） | 部分达成 | **R-02**（`fallbackAllowed` 恒真 → 循环内复查永不触发）、**R-05**（剔除同时剪掉 fallback）、R-14（每成员重算一次） |
| **router 决策** | `comboStrategy === "router"` 且 `candidates.length > 0` 时走决策模型；8s 预算、越界答案降级、失败静默回落；UI 可按组合选 routerModel | `src/sse/handlers/chat.js:219-257`；`src/sse/handlers/comboRouter.js:80-96`、`:127-167`；`open-sse/services/combo/router.js:77-147`；UI `combos/page.js:394`、`:631` | 部分达成（能跑，但成本账不准、风险信号丢失） | **R-03**（超时不取消、失败不记账）、**R-04**（`optimizerRisks` 是死参数） |
| **combo fallback** | 逐成员尝试、429/409/502 冷却、transient 502/503/504 短等、空响应重试（有预算）、transport 断路器"后置不删除" | `open-sse/services/combo.js:455-749`、`:480-497`、`:587-612` | 达成 | R-05（冷却路径与 transport 路径语义不一致） |
| **fusion** | 面板并行 + 判官合成；面板强制非流式、剥工具；冷却仅在事后记录，**不参与筛选**；trace 不闭合 | `combo.js:914-998`、`:947-979`；`chat.js:185-204`、`:368-386` | 部分达成（功能在，治理不在） | **R-07**（trace 悬挂）、R-15（冷却响应恒 429） |
| **prefilter trace** | 单行中文摘要（候选数→可用数、冷却名单与恢复时刻、首选/备选、跳过、尝试、结果）；`finishTrace` 7 个出口；但无 HTTP 读取入口，`getRecentTraces` 只被测试调用，环形缓冲 50 条 | `open-sse/services/prefilterTrace.js:45-117`、`:191-219`、`:234-243`（`:4` 自述无对外路由） | 部分达成（日志内可读 ✔，面板不可见 ✘） | R-07、R-18（并发下正在跑的 trace 可能被挤掉） |
| **评估任务化** | 评估是后台任务：有 run 记录、取消/恢复/撤销接口、进程重启后 `reconcileInterruptedEvaluationRuns` 收尾 | `src/lib/optimizer/evaluationTasks.js`（338 行）；`src/app/api/optimizer/runs/*`（cancel/resume/undo）；`src/app/api/optimizer/route.js:17` | **达成** | 无 |

补充两条容易误读的事实：

1. **默认不参与路由**：`enabled:false` 时 `filter=false`（`optimizerRuntime.js:106`），但账号层**仍在记账**（`auth.js:1038` 只看 `rateLimitCooldownEnabled`，默认 `true`）。所以"打开总开关"不是从零开始，而是**把此前积累的 429 记录一次性激活**——最长 24h 的记录会把供应商当场剔出候选。
2. **"降权"名不副实**：`optimizerPolicy.js` 里确实有 `pausePenalty +10000`、`ruleAdjustment`、`capabilityPenalty` 等打分降权（`optimizerPolicy.js:221-243`），但**限流冷却走的是剔除**（`optimizerRuntime.js:143-145`、`:190`），不是降权。用户目标写的是"限流降权"，实现给的是"限流剔除"。

---

## 3. 未闭合问题对"能不能正常跑"的实际影响

区分两类，因为它们的严重性完全不同：

### 3.1 会出错（改变请求去向或成本）

| 排序 | 条目 | 实际后果 | 触发条件 | 证据 |
| --- | --- | --- | --- | --- |
| 1 | **R-01** 账号级 429 升级为供应商级硬剔除 | 一个账号被限流 → 该供应商**所有模型**在组合里消失，最长 24h；期间无 2xx → `consecutive` 永不清零 → 只能等窗口自然到期 | 打开智能路由总开关 + 任一供应商任一账号 429（quota 场景时长可达小时级） | `auth.js:949`、`:1039-1052`；`modelRateLimitCooldown.js:226`；`optimizerRuntime.js:143-145`、`:190` |
| 2 | **R-05** 冷却剔除把 fallback 一起剪掉 | 组合 A/B/C，A 冷却、B/C 失败 → 直接 503，而不是最后一搏 A（A 可能早已恢复）。与 #176"deferred, never dropped"语义相反 | 任一成员处于冷却 + 其余成员失败 | `optimizerRuntime.js:148-157`、`:190`；`modelRateLimitCooldown.js:336`；对照 `combo.js:480-497` |
| 3 | **R-06** probe 预算超时记为 transport 故障 | 慢但活着成员被 `recordTransportFailure` 判"transport-dead"，后置并冷却；日志会给出误导性结论 | 成员 prefill 时间 > 12s 预算（含 100ms/KB 的正文补贴） | `base.js:187-190`、`:216-234`；`chatCore.js:490-497`；`combo.js:538-547` |
| 4 | **R-03** router 超时不取消、失败不记账 | 8s 后组合已降级，但决策请求仍在上游跑并占用账号并发；迟到结果被丢弃、token 白花，账本不记 | router 决策慢于 8s 或失败 | `comboRouter.js:85-96`、`:137-160` |

### 3.2 只是不生效（不改变去向，但承诺没兑现）

| 排序 | 条目 | 实际后果 | 证据 |
| --- | --- | --- | --- |
| 1 | **R-02** 快速失败 + 并发复查不可达 | 文档/注释宣称的"全冷却直接 429、零上游请求"和"循环内并发复查"永远不会执行；`chat.js` 三处 `rateLimitAllCooling` 分支是死代码 | `settingsRepo.js:34` vs `modelRateLimitCooldown.js:20`；`optimizerRuntime.js:196`；`combo.js:515-523` |
| 2 | **R-04** `optimizerRisks` 死参数 | 每个组合请求白造一个 Map；更关键的是"已被暂停/排除"的成员在 router 决策卡上**没有标记**，决策模型可能挑中它，随后 `chat.js:233` 又把它提到首位 | `chat.js:175`、`:225`；`comboRouter.js:98`、`:118`；`router.js:77`（三参签名） |
| 3 | R-07 fusion 不闭合 trace | 面板请求在 `getRecentTraces` 里永远是"未完成（请求未经过组合循环）"，10 分钟后被 TTL 清掉 | `chat.js:185-204`；`prefilterTrace.js:12-13` |
| 4 | R-08 / R-16 等 P2 | 409/502 并发信号组合层不累加；保存组合不清供应商冷却（改配置不生效） | `combo.js:643-646`；`combos/[id]/route.js:49-53` |

**排序结论**：真正会"跑坏"的是 **R-01**（唯一能把单个账号故障放大成整供应商缺席的问题），其次是 **R-05**（可用性）与 **R-06**（误判）。**R-02/R-04 不是故障，是"写了但没接上"**，它们的危害是让评审、面板、日志都在描述一套不存在的保护。

---

## 4. 侵入性量化

### 4.1 引擎层 `open-sse/`：13 个代码文件，+1731 / −71

| 分组 | 文件 | 增/删 | 归属 |
| --- | --- | --- | --- |
| 优化器（5） | `services/combo.js` | +110 / −11（15 个 hunk） | 本模块 |
| | `services/modelRateLimitCooldown.js` | +405 / 0（新文件） | 本模块 |
| | `services/optimizerPolicy.js` | +406 / 0（新文件） | 本模块 |
| | `services/optimizerProviderAliases.js` | +50 / 0（新文件） | 本模块 |
| | `services/prefilterTrace.js` | +250 / 0（新文件） | 本模块 |
| 主线（8） | `executors/trae.js`、`traeQuery.js`（新）、`traeToolProtocol.js`、`config/traeConfig.js`、`handlers/fetch/index.js`、`providers/capabilities.js`、`registry/apinex.js`、`registry/firecrawl.js` | +510 / −60 | 非本模块（#212/#213/#214 等主线）；其中 **3 个 Trae 文件**（`trae.js`/`traeToolProtocol.js`/`traeQuery.js`）是既有修复被一起带入 |

另有 `open-sse/AGENTS.md` +43（上一轮新增的边界约束文档，不计入代码文件）。

**评级：中**。理由：4 个新文件是"宿主策略"（模型评分、供应商别名、进程内日志摘要、冷却表）放进引擎层，引擎本身并不知道 UI/数据库；`combo.js` 只改了热路径的 15 个 hunk，没有重写既有尝试/降级逻辑。**13 里有 8 个不是本模块的**，评审/统计时最容易误算成"优化器改了 13 个引擎文件"。

### 4.2 宿主层 `src/`：62 个文件，+12978 / −53

| 子域 | 文件数 | 说明 |
| --- | --- | --- |
| `src/lib/optimizer/` | 20（全部新增） | 分析器、探针、组合生成、日志解析、脱敏、评估任务… |
| `src/app/api/optimizer/` | 15 | actions / analyze / assessments / evaluate / generate / history / issues / logs/import / rate-limits / runs(+cancel,resume,undo,id) / route |
| `src/sse/` | 6 | `handlers/chat.js` +106/−27、`handlers/comboRouter.js`、`services/auth.js` +55、`optimizerRuntime.js` +302、`optimizerInternal.js` +141、`optimizerScheduler.js` +113 |
| `src/lib/db/` | 8 | `repos/optimizerRepo.js` +498、`settingsRepo.js` +328/−1、`schema.js` +70、`migrations/010-optimizer.js` +63、`index.js` +82、`combosRepo.js` +26/−3 |
| `src/app/(dashboard)` | 3 | `optimizer/OptimizerClient.js` +4240、`optimizer/page.js`、`console-log/ConsoleLogClient.js`（主线，不属本模块） |
| 其它 | 10 | 预算/事件/用量等胶水 |

**评级：高**。62 个文件对一个"路由策略"模块是偏重的，且其中 `chat.js`、`auth.js` 是全站最热的两个文件（+106/−27 与 +55）。

### 4.3 UI 单文件：`OptimizerClient.js` = 4240 行

**评级：高**。一个文件承载设置、供应商矩阵、三态全选、评估、组合生成、历史、策略、日志、限流状态等全部面板；`ProviderGroupHeader` 的三态全选逻辑也在里面（`OptimizerClient.js:885-925`、`:969`）。

### 4.4 配置键：`DEFAULT_AUTO_OPTIMIZER` = 35 个

`src/lib/db/repos/settingsRepo.js:8-53`，涵盖开关、分析排程、暂停参数、冷却参数、探针参数、组合生成上限、评分等。**评级：中高**——35 个键共享一个对象、一次 PATCH 全量写回；其中 3 个冷却键（`rateLimitCooldownEnabled` / `rateLimitRespectRetryAfter` / `rateLimitAllowAllCoolingFallback`）**没有任何 UI**（全仓只有 `src/app/api/optimizer/issues/route.js:79` 读了 `rateLimitBaseSeconds`）。

### 4.5 测试：52 个相关文件（33 个为本次新增/变更）

`tests/unit` 下命中 `optimizer|combo|cooldown` 的 52 个文件；相对 v1.8.7 新增/变更 33 个。**评级：低（正向）**——这是本模块最健康的一项，也是后续重构（拆 UI、迁策略文件）敢于动的唯一依据。

### 4.6 i18n：34 个 locale 文件，但只有 3 个是完整的

`public/i18n/optimizer/*.json`：`zh-CN`/`ja`/`zh-TW` 各 661 键，其余 31 个约 456–457 键；`zh-CN` 比 `de` 多 204 键，其中 **27 键在 `src/` 已无任何引用**（旧文案残留），177 键仍在使用但其它语言没有 → 32 个语言回落到英文 key。**评级：中**（不影响运行，影响体验与维护）。

### 4.7 最该收窄的 3 处

| 顺位 | 对象 | 现状 | 收窄方向 | 工作量 | 风险 |
| --- | --- | --- | --- | --- | --- |
| 1 | `OptimizerClient.js` 4240 行 | 单文件承载全部面板 | 按卡片拆 8–10 个子组件（设置 / 供应商矩阵 / 评估 / 组合生成 / 历史 / 策略 / 日志 / 限流状态 / 共用 hooks），主文件只留装配 | 2–3 天 | 中（纯 UI，`optimizer-panel` 等测试可护航） |
| 2 | `combo.js` 热路径（+110，15 hunk） | 冷却记录、循环内跳过、trace 收尾散在 `handleComboChat` 主循环里 | 抽 `cooldownGate(modelStr, policy)` 与 `finishAttemptTrace()` 两个局部函数，主循环只留一行调用 | 0.5–1 天 | 中（回归面 26 个 combo 测试文件） |
| 3 | `open-sse` 的 3 个纯策略/纯状态文件 | `optimizerPolicy.js`（406 行纯函数）、`optimizerProviderAliases.js`（50 行纯映射）、`prefilterTrace.js`（250 行进程内环形缓冲）都在引擎层，但**零引擎依赖** | 迁到 `src/lib/optimizer/`，`open-sse/` 白名单可从 5 收缩到 2（`combo.js` + `modelRateLimitCooldown.js`），最终目标 0 | 1–2 天 | 低–中（纯搬迁 + 改 import；测试里 `open-sse/services/*` 引用需同步） |

补充（不进前三，但值得排期）：i18n 27 个孤儿键直接删；`smart-routing` 词条补到剩余 31 个语言，或明确"仅 3 语言本地化"并在文档写清。

---

## 5. 建议：稳定达到预期的最小动作

### 5.1 按优先级的最小清单

| 阶段 | 动作 | 做完后哪条目标从"部分达成"变"达成" |
| --- | --- | --- |
| **P0** | **R-01**：供应商级记录加准入（单账号 / 窗口内多账号同信号），账号锁时长不得充当供应商冷却时长，过滤前查 sibling | "供应商维度限流"不再误伤整供应商 |
| **P1-a** | **R-02**：统一 `allowAllCoolingFallback` 默认值（建议 `true` 并改注释），把"是否跳过成员"与"是否兜底"解耦，补 3 个冷却键的 UI | "全冷却快速失败/并发复查"从死代码变可选能力 |
| **P1-b** | **R-03**：把记账搬进 `decisionOnce()`，失败/超时都写账并告警 | router 成本可见、超时不再静默 |
| **P1-c** | **R-05**：`rateLimit.coolingModels` 显式返回 + `rateLimitKeepFallback`（默认 false，行为不变） | fallback 不再被隐式剪掉（可开关） |
| **P1-d** | **R-06**：`budgetTimeout` 标记，`transport:false` | 慢成员不再被误判"死亡" |
| **P1-e** | **R-04**：删除 `optimizerRisks`（方案 B） | 无行为变化，消除误导 |
| **P2** | **R-08**（409/502 进冷却）+ **R-16**（保存组合清冷却） | 并发场景不再反复撞限流；改配置立即生效 |

### 5.2 落地顺序与依赖

1. **R-01 单独一个发布窗口**，因为它改变"谁会被跳过"，需要观察面板限流记录与 503 率。
2. **R-02 与 UI 同批**，避免"默认值改了但用户看不见开关"的中间态；同时把 R-14（每成员重算）顺带做掉。
3. **R-03 → R-05 → R-06** 可并行，互不触碰同一段代码（`comboRouter.js` / `optimizerRuntime.js` / `base.js`+`chatCore.js`）。
4. **降侵入性（§4.7）放在 R-01/R-02 之后**，先让行为正确，再搬家；否则搬迁会和修复混在一个 diff 里，回归时无法归因。

### 5.3 降低侵入性的顺序建议

- 先拆 **UI 单文件**（风险最低、收益最直观：4240 → 主文件 ~600 行）。
- 再抽 **combo.js 热路径**（此时 R-05/R-08 已改完，热路径边界清楚）。
- 最后迁 **open-sse 三个纯策略文件**（需要同步改测试 import，放在白名单收紧的同一批提交流程里，正好用 `npm run check:open-sse` 验收）。

---

## 6. 一句话判断

**现在能上，但只能以"默认关闭 / 只记录观测"的形态上；要真正打开智能路由，必须先修 R-01 与 R-02——否则它会在最需要保护的时候（供应商限流）以最坏的方式工作：把单账号故障放大成整供应商缺席，同时让三条冷却保护全部失效。**
