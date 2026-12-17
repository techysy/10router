# OPT-001 完成记录与测试结果

> **2026-12-17 规则引擎 v1.3 重制**：用户确认原始需求与 v1.2 落地存在偏差，已重新生成权威计划 [rule-engine-v1.3.md](./rule-engine-v1.3.md)（实时错误规则化、AI 仅结构化规则解析、槽位覆盖、退出清理、无手动加规则入口）。§11 以下为 v1.2 历史落地记录，仅作参考，不代表 v1.3 验收完成；v1.3 实施与验证结果将在本文新增章节记录。

> **2026-12-15 复核纠正**：§7、§8 中部分“✅ 源码通过”只代表当时的测试或局部检查，**不等于用户实际页面验收通过**。最新只读实测确认 OPT-R01（仍是一模型一条规则）、OPT-R07（仍是能力下拉且 targetCapability 未固定综合）、OPT-R11（Header 中文标语未翻译）仍不达标；20127 当前数据库 runs=0、仅有过期动作。最新权威状态和原始需求见 [用户复核与差距清单](./user-revalidation-2026-12-15.md) 与 `docs/验收清单.md` §6。

> 更新时间：2026-12-13。本文只记录实际执行过的验证；未执行的生产构建、真实供应商调用和完整手机视口检查均明确保留为未完成。

## 1. 开发进度

| 日期 | 阶段 | 改动 / 文件 | 结果与备注 |
|---|---|---|---|
| 2026-12-13 | 调研与计划 | 阅读组合、capacity adapter、router、日志、DB、探针和面板代码；核对三份外部规范；新增计划及根目录 OPT 验收清单 | 用户已批准规格与计划 |
| 2026-12-13 | 数据与日志 | 设置规范化、schema v5 / migration 010、三表仓储、备份恢复、控制台精确行 ID、解析/聚合/脱敏、分析编排 | 已完成并通过对应 Vitest |
| 2026-12-13 | 路由与动作 | 请求前策略、runtime 快照、组合/递归/adapter 接线、router 风险标记、作用域动作、幂等、到期、恢复和三方撤销 | 已完成并通过对应 Vitest 与组合定向回归 |
| 2026-12-13 | 评估与生成 | 串行探针、分能力断言、评估落库、证据化预览/创建/更新、组合授权校验 | 已完成并通过 mock 测试；未做真实供应商能力验收 |
| 2026-12-14 | Rules tab 重构 + provider 级 schema | ① UI 扁平化重构：按供应商分组、国际化 translate()、providerGroups useMemo；② schema 从 rule.models（模型级）改为 rule.provider（纯 provider 级），settingsRepo/optimizerPolicy/historyAdvisor 三层同步改，向后兼容；optimizer-routing/settings/history-advisor/runtime-restart 4 个测试文件 6 个 fixture 改跨 provider | optimizer-panel 13/13、全量 331/331 通过；ESLint 1 warning（react-hooks/exhaustive-deps） |
| 2026-12-13 | 面板与运维 | 优化器页面、侧边栏/标题、状态与调度信息、API 契约、单实例提示、内部 token 校验 | 桌面和 960px 浏览器首屏走查通过；写操作交互未在浏览器执行 |
| 2026-12-13 | 独立审查 | 全新上下文只读审查 | 结果待登记；发现的问题需整改后才能最终验收 |

## 2. 里程碑状态

- [x] M1 可审计数据基础：Tasks 1～3 的代码和定向测试完成；归档/请求详情/用量删除由代码路径与既有归档测试覆盖，未做独立真实文件删除实验。
- [x] M2 安全路由生效：Tasks 4～6 的代码和定向测试完成；真实 429 切换未进行线上验证。
- [x] M3 评估与生成：Tasks 7～9 的代码完成；调度并发与重启恢复的专项测试仍不完整，不能把 DB 往返测试等同于完整重启验收。
- [x] M4 面板与验收：Tasks 10～11 的实现和首轮验证完成；完整组件交互测试、390px 视口、生产构建和独立审查仍待收尾。

## 3. 实际测试结果

### 3.1 新增优化器测试

执行命令（PowerShell 5，仓库根目录）：

```powershell
node ./node_modules/vitest/vitest.mjs run optimizer --config tests/vitest.config.js --no-file-parallelism
```

2026-12-13 运行时策略重构及 R3 整改后的最终实际结果：**17 个测试文件通过，90 项测试通过，0 失败**（含规则/能力策略 14 项、面板交互 10 项、API 契约 8 项、DB 5 项、AI 边界 3 项和动作 7 项）。此前 87/87 是 R3 整改前数字，保留用于说明验证历史；最终代码又补了 priority=0、真实 offset 分页和 501 条同 run 撤销写入覆盖记录等边界。若 R4 再引发代码整改，需重跑受影响测试并更新本记录。

| 测试文件 | 实际用例数 | 覆盖重点 |
|---|---:|---|
| `tests/unit/optimizer-settings.test.js` | 4 | 默认关闭、部分合并、数值规范化、规则白名单/权重/空数组 |
| `tests/unit/optimizer-db.test.js` | 5 | 010 迁移、三表往返、稳定 offset 分页、到期、规则整体替换与空数组、备份 |
| `tests/unit/optimizer-log-cleanup.test.js` | 3 | 精确快照、追加行、失败不删 |
| `tests/unit/optimizer-log-parser.test.js` | 5 | qoder/opencode、429、Retry-After、锁、配额与聚合 |
| `tests/unit/optimizer-redaction.test.js` | 2 | 秘密、账号、正文和递归脱敏 |
| `tests/unit/optimizer-analysis.test.js` | 5 | 模型统计合并、规则/AI、降级、清理顺序和失败保留 |
| `tests/unit/optimizer-ai.test.js` | 3 | JSON 提取、建议白名单、内部 CLI token 校验 |
| `tests/unit/optimizer-routing.test.js` | 14 | 请求能力分组、冷却后置、全冷却兜底、prefer/avoid/exclude/observe、能力别名、授权/适配器作用域和开关 |
| `tests/unit/optimizer-actions.test.js` | 7 | 授权、幂等、期限/ priority 夹取、AI 重排全链、独立开关、跨 run 同事件覆盖、501 条先收集后撤销、无组合写入和 `configChanged:false` |
| `tests/unit/optimizer-combo-mutations.test.js` | 3 | 仅保留的底层组合变更工具测试；不属于自动执行链 |
| `tests/unit/optimizer-probes.test.js` | 4 | 协议断言、串行限量、连续限流和跳过 |
| `tests/unit/optimizer-combo-generator.test.js` | 9 | 证据来源、能力、禁用/越界、名称和生成约束 |
| `tests/unit/optimizer-api-contract.test.js` | 8 | 状态码、删除/恢复/撤销、分析/评估、目录预览边界、目标成员限制、保留未入选成员和 409 |
| `tests/unit/optimizer-scheduler.test.js` | 3 | 409 运行锁、429 最小间隔、force 和失败释放 |
| `tests/unit/optimizer-scheduler-timer.test.js` | 2 | 首次延迟、30 分钟周期、停止取消和代际失效 |
| `tests/unit/optimizer-runtime-restart.test.js` | 3 | 活动动作恢复、过期忽略、关闭和内部请求 fail-open |
| `tests/unit/optimizer-panel.test.js` | 13 | 上述 10 项 + 按供应商分组视图折叠/展开、历史扫描展开后编辑规则、Card B 空状态（2026-12-14 重构补充） |

环境说明：测试使用 `node:sqlite`；`better-sqlite3` 因缺少本机 bindings 回退，日志中的回退信息不是测试失败。数据库测试使用临时 `DATA_DIR`。早期一次分析测试曾意外初始化用户默认数据库并执行增量 migration 010；未删除、回滚或修改其中业务数据，后续已修复依赖注入并确认测试不再写默认库。

### 3.2 既有组合回归

执行命令：

```powershell
node ./node_modules/vitest/vitest.mjs run tests/unit/combo --config tests/vitest.config.js
```

2026-12-13 R3 整改后最终使用 `run combo` 过滤器执行：**21 个文件，231 项；229 通过，2 失败**。新增的 `combo-disabled-models` 为 16 项（含乐观锁），`combo-router` 为 24 项，`combo-autoswitch` 为 13 项（含 deferred 纯函数和真实 `handleComboChat` 首次调用顺序）；下表文件清单为早期分组，最终过滤器还包含 qwenwork、zero-content、session、transport 等组合相关套件。

- 通过：`combo-router`、`combo-capabilities`、`combo-session-round-robin`、`combo-zero-content-fallback`、`combo-retry-on-empty`、`combos-model-list`、`combo-fusion`、`combo-member-switch`、`combo-pinned-caps-resolver`、`combo-context-fields`、`combo-card-order`、`combo-caps-resolver`、`combo-probe-parity`、`combo-routing`、`combo-disabled-models`、`combo-context-emission`、`combo-transport-budget`。
- 失败：`combo-autoswitch.test.js` 的 `web_search tool -> search` 与 `keeps order when no model matches`。前者未识别 search 能力，后者要求无匹配时返回原数组引用。
- 基线核对：在本次 deferred 整改前，`open-sse/services/combo.js` 与该测试文件相对 HEAD 均无差异，且同样两项失败；因此没有证据表明它们由本变更引入。R3 为修复优化器后置语义修改了这两个文件，但未改变 search 检测或“无匹配返回原引用”的实现，最终失败名称和断言保持不变。按“最小改动、不顺手修无关问题”原则未修这两项，需项目维护者另行确认和处理。

### 3.3 日志、数据目录和迁移回归

执行命令：

```powershell
node ./node_modules/vitest/vitest.mjs run tests/unit/console-archive.test.js tests/unit/db-migration-chain.test.js tests/unit/data-dir-migration.test.js --config tests/vitest.config.js
```

首次结果：**3 个文件、20 项全部通过**。随后追加 `hermes-vision-detection` 后，4 个文件、26 项全部通过。架构修订后的最终命令追加 `chat-attempt-isolation` 和 `disabled-models-key-consistency`，共 **6 个文件、34 项全部通过**。

### 3.4 静态检查与浏览器

- `node --check`：已对分析、解析、探针、设置、聊天、内部调用、router、调度和生成/评估等修改文件执行，均通过。
- `GetDiagnostics`：最后一次返回 0 个诊断。
- ESLint：OptimizerClient.js 0 errors, 1 warning（`rules || []` 每次新引用导致 providerGroups useMemo 依赖变化——非阻塞，可后续用 `useMemo(() => settings?.rules || [], [settings?.rules])` 修复）。
- 隔离开发服务：使用临时 `DATA_DIR` 和 20139 端口启动，未使用用户真实配置；服务已停止。
- Chromium 浏览器走查：`/dashboard/optimizer` 和 `/api/optimizer` 均 200；设置、授权组合、分析、动作、模型评估和组合生成区块正常；显示 29 个真实候选模型；控制台无错误、网络 API 无失败。
- 960×632 视口：侧边栏折叠，页面无水平溢出；保存、分析、评估和生成按钮均可通过纵向滚动到达。
- 第二轮隔离浏览器实测已通过：保存未更改设置 `PATCH /api/optimizer` 200；空日志分析 `POST /api/optimizer/analyze` 200并显示摘要；单条删除和清空摘要均 200，确认对话框正常，最终回到空态；控制台无 error，未启用自动优化、未评估模型、未写组合。
- 未在浏览器中使用真实模型执行评估，也未验证真实 429 切换、已有组合更新或恢复/撤销；这些分支由 API 契约、服务层测试和 `optimizer-panel.test.js` 的真实组件点击、请求及反馈测试覆盖。组件测试使用模拟 fetch，不冒充真实供应商或真实组合写入。
- 390×844 手机视口：早期版本曾通过 Chrome DevTools Protocol 检查；R3 整改后已重新设置 `width=390`、`height=844`、`mobile=true`，实际打开新规则表单和快速/高级创建弹窗，确认 `document.documentElement.scrollWidth=390`，无页面级横向溢出，输入框、能力选择、切换按钮和弹窗操作可达，控制台无 error。侧边栏离屏链接不计为页面溢出；该检查不等同于所有深度交互的真机无障碍验收。
- **2026-12-13 架构修订后的真实浏览器复测**：使用新的临时 `DATA_DIR` 和 20139 端口，`/dashboard/optimizer` 正常渲染；新增规则的名称、模型、能力、动作、权重、启停、作用域、组合、优先级和原因控件齐全，保存 `PATCH /api/optimizer` 200，刷新后值仍在。`/dashboard/combos` 的创建弹窗默认高级并保留 Add Model；切到快速后显示文本/代码/工具/结构化/视觉/音频/PDF 和媒体边界，Add Model 隐藏；“按能力生成草稿”从真实目录返回候选，只有点击 Create 后才 `POST /api/combos` 201，列表出现 `ui-quick-check`。控制台无 error。测试服务已停止，生成的 `AGENTS.md` 副产物已删除；临时规则和组合仅位于系统临时目录。

### 3.5 未执行项目

| 项目 | 状态 | 后续要求 |
|---|---|---|
| `npm run build` / 生产构建 | ⚠️ 未执行 | 按用户要求由用户手动执行；助手不得标记通过 |
| 真实供应商 429、备用模型切换和到期恢复 | ⚠️ 未执行 | 需用户指定模型并同意可能产生真实调用 |
| 真实文本/代码/工具/视觉探针 | ⚠️ 未执行 | mock 只证明协议解析和流程，不证明模型实际能力 |
| 调度并发、最小间隔、停止/重启专项测试 | ✅ 已完成 | 新增执行器与 fake timers 测试；验证 409/429、失败释放、30 分钟周期、停止取消和旧代际失效。真实进程重启后的 DB 状态恢复仍未做端到端演练 |
| 新规则编辑器/快速工作台浏览器交互 | ✅ 桌面端已完成 | 隔离库验证规则保存/刷新、快速目录预览和显式创建；已有组合更新、恢复/撤销未做浏览器端到端 |
| 新 UI 的 390px 手机视口 | ✅ CDP 实测通过 | 已覆盖新增长规则表单和快速/高级创建弹窗；未覆盖真实手机、屏幕阅读器和所有深层操作 |
| 真实评估/已有组合更新/撤销的浏览器交互 | ⚠️ 真实供应商/真实组合未执行 | 10 项组件点击与请求测试、API 和服务层已测；仍需在用户授权的隔离模型和组合上做真实端到端走查 |
| 全量 Vitest | ⚠️ 未执行 | 不得由定向测试外推全量通过 |

## 4. 问题清单

| 编号 | 问题 | 严重程度 | 状态 | 修复 / 决策 |
|---|---|---|---|---|
| OPT-R01 | 自动全局禁用与组合禁用语义不同 | 高 | 已修复并测试 | 独立动作按组合/适配器作用域生效；不写手动禁用集合，不波及未授权组合 |
| OPT-R02 | 清空缓冲可能误删新增日志 | 高 | 已修复并测试 | 单调行 ID + 正文校验；快照变化或持久化失败不删，新增行保留 |
| OPT-R03 | AI 越界或非法动作 | 高 | 已修复并测试 | JSON/类型/模型/组合/时长白名单；逐项拒绝并记录降级 |
| OPT-R04 | 撤销覆盖用户编辑 | 高 | 按新架构消除 | 自动恢复/撤销完全不写组合，返回 `configChanged:false`；用户显式工作台更新另用 expectedUpdatedAt 事务条件和 409 防并发覆盖 |
| OPT-R05 | 探针消耗额度或误判强项 | 中 | 已限制并测试 | 服务端可路由校验、显式范围、串行限量、连续限流停止、分维度证据；真实能力仍需人工验证 |
| OPT-R06 | 多实例重复写操作 | 中 | 已提示 | 仅单进程锁；面板明确不承诺跨进程互斥 |
| OPT-R07 | 分析模型字段与聚合结构不一致 | 高 | 已修复并测试 | 统一使用 `modelList` 聚合数组，优先完整 `key`，并合并用量元数据 |
| OPT-R08 | 定时任务每分钟运行 | 中 | 已修复 | 按 `analysisIntervalMinutes` 记录上次定时启动并计算下次时间 |
| OPT-R09 | 评估结果可能先于落库返回 | 中 | 已修复并测试 | 收集并等待全部写入 Promise，返回完整记录和写入错误 |
| OPT-R10 | 内部头可被外部伪造 | 高 | 已修复并测试 | 专用头必须同时通过本机 CLI token 常量时间校验 |
| OPT-R11 | 未接线的后台自动生成开关造成误解 | 中 | 已移除 | 仅保留规格要求的手动预览/创建/明确更新；不同步扩大为后台自动生成 |
| OPT-R12 | 旧备份恢复可能清空优化审计 | 中 | 已修复 | 仅新版备份显式携带数组时整体替换；旧备份保留审计并结束活动动作 |
| OPT-R13 | `combo-autoswitch` 两项既有失败 | 低 | 未处理 | 与 HEAD 无差异，已记录；不纳入本变更修复范围 |
| OPT-R14 | Rules tab 内层"查看规则详情"折叠对用户无意义 | 低 | 已重构 | 2026-12-14 用户要求所有配置针对供应商这一级，重构为扁平化分组视图；见 I-13 | 与 HEAD 无差异，已记录；不纳入本变更修复范围 |

## 5. 文档同步检查

- [x] `configs.md` 已与实际设置和环境变量对齐。
- [x] `testcases.md` 已追加最终落地映射，说明计划阶段“待创建”标记、实际合并的测试文件、面板浏览器/组件证据和未执行的真实供应商交互。
- [x] 根目录 `docs/验收清单.md` §12 已登记真实测试文件。
- [x] 已记录实际命令、通过/失败和未执行范围。
- [ ] 独立审查问题闭环后更新最终结论。
- [x] 调度并发、间隔和停止/重启的单元测试已补齐；真实进程重启恢复未做端到端演练。
- [x] 新 UI 手机视口已通过真实 CDP 设备模拟复测；评估/组合/撤销的组件交互已测，真实供应商和已有组合端到端验收仍单独保留为人工验证项。

## 6. 当前结论

⚠️ **运行时策略、可编辑规则和快速/高级工作台已实现，定向测试、桌面与 390px CDP 浏览器走查通过，但尚不能宣布全部验收通过。** 最终 optimizer 17 文件 90 项通过；组合回归 229/231，仅两个在本次整改前经 HEAD 核实、最终表现未变的既有失败；归档/迁移/聊天等 34 项通过，`GetDiagnostics` 为 0。R3 问题已由实现者整改，仍需 R4 全新独立审查确认；真实供应商驱动的评估、429 切换、已有组合更新及恢复/撤销尚未端到端执行，生产构建按用户要求由用户手动执行，全量 Vitest 未运行。

## 7. 2026-12-14 用户复核的 8 条需求落地记录

> 根因均来自当前工作树代码与实际数据链路，不是文档约束；修复只改工作树，未提交。

用户原始需求（逐字保留）：

1. 当前供应商策略，要按供应商维度来配置规则，现在还是具体规则
2. 待观察这个规则，有没有用？之前说的是要1行两列显示卡片，规则显示简要规则，点击详细按钮才显示具体配置，也没有做
3. 我已经导入了外部日志，现在系统日志里面也能看到日志，为什么分析结果什么都没有
4. 运行记录里面的活动策略与恢复有什么用？一直都没内容
5. 模型工具里面，可达性探针也要多行多列卡片，结果也是直接显示到卡片上
6. 适配器待选模型，要置灰不可达的模型，然后要有全选和取消权限功能
7. 按分数生成组合不是说了只有综合、图片、音频三个分数维度吗？然后目标能力只按综合的分数来，现在怎么还是下拉分组
8. 多语言功能一直没适配好，切换语言后没有切换到对应语言，要整个新增的模块都要适配呀

附加验收要求（逐字保留）：「上面的改动后需求都落地到文档中，你做了每个功能后，自己检查下，确保每个功能都实现了」。

| 编号 | 对应需求 | 根因 / 现状 | 实现与自检证据 | 状态 |
|---|---|---|---|---|
| U-01 | 当前供应商策略要按供应商维度配置，现在仍是具体规则 | 旧编辑器以 model 列表和单条规则为中心 | `OptimizerClient.js` 的规则区按 `rule.provider` 分组：每个供应商一张卡片，组内规则仍可设置能力、动作、权重、作用域和优先级；`settingsRepo.js` 保留并规范化 `provider`，`open-sse/services/optimizerPolicy.js` 用 `providerOf(model)` 匹配，精确模型匹配仅作兼容。组件测试覆盖新增/编辑/删除和保存后 `provider` 持久化 | ✅ 代码与组件测试通过 |
| U-02 | “待观察”是否有用；规则应 1 行 2 列卡片、显示简要规则，点详情才显示完整配置 | ① 保存白名单把 `observe` 强制改成 `avoid`，前端也没有该动作，AI observe 建议被映射成 prefer；② 旧规则是逐条长表单 | ① `settingsRepo.js` 允许 `observe`；`OptimizerClient.js` 增加“仅观察”动作，AI 的 `observe` 建议转为 `observe`。运行时 `optimizerPolicy.js` 对 observe 只记录命中、不改变排序；新增设置回归断言。② 供应商卡片使用 `sm:grid-cols-2`，卡片显示启用状态、规则数、能力/动作/权重摘要；默认折叠，点“详情”才展开完整规则列表，每条规则再通过“规则详情”展开编辑。面板测试已按两级折叠更新并验证 | ✅ 代码与组件/设置测试通过 |
| U-03 | 已导入外部日志且系统日志可见，为什么分析结果为空 | ① 控制台缓冲上限 200 行，小于分析窗口，导入的外部日志被环形裁剪；② 只有完整 provider/model 才聚合，只有 provider 的错误行被丢弃 | `src/shared/constants/config.js` 的 `maxLines` 提到 5000，覆盖默认分析窗口；`logParser.js` 为仅含 provider 的行建立 `providerLevel` 桶，`analyzer.js` 以 provider 为动作目标生成供应商级建议；分析先持久化摘要再按快照清理。日志解析/分析/API 测试通过 | ✅ 代码与日志/分析测试通过；真实外部日志样本未在本轮重新端到端导入 |
| U-04 | 运行记录里的活动策略与恢复有什么用，为什么一直没内容 | ① 前端手动分析只传 `force`，从不传 `apply`；② 后端 `shouldApply` 要求总开关与动作开关同时开启，默认关闭时手动分析也永不创建动作；③ 动作服务再次拦截总开关关闭 | 前端手动分析显式 `apply:true`；`analysisRunner.js` 区分“手动显式应用”和“定时任务”：手动可绕过总开关但仍受 `autoDisable/autoReorder` 与授权范围约束，显式 `apply:false` 仍只分析；`actionsService.js` 同步放行手动 `apply:true`。动作创建后由 `/api/optimizer` 的 `actions` 返回，运行记录页“活动策略与恢复”展示到期、提前恢复、撤销；空态补充说明：手动分析只为已授权目标的建议创建临时策略，请求策略中的声明式规则保存后直接生效，不进入临时动作列表 | ✅ 代码链路与动作/面板测试通过；真实供应商 429 触发动作未端到端执行 |
| U-05 | 可达性探针也要多行多列卡片，结果直接显示在卡片上 | 原结果使用表格，信息密度和布局不符合要求 | `OptimizerClient.js` 探针结果改为 `grid-cols-1 sm:grid-cols-2 lg:grid-cols-3` 卡片；每张卡片直接显示模型 ID、状态（通过/失败/限流等）和延迟，不再需要展开详情 | ✅ 代码与诊断通过；组件测试覆盖评估流程 |
| U-06 | 适配器待选模型置灰不可达模型，并支持全选/取消全选 | 原候选列表未消费最近可达性结果，也没有批量选择 | 视觉/音频候选按最近 text 探针建立 `reachabilityByModel`；`fail/failed/error/unsupported` 标记 `unreachable`，对应 `<label>` 和 checkbox `disabled`、`opacity-50`、显示“不可达”角标与原因提示；新增“全部候选/取消全选”，批量选择只作用于可达且未禁用的候选 | ✅ 代码与诊断通过；真实不可达模型需浏览器/探针复核 |
| U-07 | 按分数生成组合应只有综合、图片、音频三个维度，目标能力只按综合分；现在仍是下拉分组 | 上一版把“分数维度”和旧 `targetCapability` 能力证据混为一谈，既破坏旧入口，也没有独立表达分数排序 | 优化器表单只保留 `composite/vision/audio` 三个分数维度，分别对应综合（text/code/tool 平均）、图片（vision）、音频（audio）；前端把 `scoreDimension` 与固定 `targetCapability:"text"` 分开提交，创建时沿用预览参数。`comboGenerator.js` 恢复旧 `targetCapability` 的证据/缺失能力语义，新增可选 `scoreDimension`：仅显式传入时按该维度聚合分排序，缺失分数退回证据等级；组合页旧调用不传 `scoreDimension`，行为与测试保持不变 | ✅ 组合生成器与 API 契约测试全部通过 |
| U-08 | 多语言切换后整组新模块没有切换 | 页面中大量 `translate()` 的 key 是中文原文，与语言包英文 key 体系不匹配；另有未包裹的中文字面量和不扫描属性的运行时限制 | `OptimizerClient.js` 的用户可见文案统一为英文语义 key 并显式 `translate()`，覆盖页签、按钮、表单、`placeholder`/`title`/`aria-label`/`description`/`hint`、通知、确认框、模板拼接和空态；后端固定错误、运行摘要、建议/动作原因、问题标题、组合选择原因和名称校验错误通过 `localizeServerMessage` 按已知中英文模板转换，保留模型 ID、数字、时间与未知 AI 自由文本。34 个 locale JSON 均写入新 key，zh-CN/zh-TW 补齐字典、动态枚举和消息模板译文。校验：315 个字面量 key 在 zh-CN/zh-TW 均无缺失、34 个 JSON 均可解析；源码剩余中文仅为注释、日志识别正则和后端消息匹配表。测试环境通过真实 zh-CN 语言包模拟翻译，面板交互断言保持中文 | ✅ 静态/字典/消息模板 key 校验与 optimizer 测试通过；无法识别的 AI 自由文本和已落库任意文本保持原文，不做机器翻译 |

### 7.1 本轮验证命令与结果

- `npx vitest run optimizer --reporter=dot`（在 `tests/` 目录）：**19 个测试文件、123 项测试全部通过**；随后新增 `scoreDimension` 排序回归，仅组合生成器即 **18 项通过**（optimizer 总数增至 124 项）。
- `node opt-key-check.mjs`（临时脚本，位于系统临时目录）：**315 个字面量 translate key，zh-CN 缺失 0、空值 0，zh-TW 缺失 0；34 个 locale JSON 合法**。另有 `SERVER_MESSAGE_RULES` 动态模板 key 已由 `opt-i18n-sync4.mjs` 同步到语言包。
- `node opt-dump-cn.mjs` 与人工复核：OptimizerClient.js 中的中文仅剩注释、日志识别正则，以及 `SERVER_MESSAGE_KEYS` / `SERVER_MESSAGE_RULES` 里用于识别后端历史消息的中文匹配表；没有未接入 `translate()` 的展示文案。
- 未执行生产构建、全量 Vitest、真实供应商探针/429/撤销端到端；这些仍按 §3.5 保留为人工验证项。

### 7.2 文档与边界同步

- `optimize-rules-tab-design.md` 已定义供应商分组、卡片摘要与两级展开；如后续调整动作或布局，需同步该文档。
- 本轮新增的 `observe` 合法动作、`scoreDimension` 可选参数、`apply:true` 手动语义和 i18n key 要求，以本节与代码为准；`configs.md` 中既有默认值未改变。
- 历史已落库的 `summary/reason` 等固定模板消息在展示时按当前语言转换；任意 AI 自由文本和未识别的历史句式仍保持原文，本轮没有迁移或重写审计记录，也没有接入外部机器翻译。

## 8. 2026-12-15 第二轮复核：6 条问题与运行证据

> 用户明确要求“核对每个环节，每次完成后自己运行查看结果，每个需求都写入文档，执行完成后依次检查”。本轮不再以“代码已改”作为完成依据，而是同时检查源码、真实 API 返回和当前源码开发服务的浏览器渲染。

用户原始需求（逐字保留）：

1. 为什么还是要跑兼容精准匹配模型？我不说去掉吗
2. 多语言配置你为什么要保存到其他模块，这个本身就是一个新模块，按理说应该单独保存
3. 自动优化进入页面后，上面的副标题没有做多语言 一直显示 Analyze rate limits, optimize routing and evaluate model strengths
4. 多语言切换有问题，切换日语后没变化，还是英语
5. 我导入了外部日志，日志界面也有日志了，为什么点分析还是没意见建议？
6. 可达性探针这里界面还是没变，还是有全量评估功能

附加要求（逐字保留）：「我要求你核对每个环节，每次完成后自己运行查看结果是否正确，每个需求都写入需求文档里面，执行完成后依次检查是否完成。不要在忽悠人了」。

### 8.1 先排除“改错运行实例”的环境问题

- 用户截图对应的是 `F:\10Router\10Router.exe` 安装版，其后端 Node 进程启动于 **2026-12-13 22:00:59**，早于本轮源码修改；安装版不会热加载 `d:\Code\me\10router` 的工作树改动。这解释了“代码已改但安装版页面不变”的相当一部分反馈。
- 为避免污染真实数据库，本轮使用临时 `DATA_DIR=%TEMP%\10router-verify-data`、端口 **3100** 启动当前源码 `npm run dev`，浏览器实际打开 `http://127.0.0.1:3100/dashboard/optimizer` 验证。安装版需要重新构建/打包并重启后才能包含这些修改，本轮没有替换或重启用户的 `F:\10Router` 安装版。

### 8.2 逐条实现、运行结果与边界

| 编号 | 问题 | 根因与修改 | 实际运行验证 | 结论 |
|---|---|---|---|---|
| V-01 | 仍在跑精确模型兼容匹配 | `settingsRepo.js` 会从旧 `models[0]` 反推 provider，`optimizerPolicy.js` 也有同样回退。现已彻底删除这两处兼容分支：手工规则只读取显式 `provider`，缺失则不匹配；不再读取具体模型数组。测试中的旧 `models:["p/a"]` 规则全部改为 `provider:"p"`，并新增“只有 models、没有 provider 时 provider 为空”的回归 | `optimizer-settings`、`optimizer-routing`、`optimizer-panel` 共 34 项定向测试通过；浏览器打开“新增手动规则 → 详情”，只剩“目标供应商 / 操作 / 强度”，没有模型列表或精确模型输入 | ✅ 源码与页面通过；旧格式规则需重新填写 provider |
| V-02 | 优化器翻译写进了其他模块全局语言包 | 上一轮把约 200 个模块 key 写入 `public/i18n/literals/*.json`。现新增 **`public/i18n/optimizer/<locale>.json`** 独立词典；`runtime.js` 分别加载全局与 optimizer 词典，`translate(text,"optimizer")` 优先模块词典、公共 key 回退全局。已从 34 个全局语言包移除 **10472 条**优化器专用副本，公共 key（Cancel/Unknown/Disabled 等）保留 | 34 个独立 locale JSON 已生成；组件使用的 363 个 key 中，356 个由模块词典覆盖，剩余 7 个为明确保留的公共 key；JSON 均可解析 | ✅ 独立保存与回退链路通过 |
| V-03 | Header 副标题始终英文 | 副标题定义在共享 `Header.js`，不在 OptimizerClient；且 Header 未订阅语言变化，`description` 是表达式，运行时文本观察器不会处理。现已让 Header 订阅 `onLocaleChange`，优化器路径使用 optimizer 命名空间翻译 | 浏览器切换日语后，副标题实际显示：`ヘルスステータス、能力の証拠、手動ルールに基づいて後続のリクエストを調整します。一時的なアクションが元のコンボ設定を書き換えることはありません。` | ✅ 浏览器通过 |
| V-04 | 切日语没变化仍是英语 | ① 上一轮日语只是把英文 key 复制进 `ja.json`，不是真翻译；② TABS 在模块顶层生成，初始化后不随语言更新；③ 部分空态/字典 key 漏收集。现生成 **320 条主文案 + 字典/消息词条的日语译文**，页签改为每次渲染调用 `translate`，并补齐动态字典与诊断文案 | 浏览器硬刷新并切到日本語后，四个页签显示 `基本設定 / リクエストポリシー / 実行記録 / モデルツール`，标题、副标题、正文、按钮均为日语；418 条日语模块词条中仅 `PDF`、`0～100` 按技术标识/数值范围保留原文 | ✅ 浏览器通过；其他非中文语言目前主要是英文回退，未声称已全部人工翻译 |
| V-05 | 外部日志可见但分析无建议 | 用用户上传的真实日志复现：216 行可导入，解析出 235 行（含开发服务自身日志）、25 个模型桶、45 次限流、23 次排队，规则器可生成 17 条建议。另发现日志 provider 与组合 uiAlias 不一致（`qoder-cn` ↔ `qdc`、`minimax-code` ↔ `mcode`）会导致建议无法命中授权组合。现新增 `providerAliases.js` / `optimizerProviderAliases.js`，**分析阶段的 allowedModels、动作展开和请求前策略**均按注册表 id/alias/uiAlias/aliases 归一化，避免建议在生成前就被精确字符串过滤；供应商级动作可作用于该 provider 下模型，动作读取按 ID 去重避免重复计分。分析统计新增 `diagnostics`（模型桶、规则建议、最终建议、范围过滤、AI 拒绝），运行记录直接展示 | **真实 API**：`POST /logs/import` 返回 `imported:216`；`POST /analyze` 返回 17 条 suggestions、`applied:17`、summary“分析 235 行日志，覆盖 25 个模型……”。浏览器运行记录展开后可见 `235 log lines · 25 model buckets · 17 suggestions` 及 qoder-cn/qdc 等建议卡片和活动策略。新增三层回归：① 候选仅 `qdc/qmodel_latest` 时，`qoder-cn/qmodel_latest` 日志仍生成建议且 `ignoredByScope=0`；② 建议展开为 qdc 授权组合 + 适配器 2 条动作；③ 已落库动作使 `qdc/qmodel_latest` 退出首选、保留 fallback，且不影响 `qoder/jmodel` | ✅ 真实样本分析与页面建议通过；未用用户真实数据库/真实组合验证，别名匹配由单元测试覆盖 |
| V-06 | 可达性探针界面仍有“全量评估” | 源码中模型工具区曾有两处全量评估开关（说明区和操作区），上一轮未删净。现已全部删除，并移除“全量评估选中模型”按钮和同名跳过提示；请求只发送用户勾选的 `models`，不再发送 `fullEvaluation`。结果区保持 `grid-cols-1 sm:grid-cols-2 lg:grid-cols-3` 卡片 | 浏览器模型工具页只剩“评估选中模型”，无全量评估复选框/文案；面板测试断言 `fullEvaluation` 为 `undefined`、旧全量控件不存在。新增测试注入 p/a=123ms、p/b=456ms 两条结果，断言三列网格有 2 张卡且模型/延迟直接可见 | ✅ 浏览器与组件测试通过；未消耗真实供应商额度发起探针 |

### 8.3 最终验证与未覆盖项

- 定向回归：`optimizer-routing`（15 项，含新增别名）、`optimizer-settings`、`optimizer-panel`（14 项，含探针卡片）合计 **34 项通过**。
- **最终全量 `npx vitest run optimizer`：19 个测试文件、128 项测试全部通过**。中途出现的别名漏导入、分析阶段精确范围过滤、旧 i18n mock、旧全量评估断言均已修正；别名动作测试还确认了 60 秒动作在时钟前进 60 秒后会到期，因此改用 300 秒验证活动状态。
- 语言校验：模块实际使用的 363 个 key 中，356 个在 zh-CN/ja 独立包存在；另外 7 个（Clear/models/Disabled/Enabled/Cancel/providers/Score）由全局公共词典提供。迁移后扫描 optimizer 之外源码，发现 31 个跨模块共用 key，已从 HEAD/模块词典恢复 846 条全局副本，避免影响其他页面。
- 生产构建曾启动，但尚未取得成功退出结果，因此**不计为构建通过**；安装版重打包、全量 Vitest、真实计费探针、真实 429 与撤销端到端也未验证。
- 安装版要看到变化，必须重新构建并替换 `F:\10Router` 的应用与后端，然后重启；仅刷新旧安装版窗口不会加载当前工作树。

### 8.4 文档同步

- 本节即本轮 6 条需求的落地记录；`plan.md` 增加链接。
- `optimize-rules-tab-design.md` §2.3、§2.5 已同步改为“只按显式 provider，不再兼容 models 反推”。
- i18n 新约定：优化器词条只写入 `public/i18n/optimizer/`，不得再批量写入其他模块的全局 literals；公共词条才放 `public/i18n/literals/`。

## 11. 2026-12-17 规则引擎改造（v1.2）

> 方案与任务拆解见 [rule-engine-v1.2.md](./rule-engine-v1.2.md)（**已废弃，历史记录**；现行计划为 [rule-engine-v1.3.md](./rule-engine-v1.3.md)）；验收条目见 `docs/验收清单.md` §7（待按 v1.3 重写）。分支 `local/optimizer-v1.8.7`。

### 11.1 已完成（commit 0，`f754c804`）

| 项 | 文件 | 结果 |
|---|---|---|
| schema v6 | `src/lib/db/schema.js` | `optimizerActions` 保留表名 + 补 27 个 camelCase 规则/生命周期列；新增 3 个索引（含活跃 `ruleKey` partial unique）；新增 6 张表 `optimizerCooldownConfig`/`optimizerUnknownSignatures`/`optimizerErrorEvents`/`optimizerRuleEvents`/`optimizerAnalysisJobs`/`optimizerRuleCandidates` |
| 迁移 011 | `src/lib/db/migrations/011-optimizer-rules.js`、`migrations/index.js` | 旧状态映射（`override→active+namespace=user`、`expired/released/undone→archived`）+ `namespace=migrated` 隔离 + `ruleKey='migrated|'||idempotencyKey`；临时内存库模拟 5 种旧状态映射验证通过 |
| 仓储兼容 | `src/lib/db/repos/optimizerRepo.js` | `listActiveOptimizerActions` 仅 candidate 且排除 `user_override`；`listOptimizerUserOverrides` 改 `namespace='user' AND status='active'`；`expireOptimizerActions` 归档 `archived(expired)`；`listOptimizerActions` 支持 `matchType` 过滤；解析 5 个新 JSON 列 |
| 动作/覆盖 | `src/lib/optimizer/actionsService.js`、`runtimeActions.js` | 新覆盖记录写 `status:'active'+namespace:'user'`；`isMatchingUserOverride` 兼容旧 `override` 与新 `active+user_override`；`release` 幂等终态补 `archived` |
| 备份恢复 | `src/lib/db/index.js` | `optimizerActions` 导入列清单补新列；导出/导入 6 张新表；旧备份无动作时归档而非过期 |
| 调度器收敛 | `src/lib/optimizer/lifecycleScheduler.js`、`expiryService.js` | `expireRules` 为唯一到期入口，`expiryService.processExpiredOptimizerActions` 改为薄包装 |

验证：`tests/unit/optimizer-db.test.js`、`optimizer-actions.test.js`、`optimizer-scheduler-timer.test.js`、`optimizer-event-identity.test.js` → 4 文件 22 项全过；改动文件 eslint 0 error；`npm run check:open-sse` PASS。全量 optimizer 相关 33 文件：282 通过 / 5 失败，失败均在既有红基线文件（account-lock-summary、api-contract、i18n-literals），与本次改动无关。

### 11.2 Phase 0 后续（2026-12-17 续做）

已完成（宿主层，未触碰 open-sse 白名单）：

| 项 | 文件 | 结果 |
|---|---|---|
| 0.3 signature 归一化 | `src/lib/optimizer/errorSignature.js` | `provider\|status\|normalizedText` 签名；剥离 UUID/时间戳/URL/req_id/epoch/时长/数字；提取 retryAfter/resetAt/accountLock 不进签名 |
| 0.4 简单匹配器 + 冲突矩阵 | `src/lib/optimizer/ruleMatcher.js` | status/bodyContains/bodyNotContains/headerContains；user > template > auto、同源 confidence/hitCount/createdAt；`resolveBestRule` 取最强不叠加；200 规则 P95 < 1ms |
| 0.5 未知签名队列仓储 | `src/lib/db/repos/unknownSignaturesRepo.js`（经 `db/index.js` 导出） | 去重计数、样本最多 5 条、分钟窗口计数、`isDequeueReady` 三路径（10min≥5 / 累计≥10 / 跨 24h 且≥20）+ 7 天过期过滤 |

| 0.6 规则引擎日志 | `src/lib/optimizer/ruleEngineLog.js`、`logParser.js` | 7 类前缀格式化/解析；`[RULE_HIT]` 每规则每分钟采样；旧 `logParser` 跳过新前缀行避免重复计数 |

测试：`tests/unit/optimizer-rule-engine.test.js`（13 项）、`tests/unit/optimizer-unknown-signatures.test.js`（3 项）、`optimizer-log-parser.test.js`（6 项）全过；eslint 0 warning。

0.0 signature 样本验证（2026-12-17）：

- 用本地真实日志 `%APPDATA%/10router/logs/app-2026-12-16.log`（9218 行 / 2839 事件）跑归一化：产出 355 个签名；
- 发现并修复：`reset after 2m 47s` 与 `44s` 签名分裂（复合时长 `2m 47s`/`1h 5m` 合并为 `<dur>`，`reset after Nm Ns` 可提取 retryAfterMs）；
- 结论：控制台日志同一失败存在 combo/auth/chat/error 多层重复行，`signature` 只应基于结构化 `errorEvent` 生成，不从控制台行派生事件，与方案一致。

Phase 1 宿主层已完成（2026-12-17）：

| 项 | 文件 | 结果 |
|---|---|---|
| 冷却策略 | `src/lib/optimizer/cooldownPolicy.js` | category 分封顶（quota 86400s 不被 900s 截断）、账号锁优先、provider+category 覆盖表读写 |
| 规则仓储 | `src/lib/optimizer/ruleRepository.js` | `upsertRule`（ruleKey 幂等 + 版本乐观锁 + 用户规则保护 + exclude 默认 pending_review）、`archiveRule`、7 天归档冷却期、TTL/分段衰减、命中计数内存累计 + `flushHitCounters`、`listActiveErrorRules` |
| 规则引擎运行时 | `src/lib/optimizer/ruleEngine.js` | 30s 快照缓存（刷新失败保留旧快照）、`evaluateErrorEvent`（归一化→匹配→cooldown 决策→未知入队→采样日志，fail-open） |
| 生命周期调度 | `src/lib/optimizer/lifecycleScheduler.js`、`src/sse/services/optimizerScheduler.js` | 到期归档（candidate + error 规则 TTL/maxTtl）、衰减、命中刷盘接入每分钟 tick |
| 测试 | `tests/unit/optimizer-rule-repository.test.js` | 8 项通过（冷却策略、覆盖配置、upsert 幂等/保护、归档冷却期、TTL/衰减、命中刷盘、evaluateErrorEvent） |

Phase 2 宿主纯逻辑已落地（2026-12-17）：

| 项 | 文件 | 结果 |
|---|---|---|
| 模板库 | `src/lib/optimizer/ruleTemplates.js` | 9 个通用模板（限流/排队/配额/授权/传输/服务端/上下文/内容安全/模型不存在），输出结构化 match 条件与动作 |
| AI 归纳校验 | `src/lib/optimizer/ruleInduction.js` | 提示词只带签名+最多 5 条样本；JSON 解析；校验枚举/置信度≥0.6/关键词必须在样本中出现/禁止 bodyRegex/禁止 exclude 类动作；auth 归一 |
| 回放验证器 | `src/lib/optimizer/replayVerifier.js` | 确定性采样（5%/max 10000）、命中<20 回退全量、排除生成签名、误伤率≤5%、命中≥3；`gradeRuleActivation` 分级启用 |
| 测试 | `tests/unit/optimizer-rule-induction.test.js` | 6 项通过 |

Phase 2.7-2.10 与 Phase 3 宿主层已落地（2026-12-17）：

| 项 | 文件 | 结果 |
|---|---|---|
| 分析模型客户端 | `src/lib/optimizer/analysisModelClient.js` | 走本机 `/api/v1/chat/completions` 内部鉴权（复用 `optimizerInternal.buildInternalHeaders`），单模型 + `fallbackOrder` 顺序降级，解析 content/usage，兼容旧 `routerModel` |
| AI 配额防抖 | `src/lib/optimizer/aiInductionQuota.js` | 每日 100 次上限（UTC 日期分桶）+ 单签名最多 3 次 + 1h 退避 |
| 分析 job/候选仓储 | `src/lib/optimizer/analysisJobRepository.js` | job 单实例防重入（running 冲突 409）、状态/统计更新、候选保存/列表/状态更新 |
| 手动冷启动 job | `src/lib/optimizer/coldStartJob.js` | 范围可选（hours/days/供应商/模型）→ 签名聚合 → 模板优先 → AI 归纳（可选）→ 回放验证（排除样本事件实例）→ 候选 `pending/rejected/cooldown_only`；限流类不产规则，连续 ≥3 天每天 ≥20 次才写 cooldown 配置 |
| 候选确认服务 | `src/lib/optimizer/ruleCandidateService.js` | `approveRuleCandidate` 确认后 `upsertRule` 入库（avoid 带 24h TTL + 6h×0.5 衰减、exclude 确认后转 active）；`rejectRuleCandidate` 驳回 |
| 回放排除修正 | `src/lib/optimizer/replayVerifier.js` | 新增 `excludeEventIds`：只排除生成候选所用的少量样本事件，不再排除整类签名 |
| 测试 | `tests/unit/optimizer-analysis-model.test.js`（3）、`optimizer-rule-induction.test.js`（7）、`optimizer-cold-start-job.test.js`（7） | 全部通过 |

Phase 3.5 / 4a API 已落地（2026-12-17）：

| 路由 | 能力 |
|---|---|
| `GET /api/optimizer/rules` | 按 status/provider/category 查规则列表 + 状态计数 |
| `POST /api/optimizer/rules` | 用户结构化创建/更新规则（namespace=user，校验条件、禁止裸正则；exclude 默认 pending_review） |
| `GET/PATCH /api/optimizer/rules/[ruleId]` | 规则详情 + 生命周期事件；手动归档（不硬删） |
| `GET/POST /api/optimizer/rules/jobs` | 创建冷启动 job（验证 hours/days，后台执行返回 202+jobId，409 防重入）；列表/按 jobId 查详情+候选 |
| `GET/POST /api/optimizer/rules/candidates` | 候选列表；按 ids 批量确认（upsertRule 入库）或驳回 |

`runColdStartJob` 新增 `background: true` 模式，后台处理不阻塞 HTTP 请求。

Phase 3.6 / 4a UI 已落地（2026-12-17）：

- 新增 `/dashboard/optimizer/rules` 页面（`RuleEngineClient.js`）：
  - 规则列表：状态筛选、provider/category/action/source/status/hitCount/误伤率/剩余 TTL/最近命中展示；展开详情查看 match/extract/decay 与生命周期事件；支持手动归档。
  - 冷启动候选：日志范围（1h~14d）、可选供应商过滤、未知签名 AI 归纳开关；启动后后台轮询 job 状态并展示统计、候选表格勾选批量确认/驳回、未覆盖签名与仅冷却校准提示。
- 优化器首页“生成策略建议”卡片增加规则引擎入口链接。
- 词典 `public/i18n/optimizer/{zh-CN,zh-TW,ja}.json` 补充新文案。

Phase 4b 测试/回放已落地（2026-12-17）：

- `src/lib/optimizer/ruleDraft.js`：用户草稿规则校验（禁止裸正则、category/action 白名单、至少一个结构化匹配条件）。
- `POST /api/optimizer/rules/test`：单行事件测试草稿/已存规则，返回命中、归一化签名与决策（含 cooldown 计算）。
- `POST /api/optimizer/rules/replay`：在最近日志（1h~14d，支持 provider/model 过滤）上回放草稿/已存规则，返回 verdict/matched/falsePositives/falsePositiveRate。
- 规则引擎页新增“新建规则 / 测试器”面板：草稿表单（高风险 exclude 需显式确认）、单行测试器、草稿/已存规则批量回放；规则行新增“批量回放”按钮与回放结果展示。
- 单测 `optimizer-rule-tester.test.js` 6 项通过。

Phase 2.11 分析模型配置 UI 已落地（2026-12-17）：

- `DEFAULT_AUTO_OPTIMIZER.analysisModel = { model, fallbackOrder, timeoutMs }`；
- `normalizeAutoOptimizer` 校验：主模型裁剪，fallbackOrder 去重/去主模型/最多 5 个，timeoutMs 0 表示默认（20s）或夹取 1000-120000；
- 优化器通用设置页“AI analysis model”绑定 `analysisModel.model`（旧 `routerModel` 兼容回退），新增“分析降级模型”和“分析请求超时（毫秒）”字段；`resolveAnalysisModelConfig` 直接读取。
- 单测补充于 `optimizer-settings.test.js`（10 项通过）。

Phase 4b 审计/审核队列已落地（2026-12-17）：

- `ruleRepository.approvePendingRule(ruleId, reason, now)`：仅 `pending_review` 可转 `active`，写入 `approved` 生命周期事件；
- `PATCH /api/optimizer/rules/[ruleId]` 支持 `status=archived`（归档/驳回）与 `status=active`（审核通过）；
- `GET /api/optimizer/rules/audit`：汇总 `totals`（规则数/各状态数量/总命中/总误伤/总误伤率）、`topHits`（高命中前 20）、`reviewQueue`（pending_review）、`unknownSignatures`（最多 100 条）；
- 规则引擎页新增“审计与审核”页签：汇总指标、待审队列通过/驳回、高命中规则表、未知签名队列表；
- 单测补充于 `optimizer-rule-repository.test.js`（9 项通过）。

Phase 4b 日志联动已落地（2026-12-17）：

- `ruleEngineLog.js` 新增纯函数 `filterRuleEngineLogs(lines, prefix)`；
- 日志查看器（`OptimizerLogView.js`）新增视图切换：路由决策 / 规则引擎 / 全部日志，以及 7 类规则前缀下拉筛选（`ERROR_EVENT/RULE_HIT/RULE_MISS/COOLDOWN_SET/ANALYZE_JOB/ANALYZE_CANDIDATE/RULE_LIFECYCLE`）；
- 规则引擎日志行按前缀差异化着色；路由摘要始终基于路由日志，不受规则视图切换影响。

Phase 2.1 未知签名定时轮询已落地（2026-12-17）：

- `unknownSignaturesRepo.recordUnknownSignatureAttempt`：累计 `aiAttemptCount`、记录 `lastAiAttemptAt`，可更新队列状态；
- `unknownSignatureWorker.runUnknownSignaturePoll`：查询 3 条出队路径命中的 collecting 记录 → 模板优先 → 未命中且满足门控（`aiAttemptCount<3`、距上次 >1h、日配额未耗尽）时调分析模型 → 校验输出 → 保存 `pending` 候选并标记签名 `resolved`；限流类只标记 `resolved` 不生成持久规则；单条失败不影响其余记录；
- `optimizerScheduler` 在定时分析开启时每 5 分钟触发一次轮询（先记时间避免失败风暴）；
- 单测 `optimizer-unknown-worker.test.js` 3 项 + `optimizer-scheduler-timer.test.js` 4 项全部通过。

Phase 4a 状态机只读视图与 traceId 时间线已落地（2026-12-17）：

- `ruleLifecycle.js`：`RULE_LIFECYCLE_STATES`、`RULE_LIFECYCLE_TRANSITIONS`、`buildRuleLifecycleView(rule, events)`（当前状态、各状态到达/已到达、到达时间、允许迁移）；
- 规则详情内展示只读状态流与允许迁移；
- `ruleRepository.listErrorEventsByTraceId(traceId, limit)`：查询 `optimizerErrorEvents`；
- `GET /api/optimizer/rules/trace?traceId=`：聚合 DB 错误事件 + 当前控制台缓冲中该 traceId 的规则引擎/原始日志行；
- 规则引擎页新增“traceId 时间线”页签：错误事件表 + 相关日志行；
- 单测 `optimizer-rule-lifecycle.test.js` 5 项通过。

Phase 1.2/1.10 请求路径接线已落地（2026-12-17，用户授权新增 3 个 open-sse 文件）：

- `open-sse/services/errorSignature.js`、`ruleMatcher.js`：纯函数实现下沉，宿主层 `src/lib/optimizer/*` 统一 re-export；
- `open-sse/services/errorRouter.js`：`evaluateRoutingError` 同步归一化→匹配→冷却/避让决策→写供应商级冷却→回调宿主；`CATEGORY_COOLDOWN_DEFAULTS`/`computeCooldownMs` 同步下沉，宿主 `cooldownPolicy.js` re-export；
- `open-sse/services/modelRateLimitCooldown.js` 新增 `recordRuleCooldown`（规则冷却写入并保留已有更长窗口，24h 上限）；
- `open-sse/services/combo.js`：失败分支与 fusion 面板调用 `evaluateRoutingError`，命中 `cooldown/avoid/exclude/excludeAll/pause` 时回退下一候选并跳过同供应商其余成员；
- 宿主 `optimizeCandidates` 注入 `ruleEngine` 运行时（活跃规则快照 + 冷却覆盖 + 异步 `handleRuleEngineOutcome` 回调）；`handleRuleEngineOutcome` 记录 RULE_HIT/RULE_MISS/ERROR_EVENT/COOLDOWN_SET 日志、命中计数、未知签名队列与 `optimizerErrorEvents` 错误事件；
- 规则创建/审核/归档 API 成功后异步刷新运行时快照；
- 白名单脚本与 `AGENTS.md`/`open-sse/AGENTS.md` 已同步为 11 个文件；新增 `optimizer-error-router.test.js` 5 项 + 仓储回调测试 1 项通过。

计划内全部任务已完成，剩用户实机验收（OPT-RE01~RE10）。

> 边界提醒：v1.2 计划里的 `open-sse/services/errorSignature.js`、`ruleMatcher.js`、`errorRouter.js` 属于白名单外新增文件，Phase 1 接入 `combo.js` 前需按 `AGENTS.md` 单独向用户申请白名单确认。

## 9. 2026-12-15 修复轮：OPT-R01～R14

> 分支 `local/optimizer-fix-r01-r14`（基于 `origin/local/optimizer-v1.8.7`）。本轮以用户可观察行为为准，不以“改了字段/文案”作为完成依据；用户实例证据未提供的条目仍保持“待验收”。

### 9.1 逐项改动

| 编号 | 用户要求 | 实现（文件） | 可观察结果 |
|---|---|---|---|
| R01 | 供应商级配置，不是一模型一条规则 | `src/lib/optimizer/historyAdvisor.js`（先按 provider 聚合指标再生成建议）、`src/lib/optimizer/analyzer.js`（`buildDeterministicSuggestions` 按 provider 聚合）、`src/lib/db/repos/settingsRepo.js`（`mergeProviderRules`）、`src/app/api/optimizer/issues/route.js`（每供应商一条 issue） | 历史建议 / 实时建议 / 生成策略弹窗 / 已保存规则都按供应商一条；运行时对该 provider 全部模型生效 |
| R09 | 删除 models 兼容 | 同上；`mergeProviderRules` 只认 `provider` | 全仓无 `rule.models` 读取或反推；旧规则保存后不再保留模型列表 |
| R13 | 别名链闭环 | `historyAdvisor.js`（`canonicalModelIdentity` 索引）、`analyzer.js`、`issues/route.js`（`canonicalProviderId`） | 日志 `qoder-cn/x` 与组合 `qdc/x` 归一到同一供应商建议与同一策略 |
| R13/R03 | 分析有建议、有记录 | `src/app/api/optimizer/issues/route.js` 改用 `getCombos()` 与 `getDataDir()/logs`；`src/lib/optimizer/analysisService.js` 增加 `providerBuckets`、`noSuggestionReason` | “生成策略”不再恒为空；运行记录显示 run id、行数、模型桶/供应商桶、建议数与无建议原因 |
| R02 | observe 有用、能看到命中证据 | `open-sse/services/optimizerPolicy.js`（返回 `ruleMatches`）、`src/sse/services/optimizerRuntime.js`（`ruleHits` 统计并暴露）、`OptimizerClient.js` | 规则卡片显示“仅观察只记录命中，不改变候选顺序”与命中次数/最近命中/命中模型 |
| R07 | 只保留综合维度、固定综合目标能力 | `OptimizerClient.js`（删除 `SCORE_DIMENSION_OPTIONS`，只读“综合”；`scoreDimension` 固定 `composite`、`targetCapability` 固定 `text`） | 页面只有综合维度；不再出现图片/音频与 tool/structured 目标能力 |
| R14 | 移除全量评估 | `src/app/api/optimizer/evaluate/route.js` 删除 `fullEvaluation` 与同名跳过；`OptimizerClient.js` 移除遗留同名提示 | 勾选的每个可达模型都实测；`excluded` 只含禁用/不可路由 |
| R05/R06 | 探针多列卡片、不可达置灰、全选 | `OptimizerClient.js` | 多列结果卡、不可达置灰、“全选候选/清空” |
| R08/R10/R11/R12 | 整模块多语言、独立词典、Header 副标题、日语生效 | `public/i18n/optimizer/{zh-CN,zh-TW,ja}.json` 补齐全部可见 key（合并后 478 条；其余语言沿用英文回退，不覆盖其全局公共词条） | Header 副标题、空态、通知、确认框、后端固定消息、规则名模板随语言切换；zh-CN/zh-TW 无英文残留，ja 无中文残留；只改 optimizer 独立词典 |

### 9.2 测试与检查（合并后实测）

- 定向：`cd tests && npx vitest run optimizer` → **19 个文件 / 129 项全部通过**。
- 全量：`cd tests && npx vitest run` → **8312 项：8189 通过 / 34 失败 / 89 跳过**；失败文件全部在 optimizer 之外（translator、oauth-cursor、windsurf、db-concurrent 等既有基线）。
- 回归闸门：`node tests/__baseline__/verify-no-regression.mjs /tmp/vitest-merged.json` → **✅ No regression（now fails=34, baseline known=36）**；config 带入的迁移水位修正与 `combo-autoswitch` 用例名还原消除了上一轮 3 项红项。
- Lint：根目录 `npx eslint .` → 全仓 434 problems（147 errors / 287 warnings，均为历史问题），**改动文件 0 条**。
- i18n key 扫描：`OptimizerClient.js` 全部 `translate()`/常量 key 在 zh-CN/zh-TW/ja 三个词典中缺失 0；zh-CN 值等于英文 key 的数量为 0；zh-TW 无「優化」残留（统一「最佳化」）；其余 31 种语言缺 41 条，按设计回退英文/公共词典。
- 测试基础设施：`tests/vitest.config.js` 改为按包名导入 `vite` 的 `transformWithEsbuild`（npm 11 将 vite 提升到 `tests/node_modules`），并把 `tests/package.json` 的 vitest 固定到 `4.0.18`（vite 8 已移除该 API）。测试断言未因此放宽。

### 9.3 仍需用户实例验证

- R01：用户库 33 条规则是否在刷新/重启后变为 9 条供应商策略。
- R02：命中统计为进程内累计，需真实请求后观察卡片数字。
- R03/R04/R13：用户真实日志、授权组合、数据库 `runs` 记录与活动动作。
- R05/R06/R07/R11/R12/R14：安装版重建后的页面交互与语言切换。

## 10. 2026-12-15 结构整改记录（已合并进 fix 主线）

> 本节记录 `trae/optimizer-config` 并入 `local/optimizer-fix-r01-r14` 后保留的结构性整改与运行证据；旧章节的 ✅ 若与本轮冲突，以本节、§9 和 `docs/验收清单.md` §6.2/§6.3 为准。

### 10.1 根因（结构性，不是单点遗漏）

1. **两套实现/错误检出**：`main` 没有优化器代码和文档，功能只在 `release/optimizer-v1.8.7`、`local/optimizer-v1.8.7`。
2. **需求被降级实现**：只给规则加了 `provider` 字段，分析器仍同时生成模型级和供应商级建议。
3. **只改 UI 没接运行时**：`optimizerRuntime` 在 `enabled=false` 时清空动作，数据库有 16 条 active 动作而 `runtime.activeActions=0`。
4. **i18n 值等于英文**：`zh-CN/zh-TW` 的副标题映射为英文；`ja` 缺少新 key，缺 key 回退英文。
5. **旧接口/旧控件残留**：`evaluate` 仍支持 `fullEvaluation` 和同名跳过；组合生成仍是分数维度下拉。

### 10.2 修复与证据

| 项 | 修复 | 证据 |
|---|---|---|
| R01 供应商维度 | `analyzer.js`/`historyAdvisor.js` 按 provider 聚合；每条建议带 `evidence.models`；`mergeProviderRules` 持久化合并 | 20127 实测 206 行日志 → 6 条供应商建议（loomy、zcode-cn、minimax-code、codebuddy-cn、codebuddy-intl、qoder-cn） |
| R02 observe | 策略返回 `ruleMatches`；运行时累计 `ruleHits`；UI 显示“路由命中 N 次 · 最近命中 …”与用途 | 中文/日语浏览器均能看到命中区；没有真实流量时显示“当前进程尚未记录到路由命中” |
| R03 日志无结果 | `stats.emptyReason` + `diagnostics.noSuggestionReason` + 解析计数；UI 展示原因 | 导入返回 200；首次分析 206 行/6 建议；再次分析 `no_buffer_lines` |
| R04 活动策略 | 去掉总开关清空动作；动作始终参与排序；补充最近结束记录 | `activeActions` 0 → 16；应用后 22 条可见 |
| R05 探针 | 单一卡片网格；删除独立结果区、`fullEvaluation`、同名跳过 | 页面无全量评估；API 只测勾选模型 |
| R06 适配器 | 不可达置灰；全选/取消全选 | 按钮已验证；本实例无视觉/音频候选，置灰待复验 |
| R07 分数维度 | 只保留综合维度；`scoreDimension` 固定 `composite`、`targetCapability` 固定 `text` | 页面只有只读“综合”，图片/音频默认模型由适配器配置负责 |
| R08 i18n | `zh-CN/zh-TW/ja` 补齐 478 条、修副标题；值等于英文回退公共词典；语言独立 cookie | 中文副标题正确；页内切日语后副标题和四个页签立即变日语 |
| R09 兼容精准匹配 | 全仓无该分支和 `models[0]` 反推 | `grep` 仅命中历史文档 |
| R10 文档 | 本节 + §9 + plan §10 + 验收清单 §6.2/§6.3 + 设计文档 + 复核文档 §7 | — |

### 10.3 合并后的测试

- `tests/unit/optimizer*`：19 个文件、129 个用例全部通过（含 runtime 去门控后的 `optimizer-runtime-restart`）。
- 全量：8189 passed / 34 known failed / 89 skipped（8312 项）。
- 回归闸门：`verify-no-regression.mjs` 返回 `✅ No regression`；迁移 006/009 的水位断言同步到实际存在的 migration 10（auto-optimizer），`combo-autoswitch` 用例名还原为基线 key。
- 合并调整的契约：供应商级建议 + `evidence.models`、移除同名跳过与 `fullEvaluation`、总开关关闭时已应用动作仍生效、`ruleHits` 命中证据、只保留综合维度、探针卡片与“已隐藏 N 个禁用项”。
- 未验证：真实供应商计费探针、真实流量下的 observe 命中、安装版重打包、其他 31 种语言。



## 11. 2026-12-15 追加六项（OPT-R25～R29）

> 同一分支 `local/optimizer-fix-r01-r14`，不 push。用户原话与代码事实见 `docs/验收清单.md` §6.4 与 `user-revalidation-2026-12-15.md` §8。

| 编号 | 用户要求 | 实现（文件） | 可观察结果 |
|---|---|---|---|
| R25 | 分数维度只保留“综合” | `OptimizerClient.js`（删 `SCORE_DIMENSION_OPTIONS` 与图片/音频按钮，只读“综合”；固定 `scoreDimension:"composite"`、`targetCapability:"text"`）、`generate/route.js`（固定综合） | 页面只有综合维度；图片/音频默认模型由适配器默认配置负责 |
| R26 | 组合生成有标准，不能全塞 | `comboGenerator.js`（`minScore`、`maxPerProvider`、`maxTotalModels` 与裁剪原因）、`settingsRepo.js`（默认值/夹取）、`generate/route.js`（传参，手动勾选不裁剪）、`OptimizerClient.js`（三个数值输入） | 默认每供应商最多 2、总数最多 16、最低分 0 不过滤；超限候选显示明确原因 |
| R27 | 一次测完所有模型 | `probes.js`（并发 worker、瞬时重试、`onProgress`）、`evaluate/route.js`（`maxModels`/`concurrency`/`retries`）、`OptimizerClient.js`（“全部探测”分批与进度） | 全部探测按批执行并显示 `进度 done/total`；单个/勾选探测保留 |
| R28 | 模型一键禁用/启用并持久化 | `OptimizerClient.js`（探针卡禁用/启用、显示/隐藏已禁用）、`analysisService.js`/`analysisRunner.js`/`issues`/`history`（建议过滤禁用模型） | 供应商详情页与优化器探针卡都可禁用/启用；禁用模型不参与探针、组合生成和建议 |
| R29 | 活动策略与恢复的用途 | 仅补说明与收敛方案，未删除 | rules 长期、供应商级、需确认；actions 自动、临时、模型级、可回滚有审计 |

### 11.1 测试与检查

- 定向：`cd tests && npx vitest run optimizer` → **19 个文件 / 134 项全部通过**。
- 全量：`cd tests && npx vitest run` → **8317 项：8194 通过 / 34 失败 / 89 跳过**；失败均为既有基线，optimizer 无新增失败。
- 回归闸门：`node tests/__baseline__/verify-no-regression.mjs /tmp/vitest-final.json` → **✅ No regression（now fails=34, baseline known=36, inventory=7476, all known）**。
- Lint：根目录 `npx eslint .` → 434 problems（147 errors / 287 warnings，均为历史问题），**本轮改动文件 0 条**。
- i18n：新增 17 个可见 key 已同步 `zh-CN/zh-TW/ja`（各 495 条）；`OptimizerClient.js` 的 `translate()` key 在三份词典缺失 0（脚本正则误报的 2 条为历史转义字符串，非新增）。
- 新增/调整断言：固定综合维度（无图片/音频按钮）、组合最低分与两级上限、探针并发/顺序/进度/瞬时重试、设置默认值与夹取。
