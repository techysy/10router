# OPT-001 自动优化模块开发计划

> 优先级：P1（能显著减少限流等待和无效重试；自动写操作仅限优化审计/策略表，组合配置只能由用户在快速/高级工作台显式保存）
>
> **2026-12-13 架构修订**：用户明确要求 AI 生成后可配置、可手动调整，且自动优化不得改写组合。原“自动停用/排序并快照恢复组合”的方案由请求前运行时策略取代；本计划保留历史风险记录，但实施以 `.trae/specs/auto-optimizer/spec.md` 和 Task 12/13 为准。
>
> **2026-12-17 规则化改造（v1.3 自动化实时版，现行权威）**：Optimizer 改为“请求报错实时规则化”：固定模板/结构化解析优先，未匹配错误**立即触发 AI 只做结构化规则解析**（禁止裸正则、不输出策略），系统按固定映射执行 cooldown/avoid；同一 `(provider, category)` 规则槽位覆盖更新不追加；所有规则带 TTL/衰减/归档/定期清理退出；删除定时分析与手动加规则/候选审核入口，页面改为只读“分析匹配规则”并保留手动补跑历史日志。完整方案见 [rule-engine-v1.3.md](./rule-engine-v1.3.md)；[rule-engine-v1.2.md](./rule-engine-v1.2.md) 与 [checklists.md §11](./checklists.md#11-2026-12-17-规则引擎改造v12) 仅作 v1.2 历史记录，不再作为开发依据。

## 1. 需求背景

10Router 已具备多供应商、多账号、组合 fallback/round-robin/router 决策、视觉与音频 capacity adapter、模型手动禁用、短期账号锁定和 transport breaker。真实控制台日志表明，Qoder 队列/全模型锁定和 OpenCode 免费额度耗尽会造成连续失败与无效账号轮换；现有健康信息主要来自用量成功率，缺少对日志中 Retry-After、全局队列、配额类别和恢复时间的统一利用。

本计划新增“自动优化”模块：

1. 分析当前控制台缓冲及既有用量元数据，形成脱敏限流规律和可清除摘要。
2. 在组合、router 决策和视觉/音频适配器调用前过滤、后置或重排模型。
3. 在用户授权范围内创建有期限、可恢复/撤销的请求前暂停、降权和重排策略，不修改组合；AI 建议可转为可编辑的手动规则。
4. 按需小样本评估未禁用模型的可用性和能力证据。
5. 通过独立快速/高级工作台，由用户显式预览、创建或更新组合；更新有版本冲突保护，但不属于自动优化撤销链。
6. 在面板集中管理规则、运行、摘要、评估、活动策略和组合建议。

关联需求与验收：`.trae/specs/auto-optimizer/spec.md` 的 AC-OPT-01～15、AC-OPT-U01；验收编号定义于 `docs/验收清单.md`。

## 2. 现状研究结论

- `src/sse/handlers/chat.js` 是组合与 capacity adapter 的共同接线点；`augmentModelsWithCapacityAdapter` 生成候选后，router 在 `src/sse/handlers/comboRouter.js` 中决策，普通链进入 `open-sse/services/combo.js#handleComboChat`。
- `open-sse/services/combo.js` 已有 `filterDisabledComboModels`、`reorderByCapabilities`、会话/轮询和 transport breaker。优化器必须扩展这些语义，不能替换原有 fallback。
- `open-sse/services/capacityAdapter.js` 的视觉/音频池会被前置或追加；优化必须保留硬能力匹配。
- `src/lib/consoleLogBuffer.js` 支持读取和清空当前缓冲；`consoleArchiveStandalone.mjs` 独立按日追加。清空缓冲不等于删除归档。
- `src/lib/db/repos/disabledModelsRepo.js` 的全局禁用主要服务模型列表；组合调度实际使用 `combos.disabledModels`。自动动作需要独立来源，避免污染手动禁用。
- `src/lib/db/migrations` 当前到 009；新迁移使用 010，schema 采用 additive 同步。
- `src/app/api/models/test/ping.js` 可复用内部鉴权和真实网关探针，但其基本聊天请求不足以证明代码、工具或视觉强项。
- 面板主导航位于 `src/shared/components/Sidebar.js`，页头元数据位于 `Header.js`；API 已由 dashboard guard 统一保护。

## 3. 改动清单

| 模块 / 文件 | 处理方式 |
|---|---|
| `src/lib/db/repos/settingsRepo.js` | 增加 `autoOptimizer` 默认值、逐字段合并、`rules` 白名单规范化和整体替换 |
| `src/lib/db/migrations/010-optimizer.js`、`migrations/index.js`、`src/lib/db/schema.js` | 新增运行、动作、评估三表及索引，登记迁移和 schema 版本 |
| `src/lib/db/repos/optimizerRepo.js`、`db/index.js`、`localDb.js` | 优化记录持久化、活动动作/幂等查询、删除与过期处理、必要导出 |
| `src/lib/optimizer/logParser.js`、`redaction.js` | 日志事件提取、聚合、脱敏 AI payload；纯函数优先 |
| `src/lib/optimizer/logSnapshot.js`、`analysisService.js` | 快照边界、先持久化后清理、摘要生命周期 |
| `src/lib/optimizer/analyzer.js`、`aiClient.js` | 确定性规则、受限 AI JSON 校验与降级 |
| `src/sse/services/optimizerRuntime.js`、`optimizerInternal.js` | 请求侧同步策略快照、后台刷新、内部防递归 AI 调用 |
| `open-sse/services/optimizerPolicy.js` | 候选过滤/重排/风险标记纯函数 |
| `src/sse/handlers/chat.js`、`comboRouter.js`、`open-sse/services/combo/router.js` | 在决策和实际调用前接入同一策略，增加可选风险信息 |
| `src/lib/optimizer/actionsService.js`、`runtimeActions.js`、`expiryService.js` | 仅写运行时动作、期限夹取、幂等、同事件用户覆盖和无组合改动的恢复/撤销；`comboMutations.js` 仅为保留的底层工具，不在自动执行链 |
| `src/lib/optimizer/requestCapability.js` | 从结构化请求特征识别 tool/structured/vision/pdf/audioInput/videoInput/text，不读取提示词猜测代码 |
| `src/app/(dashboard)/dashboard/combos/page.js`、`src/app/api/combos/[id]/route.js`、`combosRepo.js` | 独立快速/高级工作台、真实目录预览、显式保存和 expectedUpdatedAt 乐观锁 |
| `src/lib/optimizer/probes.js` | 串行限量的文本标记探针（`code/tool/vision` 请求体保留但未启用）与结果分类 |
| `src/lib/optimizer/comboGenerator.js` | 证据化排序、理由、风险和组合预览 |
| `src/sse/services/optimizerScheduler.js`、`shared/services/initializeApp.js` | 单实例定时分析、运行锁、重启恢复和设置联动 |
| `src/app/api/optimizer/**/route.js` | 设置、运行/摘要、动作/撤销、评估、生成 API |
| `src/app/(dashboard)/dashboard/optimizer/**` | 自动优化页面与交互 |
| `src/shared/components/Sidebar.js`、`Header.js` | 注册导航、页头和必要翻译 |
| `tests/unit/optimizer-*.test.js`、`tests/unit/OptimizerClient.test.js` | 新增单元、API 与组件测试 |
| `docs/验收清单.md`、`docs/plans/OPT-001-auto-optimizer/*` | 验收编号、测试映射、配置、用例和完成证据 |

实施时如发现必须改动其他文件，先更新本计划的改动清单；若扩大到自动删除归档、全局永久禁用或重写 fusion，则属于范围变更，需要重新获得用户批准。

## 4. 配置项

所有新增设置、阈值、环境变量和表名统一登记在 [configs.md](./configs.md)，本文件不重复具体数值。

原则：

- 默认关闭，授权组合为空，自动生成默认关闭。
- 自动暂停必须有期限，Retry-After 优先并受上下限约束。
- 探针默认小批量、串行、遇连续限流停止。
- 日志摘要成功落库后才允许清理，且不能删除分析期间的新日志。

## 5. 自动化测试方案

### 5.1 测试分层

1. **Vitest 纯函数测试**：日志解析、脱敏、建议校验、声明式规则、策略排序、生成算法和显式工作台版本控制。
2. **DB/API 契约测试**：临时 `DATA_DIR`、真实 SQLite 驱动、migration、运行/动作/摘要/撤销 API；通过注入 caller/fetch 避免真实 AI 和供应商。
3. **路由接线回归**：验证 router payload、首选顺序、全冷却兜底、capacity adapter 和既有 combo 行为。
4. **组件/浏览器检查**：配置、运行状态、摘要、动作、评估、生成和删除反馈；按项目现有组件测试能力选择 jsdom/happy-dom。
5. **受控真实探针（可选、需用户另行确认）**：只使用用户指定模型和内置测试内容，记录实际供应商与时间；不得写入自动化“全部通过”。

### 5.2 测试文件规划

完整步骤、前置条件、断言和日志分类见 [testcases.md](./testcases.md)。计划新增文件在落地前标记“待创建”，落地后才更新根目录验收清单 §12 的真实映射。

### 5.3 回归范围

- `combo-routing`、`combo-autoswitch`、`combo-router`、`combo-disabled-models`、`combo-session-round-robin`、`combo-transport-budget`、`combo-fusion`、`combo-retry-on-empty`、`combo-zero-content-fallback`。
- capacity/capability 相关测试、`console-archive`、`db-migration-chain`、`db-concurrent`、`settings` 相关测试。
- 新增优化器测试全部通过后，才能声称本功能定向回归通过。

### 5.4 日志与证据

- 服务端使用现有 `log.info/warn/error("OPTIMIZER", ...)`，不新建第二套日志系统。
- 自动化测试输出由 Vitest 报告保存关键结果；完成记录写入 `checklists.md`。
- 摘要和测试夹具使用合成或脱敏数据，不把真实账号、密钥、对话正文写入仓库。

## 6. 验收标准

| 验收编号 | 对应需求 | 通过条件摘要 |
|---|---|---|
| OPT-01 | 授权与默认安全 | 默认关闭；无授权不产生 AI 动作、不探针；任何情况下自动链都不改组合 |
| OPT-02 | 日志解析与脱敏 | 真实格式可提取；AI 输入无敏感信息和正文 |
| OPT-03 | 摘要与清理 | 先存后清、保留新日志、摘要可删、归档和用量保留 |
| OPT-04 | 故障隔离 | AI 异常/非法建议/递归请求不影响聊天和数据 |
| OPT-05 | 请求前过滤排序 | router 与实际调用共用候选，能力和健康顺序正确 |
| OPT-06 | 兜底与兼容 | 全冷却恢复原候选，fallback、白名单、fusion 不回归 |
| OPT-07 | 运行时动作状态 | 与手动禁用分离、到期失效、同事件用户覆盖、规则开关独立 |
| OPT-08 | 幂等与撤销 | 不写组合、空快照、恢复/撤销无组合冲突；显式工作台更新有 409 保护 |
| OPT-09 | 能力评估 | 限量串行、text 单维证据、限流停止、无虚构强项（code/tool/vision 未启用） |
| OPT-10 | 生成组合 | 只含授权未禁用模型，默认新建，重名/越界被拒 |
| OPT-11 | 面板 | 全流程可用，状态、错误、确认和响应式表现完整 |
| OPT-12 | 调度与恢复 | 单实例互斥、最小间隔、重启恢复、定时器不阻塞退出 |
| OPT-13 | 存储与隐私 | 驱动兼容、备份策略明确、无敏感持久化 |
| OPT-14 | 验证与记录 | 测试和文档如实同步，构建/真实探针不冒充通过 |
| OPT-15 | 可配置策略与工作台 | 规则完整可编辑、空数组可清空、授权不可绕过；快速/高级职责独立，媒体 fallback 边界真实 |
| OPT-U01 | 使用体验 | 独立评审达到 4/5 及以上 |
| OPT-R01～R14 | 2026-12-14/15 用户两轮复核 | 以 `docs/验收清单.md` §6 的用户可观察标准为准；详细原文、实例证据和差距见 [用户复核与差距清单](./user-revalidation-2026-12-15.md)。未在用户实际实例验收前，不得沿用“测试通过即完成”的结论 |

## 7. 实施顺序与里程碑

1. **M1 可审计数据基础**：设置、DB、解析、脱敏、摘要与安全清理（Tasks 1～3）。
2. **M2 安全路由生效**：确定性/AI 建议、请求前策略、动作和撤销（Tasks 4～6）。
3. **M3 评估与生成**：探针、证据库、组合生成和调度（Tasks 7～9）。
4. **M4 面板与验收**：UI、全链路回归、独立审查和文档闭环（Tasks 10～11）。

每个里程碑结束时向用户报告已完成内容、实际测试和下一阶段；不等待全部完成后一次性汇报。

## 8. 风险与处理

| 风险 | 处理 |
|---|---|
| 日志格式差异导致误判 | 只提取有证据字段；未知分类不自动禁用；AI 建议经服务端校验 |
| 自动停用造成模型饥饿 | 有期限、时长夹取、全冷却恢复原候选、手动禁用独立、可一键撤销 |
| 重排破坏能力/会话/白名单 | 保留硬能力优先和原 fallback；统一在白名单校验之后、候选生成之后处理，并跑既有回归 |
| 清日志误删并发新行 | 精确快照边界；无法安全删除时保留缓冲并提示，不做全量清空 |
| AI 消耗额外额度或递归 | 默认无 AI；专用防递归头、超时、用量记录、最小间隔和单实例锁 |
| 探针消耗免费额度或误判能力 | 用户勾选、小批量串行、连续限流停止、text 探针结果和证据来源（多维未启用，面板需明示） |
| 撤销覆盖用户后续编辑 | 自动恢复/撤销完全不写组合；用户显式工作台更新使用版本条件，冲突返回 409 |
| 多实例同时写 | 本期只承诺单实例网关互斥；检测/提示多实例风险，不宣称跨进程分布式锁 |
| 构建或真实供应商行为未验证 | 明确标记待用户手动构建/受控验证，不将 mock 结果外推 |

## 9. 完成记录

**2026-12-15 最新复核入口**：用户反馈实际页面仍未改变。只读排查确认多实例/安装版未加载源码，同时发现 R01 供应商聚合、R07 分数维度、R11 Header 翻译仍有源码偏差，20127 当前数据库 runs=0。两轮 14 条原文、逐项状态和整改顺序见 [user-revalidation-2026-12-15.md](./user-revalidation-2026-12-15.md)；总验收编号为 `docs/验收清单.md` §6 的 OPT-R01～R14。上述三项源码偏差已在同日修复轮处理（见 §9 与 checklists.md §9），用户实例证据仍待补。

见 [checklists.md](./checklists.md)。实现期间记录进度；完成或修复后同步测试结果、问题清单、未覆盖范围和最终结论。

2026-12-14 用户复核的 8 条需求（供应商维度、observe 与规则卡片、外部日志分析、活动策略、探针卡片、适配器候选、分数维度生成、整模块 i18n）的原文、根因、实现位置和验证结果，见 [checklists.md §7](./checklists.md#7-2026-12-14-用户复核的-8-条需求落地记录)。

2026-12-15 第二轮 6 条复核（彻底删除 models 兼容、优化器独立语言包、Header 副标题、日语切换、真实日志分析、移除全量评估）及真实 API/浏览器证据，见 [checklists.md §8](./checklists.md#8-2026-12-15-第二轮复核6-条问题与运行证据)。

2026-12-15 修复轮（OPT-R01～R14）：分支 `local/optimizer-fix-r01-r14` 上完成供应商级策略聚合/迁移、observe 命中证据、分析可观测性与 issues 接口修复、只保留综合维度、评估移除同名跳过、语言包 key 全覆盖；逐项文件与测试结果见 [checklists.md §9](./checklists.md#9-2026-12-15-修复轮opt-r01r14)，用户实例待验收项仍以 `docs/验收清单.md` §6 为准。

2026-12-15 追加六项（OPT-R25～R29）：分数维度只保留综合、组合生成三项过滤标准、全部探测（并发/超时/重试/进度）、模型一键禁用/启用并贯通探针/组合/建议、活动策略用途说明；见 `docs/验收清单.md` §6.4 与 [checklists.md §11](./checklists.md#11-2026-12-15-追加六项opt-r25r29)。

## 10. 2026-12-15 结构整改（已合并进 fix 主线）

> 根因、逐项实现和 20127 实测证据见 [user-revalidation-2026-12-15.md §7](./user-revalidation-2026-12-15.md#7-2026-12-15-结构整改与逐项实测本轮)；总验收状态见 `docs/验收清单.md` §6.2（OPT-R01～R14）与 §6.3（OPT-R15～R24）。本节记录 `trae/optimizer-config` 并入 `local/optimizer-fix-r01-r14` 后保留的整改项。

1. **分析结果供应商化**：`analyzer.js`/`historyAdvisor.js` 先按 provider 聚合，再生成每供应商一条建议；`evidence.models` 只作为受影响模型证据，避免模型级与供应商级重复建议。
2. **运行时动作去门控**：`optimizerRuntime.js` 不再因 AI 总开关关闭而清空/忽略已应用动作；总开关只控制后台定时分析和新增自动动作。活动策略因此在总开关关闭时仍真实参与请求前排序。
3. **observe 可观测**：`optimizerPolicy.js` 返回本次命中的规则（`ruleMatches`），`optimizerRuntime` 累计为 `runtime.ruleHits`，面板显示“路由命中 N 次 · 最近命中 …”。observe 仍然是“只记录、不排序”，它的价值由命中次数判断：长期 0 命中应删除。
4. **探针与分数维度**：`evaluate` 路由删除 `fullEvaluation` 和同名跳过，探针只实测勾选模型；组合生成**只保留综合维度**，`scoreDimension` 固定 `composite`、`targetCapability` 固定 `text`，图片/音频默认模型由适配器配置负责。

空结果与 i18n：

- `analysisService` 同时写入 `stats.emptyReason`（`no_buffer_lines` / `no_parsable_events` / `filtered_by_scope` / `no_anomaly_signals`）和 `diagnostics.noSuggestionReason`；面板按 `noSuggestionReason` 展示可读原因，`emptyReason` 作为附加诊断字段保留给 API/后续使用。
- `zh-CN/zh-TW/ja` 补齐全部 478 条可见词条并修正副标题；模块词典值等于英文时回退公共词典（`src/i18n/runtime.js`）。语言仍由独立 `/api/locale` cookie 模块保存，不写入 `autoOptimizer`。

已知限制（不得写成已完成）：

1. 20127 实例没有 vision/audio ≥ 50 的适配器候选，无法视觉复验“不可达置灰”；按钮和禁用逻辑已验证，置灰需有候选的实例复验。
2. observe 命中为 0 是因为本实例没有真实聊天流量；需在用户实例用真实请求验证命中。
3. 其余 31 种语言仍保留历史英文占位，本轮只承诺简体中文、繁体中文和日语。
4. 安装版 `F:\10Router` 必须重新构建/重启后才会加载本轮改动。
