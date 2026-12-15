# 2026-12-15 用户复核：为什么多次修改后实际仍未变化

> 本文保存用户两轮反馈原文、运行环境证据、当前源码实测和差距清单。它是新一轮整改的入口，不沿用此前“测试通过即完成”的判定。
>
> 总验收表：`docs/验收清单.md` §6（OPT-R01～OPT-R14）。历史实现记录仍保留在 `checklists.md` §7、§8，但其中部分 ✅ 已被本文推翻或降级。

## 1. 用户原始需求（第一轮 8 条，逐字保留）

> 1.当前供应商策略，要按供应商维度来配置规则，现在还是具体规则
>
> 2.待观察这个规则，有没有用？之前说的是要1行两列显示卡片，规则显示简要规则，点击详细按钮才显示具体配置，也没有做
>
> 3.我已经导入了外部日志，现在系统日志里面也能看到日志，为什么分析结果什么都没有
>
> 4.运行记录里面的活动策略与恢复有什么用？一直都没内容
>
> 5.模型工具里面，可达性探针也要多行多列卡片，结果也是直接显示到卡片上
>
> 6.适配器待选模型，要置灰不可达的模型，然后要有全选和取消权限功能
>
> 7.按分数生成组合不是说了只有综合、图片、音频三个分数维度吗？然后目标能力只按综合的分数来，现在怎么还是下拉分组
>
> 8.多语言功能一直没适配好，切换语言后没有切换到对应语言，要整个新增的模块都要适配呀
>
> 上面的改动后需求都落地到文档中，你做了每个功能后，自己检查下，确保每个功能都实现了

## 2. 用户原始需求（第二轮 6 条，逐字保留）

> 1.为什么还是要跑兼容精准匹配模型？我不说去掉吗
>
> 2.多语言配置你为什么要保存到其他模块，这个本身就是一个新模块，按理说应该单独保存
>
> 3.自动优化进入页面后，上面的副标题没有做多语言 一直显示 Analyze rate limits, optimize routing and evaluate model strengths
>
> 4.多语言切换有问题，切换日语后没变化，还是英语
>
> 5.我导入了外部日志，日志界面也有日志了，为什么点分析还是没意见建议？
>
> 6.可达性探针这里界面还是没变，还是有全量评估功能
>
> 实际测试还是没改，你先把需求落地文档 docs/plans、docs/plans/OPT-001-auto-optimizer、docs/验收清单.md

## 3. 结论：不是文档约束，主要是验收对象和实现口径同时出了问题

### 3.1 运行实例不一致：源码服务、旧安装版、新 bundle 后端同时存在

2026-12-15 08:04～08:10 的只读进程/端口检查：

| 实例 | 证据 | 含义 |
|---|---|---|
| 桌面安装版 | `F:\10Router\10Router.exe` 主进程启动于 **2026-12-13 22:00:04**；渲染进程命令行指向 `F:\10Router\resources\app.asar` | 不会加载 `d:\Code\me\10router` 的未构建源码 |
| 安装版后端 | `node ./server.bundle.cjs`、`node ./server/main.mjs`，最初启动于 **2026-12-13 22:00:59**；2026-12-15 08:08 又出现一组新进程 | 即使重启其中一个，也要确认桌面窗口和 API 实际连接的是哪个端口/进程 |
| 桌面默认端口 | `desktop/main.js` 中 `ROUTER_PORT` 默认 **20128**；`http://127.0.0.1:20128/api/health` 返回 200，但 `/dashboard/optimizer` 返回 **404** | 20128 上的服务不是当前这份完整 dashboard 源码的有效页面入口，不能把它当作 20127 新版页面 |
| 当前源码开发服务 | `next dev --port 20127`，进程启动于 **2026-12-15 08:04:06**；`http://127.0.0.1:20127/dashboard/optimizer` 返回 200 | 只能证明当前工作树的开发实例，不代表用户桌面安装版 |

因此，“我明明改了，你刷新后还是没变”的首要原因是：**此前的浏览器验证大量在隔离 DATA_DIR、3100/20127 源码实例完成，而用户操作的是安装版或另一个后端实例。** 没有先统一“用户看的 URL、桌面壳加载地址、API 端口、DATA_DIR、构建产物”，就无法做有效验收。

> 后续任何“已完成”必须写明实例。不得再把 20127/3100 的结果直接说成用户安装版已修复。

### 3.2 实现口径也曾被错误降级：字段改了，不等于需求改了

| 需求 | 此前做法的问题 | 2026-12-15 实测事实 |
|---|---|---|
| 供应商维度 | 把 `rule.models` 改成 `rule.provider`，但历史/AI 建议仍按模型逐个生成，再用供应商卡片装起来 | 20127 当前数据库（从现有规则看是用户一直在使用的数据，但尚未直接核验进程 DATA_DIR）**33 条 rules、9 个 provider，全部 enabled=false；其中 9 条 observe**。分组计数：cbcn=7、qdc=6、loomy=6、trae-cn=4、cbai=3、qd=3、zcode-cn=2、qw=1、mcode=1。仍然是“一模型一条规则”，不是用户要的供应商级配置 |
| 按分数生成 | 把“三个分数维度”实现成下拉，并复用同一个 `targetCapability` | 当前源码仍有 `SCORE_DIMENSION_OPTIONS` 下拉；提交时 `targetCapability:"text"` 与 `scoreDimension:targetCapability` 混用，另一个预览入口又提交 `targetCapability` 当前值。没有满足“目标能力只按综合分” |
| Header 副标题 | 只修了命名空间和重渲染，没有检查该 key 的所有语言值 | `public/i18n/optimizer/zh-CN.json`、`zh-TW.json` 等仍把 `Analyze rate limits...` 映射为英文；20127 中文页面实测 banner 仍显示英文 |
| 分析与活动动作 | 用隔离库导入用户日志得到 17 条建议，就近似认定用户场景完成 | 20127 当前数据库 **runs=0**；actions 只有 **1 条 expired adapter pause**，所以“活动策略”为空与数据一致，但分析为何没有成功运行记录仍未查明 |
| 多语言 | 只验证日语页签和少量主文案，没有扫描全部可见 key，也没有验证用户实例 | 同一 Header 仍漏译；历史建议名称/原因等动态文本不能保证随语言切换 |

### 3.3 “日志里看得到”与“分析能读到”不是同一个数据源保证

- `/api/translator/console-logs` 从当前后端进程的 `consoleLogBuffer` 读取。
- `/api/optimizer/logs/import` 也是把外部文本追加到**接收该请求的后端进程**的 `consoleLogBuffer`。
- 优化器分析默认通过 `captureConsoleSnapshot` 抓当前进程快照。
- 多个 Node/Next/bundle 进程并存时，日志页、导入请求和分析请求若落到不同实例，内存缓冲并不共享。
- 即使在同一进程，分析还有最小间隔、互斥锁、DB 创建/更新失败等分支；失败本应写 failed run，但 20127 当前库 runs=0 说明需要先确认用户请求是否到达这套数据库/这个 API。

因此，下一步不能只继续改解析规则。必须在用户实际点击“立即分析”时记录：**页面 origin、请求 URL、HTTP 状态、响应体、run id、DB 路径、进程 PID、缓冲行数、是否命中锁/间隔**。没有这些证据，不能断言“分析已修复”。

## 4. 逐项验收状态（与 docs/验收清单.md §6 同步）

| 编号 | 本轮复核结论 | 下一步必须交付的可观察证据 |
|---|---|---|
| OPT-R01 | **源码不达标**：provider 字段不等于供应商聚合 | 同一 provider 只有一条策略；历史模型建议先聚合/合并或明确迁移；UI 不再出现一长串具体模型规则；保存/刷新/重启后仍为供应商级 |
| OPT-R02 | **部分实现**：observe 只跳过加减分；有两列和详情按钮，但被 R01 削弱，命中证据不可见 | 明确“观察”的用途；命中次数/最近命中可查看；默认折叠摘要，点击“详情”才显示完整字段；浏览器逐项截图 |
| OPT-R03 | **未闭环**：20127 当前库 runs=0；隔离库 17 条不能代替 | 在用户指定实例导入同一份日志并分析；展示 HTTP 响应、run、统计和 0 建议的具体原因 |
| OPT-R04 | **数据可解释但功能未验收**：唯一动作已过期 | 成功应用建议后出现活动动作、到期时间、恢复/撤销；过期后离开活动区；验证不修改组合 |
| OPT-R05 | **当前源码有实现**，安装版未确认 | 在用户实例看到多列结果卡，模型/状态/延迟直接可见 |
| OPT-R06 | **当前源码有实现**，真实页面交互未验收 | 不可达模型置灰且禁用；全选跳过不可达；取消清空；保存后选择正确 |
| OPT-R07 | **源码不达标** | 综合/图片/音频改为明确的三个选项；`targetCapability` 固定综合 text；预览请求和 API 测试证明不再按 tool/structured 分组 |
| OPT-R08 | **部分实现**：仍有漏词和动态文本 | 全模块可见 key 扫描 + 中文/日语浏览器逐页签检查，包括通知、确认框、空态、后端消息 |
| OPT-R09 | **两处 models[0] 反推已删除**，但需随 R01 再审计 | 全仓搜索无手工规则 models 兼容；旧 models 规则不命中；历史建议不再制造模型级规则 |
| OPT-R10 | **独立 optimizer 词典已建立**，共用 key 曾误删后恢复 | 其他页面多语言回归；构建验证；确认新模块新增词只进 optimizer 目录 |
| OPT-R11 | **源码不达标**：zh-CN 等仍为英文 | 补齐全部需要支持语言的实际译文；20127 与最终安装版均实测 Header |
| OPT-R12 | **日语主界面曾通过**，但未覆盖 Header 和用户实例 | 切换日语后四个页签、副标题、按钮、空态、通知立即更新；刷新保持；记录实际 URL |
| OPT-R13 | **隔离样本通过，用户实际实例未闭环** | 同 R03，并额外验证 qoder-cn/qdc 等别名在分析范围、动作展开、运行时三层一致 |
| OPT-R14 | **当前源码无全量评估控件**，用户旧实例仍可能有 | 在用户实际安装版确认无该控件；请求体只含勾选模型；如用户所说“全量评估”另有所指，需按截图进一步确认具体区域 |

## 5. 整改顺序（先消除“改了看不见”，再谈功能完成）

1. **固定验收实例**：确认用户继续使用 `F:\10Router` 还是源码 20127；记录实际 URL、端口、PID、DATA_DIR。若要验收安装版，必须先成功构建/打包并重启对应应用，不能只刷新旧窗口。
2. **先修三个已确认源码偏差**：R01 供应商聚合、R07 三维分数与综合目标、R11 Header 漏译；每项先写失败的验收断言，再改实现。
3. **打通真实分析证据链**：在用户授权的真实库只读核对设置/run/action；经用户同意后再执行导入或分析，记录完整请求与响应。若 runs 仍为 0，优先查实例/API/DB/请求是否到达，而不是继续猜解析器。
4. **逐项浏览器验收**：R02、R04、R05、R06、R08、R12、R14 在同一实例执行；写操作前说明会改设置或产生探针/费用。
5. **最后才更新完成状态**：测试、API、浏览器三者证据齐全后，将 `docs/验收清单.md` §6 对应项改为“已由用户/指定实例验收”；未验收保持待办。

## 6. 本次文档修改范围

- 新增本文：两轮原文、运行环境、实测事实、差距和整改顺序。
- 更新 `docs/验收清单.md`：新增 §6 OPT-R01～R14 和验收门槛。
- 更新 `checklists.md` 顶部：声明历史 ✅ 不等于最终用户验收。
- 更新 `plan.md`：链接到本轮复核入口。

本文只做调查与需求落地，没有修改业务代码、没有执行新的分析/探针、没有写入用户真实设置，也没有重启或替换 `F:\10Router`。

---

## 7. 2026-12-15 结构整改与逐项实测（本轮）

> **合并后口径（2026-12-15 12:2x）**：本节记录 `trae/optimizer-config` 分支当时的结构整改与 20127 实测。该分支已并入 `local/optimizer-fix-r01-r14`，其中两处按用户拍板调整：① observe 证据由 `observations/observeHits` 改为 `ruleMatches/ruleHits`（卡片显示“路由命中 N 次 · 最近命中 …”）；② R07 恢复“综合/图片/音频”三个分数维度（`targetCapability` 仍固定 `text`）。最终口径以 [checklists.md §9/§10](./checklists.md) 与 `docs/验收清单.md` §6.2/§6.3 为准。

> 本节记录本轮真正修改代码后的结果。验收实例固定为源码开发服务：`http://127.0.0.1:20127`，`DATA_DIR=/tmp/opt-data`，分支 `trae/optimizer-config`（基于 `origin/local/optimizer-v1.8.7`）。它不是用户的 `F:\10Router` 安装版，不能冒充安装版验收。

### 7.1 根因结论：不是单点遗漏，而是四个结构性问题叠加

| # | 结构性原因 | 文件证据 | 运行证据 |
|---|---|---|---|
| 1 | **两套实现/错误检出**：`main`（ee83de0）没有优化器代码和文档；功能只在 `release/optimizer-v1.8.7`、`local/optimizer-v1.8.7` | `git log`、`docs/plans/OPT-001-auto-optimizer` 仅存在于该分支 | 用户看到的页面来自另一个实例（安装版/旧 bundle/20128），源码改动不会自动进入 |
| 2 | **需求散落且被降级实现**：供应商维度只改了 `rule.provider` 字段和卡片分组，分析器仍同时生成“供应商”和“供应商/模型”两条建议 | `src/lib/optimizer/analyzer.js`（旧版按 `stats.models` 逐条生成）；`src/lib/optimizer/logParser.js:578-595` 同时产生模型桶和供应商桶 | 同一故障出现 `loomy/deepseek-...` 与 `loomy` 两条建议，转入规则后仍是“一模型一条” |
| 3 | **只改 UI 没接运行时**：`optimizerRuntime.refreshOptimizerRuntime` 在 `settings.enabled === false` 时清空动作快照，`optimizeCandidates` 又把 `actions` 传成 `[]` | `src/sse/services/optimizerRuntime.js:30-34,133`（修复前） | `GET /api/optimizer` 返回数据库 16 条 active 动作，但 `runtime.activeActions = 0`；手动分析应用的动作从不参与请求前排序 |
| 4 | **语言包“存在但值等于英文”**：`zh-CN/zh-TW` 把副标题映射为英文；`ja` 缺少本轮新增的 28 个 key，缺 key 时直接回退英文 | `public/i18n/optimizer/zh-CN.json`、`zh-TW.json`、`ja.json`；`src/i18n/runtime.js` | 中文 Header 实测英文副标题；日语页面新增模块仍显示英文 |
| 5 | **旧接口/旧控件残留**：UI 已去掉“全量评估”开关，但 `/api/optimizer/evaluate` 仍接受 `fullEvaluation` 并做同名跳过；分数维度下拉仍在 UI | `src/app/api/optimizer/evaluate/route.js:49-98`（修复前）；`OptimizerClient.js` 的 `SCORE_DIMENSION_OPTIONS` | 勾选多个同名模型只测一个；用户仍看到“分数维度”下拉 |

### 7.2 本轮结构修复（按需求）

| 需求 | 结构修复 | 文件 |
|---|---|---|
| 1 供应商维度 | 分析器先按 `canonicalModelIdentity` 聚合到 provider，再生成**每供应商一条**建议；受影响模型只作为证据；规则仍只匹配显式 provider | `src/lib/optimizer/analyzer.js`、`open-sse/services/optimizerPolicy.js` |
| 2 待观察 | 策略层返回本次命中的规则（`ruleMatches`，含 prefer/avoid/exclude/observe），运行时累计并通过 `/api/optimizer` 的 `runtime.ruleHits` 暴露；规则卡显示“路由命中 N 次 · 最近命中 …”和用途说明（合并前为 `observations/observeHits`，合并后统一为 `ruleHits`） | `open-sse/services/optimizerPolicy.js`、`src/sse/services/optimizerRuntime.js`、`OptimizerClient.js` |
| 3 导入日志无结果 | 空结果写入 `stats.emptyReason`（无缓冲行/无可解析事件/被范围过滤/未达阈值）和解析计数；运行记录直接展示原因，不再只显示空列表 | `src/lib/optimizer/analysisService.js`、`OptimizerClient.js` |
| 4 活动策略为空 | 运行时不再因总开关关闭而清空动作；已应用动作始终参与请求前排序；卡片补充用途说明和最近结束（到期/恢复/撤销）记录 | `src/sse/services/optimizerRuntime.js`、`OptimizerClient.js` |
| 5 探针卡片 | 探针与结果合并为同一卡片网格：每张卡含勾选、模型、供应商、状态、延迟；删除独立结果区、`fullEvaluation`、同名跳过；探针只对勾选模型各发一次轻量文本请求 | `OptimizerClient.js`、`src/app/api/optimizer/evaluate/route.js` |
| 6 适配器候选 | 不可达（最近 text 探针 fail/error/unsupported）候选置灰且不可勾选；批量按钮改为“全选 / 取消全选”，全选只加入可达项 | `OptimizerClient.js` |
| 7 分数维度 | 只保留综合维度：删除 `SCORE_DIMENSION_OPTIONS` 与图片/音频按钮；预览/创建固定 `targetCapability: "text"`、`scoreDimension: "composite"`；图片/音频默认模型由适配器默认配置负责 | `OptimizerClient.js`、`src/app/api/optimizer/generate/route.js` |
| 8 多语言 | 补齐 `zh-CN/zh-TW/ja` 全部 28 个新 key；修正副标题和 47/53 条英文占位；模块词典值等于英文时回退公共词典；语言仍保存在独立 cookie 模块（`/api/locale`），不写入 `autoOptimizer` | `public/i18n/optimizer/*.json`、`src/i18n/runtime.js`、`src/app/api/locale/route.js` |
| 9 兼容精准匹配 | 全仓已无 `兼容精准匹配` / `models[0]` 反推分支；本轮删除的是产生模型级语义的“模型+供应商”双建议 | `src/lib/db/repos/settingsRepo.js:60`、`open-sse/services/optimizerPolicy.js:61-79` |
| 10 文档 | 本节 + `docs/验收清单.md` §6.2 + `plan.md` §10 + `checklists.md` §9 + `optimize-rules-tab-design.md` §7 | — |

### 7.3 运行证据（20127，2026-12-15 11:2x）

1. **活动策略**：修复前 `GET /api/optimizer` → `runtime.activeActions = 0`，数据库 `actions=16 active`；修复后重启 → `activeActions=16`。
2. **导入 + 分析**：导入用户上传日志返回 `{"imported":200,...}`；`POST /api/optimizer/analyze {"force":true,"apply":true}` 返回：
   - `summary: 分析 206 行日志，覆盖 15 个模型，限流 17 次，排队/锁 6 次，额度耗尽 0 次。`
   - `diagnostics: modelBuckets 15, providerBuckets 6, parsedEvents 64, finalSuggestions 6`
   - 6 条建议全部是供应商级：`loomy`、`zcode-cn`、`minimax-code`、`codebuddy-cn`、`codebuddy-intl`、`qoder-cn`；证据含受影响模型
   - `actionResults.applied = 6`；随后 `actions=22 active`，`runtime.activeActions=22`
3. **空结果原因**：缓冲清空后再次分析 → `分析 0 行日志...`、`emptyReason=no_buffer_lines`、`cleanup.status=empty`；页面显示“当前缓冲区没有日志。请先导入外部日志或产生真实请求，再点击‘立即分析’。”
4. **浏览器（zh-CN）**：Header 副标题为“分析限流、优化路由并评估模型能力”；请求策略页出现供应商卡片 `loomy`，折叠摘要 + “详情”展开，observe 卡显示“已命中 0 次”和用途说明；运行记录显示 22 条活动策略、用途说明、供应商建议和“受影响模型”；模型工具显示探针模型卡片、状态/延迟、全选/取消全选，无分数维度下拉、无全量评估。
5. **浏览器（ja）**：页面内点击语言切换器选择“日本語”后，无需刷新即变为“自動オプティマイザー / レート制限を分析し、ルーティングを最適化してモデルの強みを評価します”，四个页签为“基本設定 / リクエストポリシー / 実行記録 / モデルツール”，cookie 变为 `locale=ja`；observe 卡显示“0 回一致”。
6. **测试**：`tests/unit/optimizer*` 19 个文件、126 个用例全部通过；新增/调整的契约：供应商级建议、移除同名跳过和 `fullEvaluation`、关闭总开关后已应用动作仍生效、探针卡片与“已隐藏 N 个禁用项”。
7. **全量回归闸门**：`npx vitest run`（685 个文件）→ 8187 passed / 33 known failed / 89 skipped；`node tests/__baseline__/verify-no-regression.mjs` 返回 `✅ No regression. (now fails=33, baseline known=36, inventory=7476, all known)`。同时把两个迁移测试的水位断言从 9 更新为实际存在的 10（auto-optimizer），并把 combo-autoswitch 中一个被改名的用例标题恢复为基线名称，避免闸门误报“用例消失”。

截图证据（同一 20127 实例）：[请求策略](./evidence/zh-CN-rules.png)、[运行记录](./evidence/zh-CN-runs.png)、[模型工具](./evidence/zh-CN-labs.png)、[日语模型工具](./evidence/ja-labs.png)、[页内切换日语](./evidence/switch-ja.png)。

### 7.4 未闭环与限制（必须如实说明）

1. **适配器置灰未在 20127 视觉复验**：当前模型目录（zcode-free/minimax-free/trae-free 等）在内置基座评分表中没有 vision/audio ≥ 50 的候选，适配器候选池为空，无法在真实页面制造“不可达候选”。实现路径为“最近 text 探针 fail/error/unsupported → disabled + opacity-50 + 不参与全选”，仍需在有视觉/音频候选的实例复验。
2. **observe 命中为 0**：本实例没有真实聊天流量经过优化器，所以“已命中 0 次”是真实值；它说明 observe 目前只记录、不改变排序。要判断某条观察规则是否有用，应在真实请求后看命中次数；长期 0 命中即可删除。该机制已可通过策略单测和运行时字段验证，但“真实流量下的命中”需用户实例验证。
3. **安装版仍未替换**：以上均为 20127 源码实例；若用户继续使用 `F:\10Router`，必须重新构建/打包并重启对应后端，否则页面仍可能是旧实现。
4. **其他 31 种语言**：本轮只补齐用户明确反馈的 `zh-CN/zh-TW/ja`；其余语言仍有历史英文占位。运行时已改为“值等于英文则回退公共词典”，但公共词典没有优化器新词条，因此这些语言仍会显示英文，需后续翻译补齐。


## 8. 2026-12-15 追加六项（OPT-R25～R29）

本轮用户在同一分支追加：分数维度只保留综合、组合生成标准、全部探测、模型禁用、活动策略用途。源码事实与实现：

| 项 | 结论与实现 | 文件 |
|---|---|---|
| 分数维度 | 用户确认图片/音频已有适配器默认模型；UI 只读“综合”，请求固定 `scoreDimension:"composite"`、`targetCapability:"text"`，`generate` 路由固定综合 | `OptimizerClient.js`、`src/app/api/optimizer/generate/route.js` |
| 组合生成标准 | 原逻辑只在 `comboGenerator.selectComboMembers` 做“每供应商代表 + 额外备用”，`decisionBudget` 默认 8 只限制额外备用；供应商数 > 8 时成员数等于供应商数，`all` 会把全部合格候选塞入。新增 `minScore`（默认 0）、`maxPerProvider`（默认 2）、`maxTotalModels`（默认 16），`generate` 路由传参，手动勾选创建不裁剪 | `src/lib/optimizer/comboGenerator.js`、`src/app/api/optimizer/generate/route.js`、`src/lib/db/repos/settingsRepo.js` |
| 全部探测 | 原 `probeMaxModelsPerRun` 默认 12，UI 一次请求最多测 12 个。新增并发 1-4（默认 1）、瞬时错误重试 0-3、`onProgress`；UI “全部探测”按每批 12 个、并发 3、重试 1 循环并显示进度，保留单个探测 | `src/lib/optimizer/probes.js`、`src/app/api/optimizer/evaluate/route.js`、`OptimizerClient.js` |
| 模型禁用 | 供应商详情页已有单模型禁用/启用与批量持久化（`/api/models/disabled`）；优化器探针卡新增逐模型禁用/启用与“显示/隐藏已禁用模型”；分析、历史建议、问题建议、组合生成、探针均过滤手动禁用模型 | `OptimizerClient.js`、`analysisService.js`、`analysisRunner.js`、`issues/route.js`、`history/route.js` |
| 活动策略用途 | 与请求策略不是重复：rules 是用户确认的长期供应商级声明；actions 是分析自动生成的临时模型级动作（带 runId/evidence/expiresAt/幂等键），到期失效、可提前恢复/撤销并写 `user_override`。本轮只补说明，保留审计与回滚，不删除 | `OptimizerClient.js`、`src/lib/optimizer/actionsService.js`、`src/sse/services/optimizerRuntime.js` |

**仍待实例验证**：只读综合维度的页面呈现、组合生成三个数值在真实候选下的入选结果、全部探测的真实并发与限流熔断、探针卡禁用/启用后刷新与重启保持、活动策略与规则页的收敛文案。
