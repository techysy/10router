# 「自动优化」评审报告逐条对账（review @ 1fe277b6 → 实测 @ 8c511d8b）

> 对象：`OPTIMIZER-REVIEW-local-optimizer-v1.8.7.md`（评审基线 `local/optimizer-v1.8.7` HEAD `1fe277b6`，2026-12-16 22:32）。
> 本文件只做两件事：把每条结论放回当前代码里核对；记录本次真正落地的修复与未采纳项的理由。
> 判定口径：**已修**（本次已改）/ **仍有效**（问题存在但本次按边界不修）/ **不采纳**（报告判断不成立或不该改）/ **由他任务覆盖**（属于并行任务的文件范围）。

## 0. 基线校正（与报告不一致的地方）

| 项 | 报告 | 实测（本次） |
|---|---|---|
| 分支 HEAD | `1fe277b6` | **`8c511d8b`**（`git ls-remote origin local/optimizer-v1.8.7`）。`1fe277b6` 是其祖先，中间还有 4 个提交：`69d6abe5`、`5db97ce8`（创建名单供应商三态全选）、`4a99fb01`、`4581c038`（模块显示名统一「智能路由」）与合并提交 `8c511d8b` |
| 起点工作区分支 | 报告在 `local/optimizer-v1.8.7` 上评审 | 本 sandbox 起点是 `trae/agent-*`（基于 `main`）；本次从 `origin/local/optimizer-v1.8.7` 新建 `trae/optimizer-review-fixes` |
| 定向测试 | 23 文件 / 168 用例，`optimizer-panel` 装载失败 | `npx vitest run unit/optimizer-*.test.js` → **26 文件 / 190 用例全绿**，仍只有 `optimizer-panel.test.js` 装载失败（正文见 §5） |
| 已含前置修复 | 组合层 `dedupeMs`、502 只认 991210/991502、`source` 三值、PREFILTER 单行摘要、供应商三态全选、「智能路由」改名 | 一致，本次未回退、未重复实现 |

以下所有「HEAD 实测」均指 `8c511d8b` + 本次改动前的代码。

## 1. P0

### P0-1 `POST /api/optimizer/logs/import` 可读任意宿主文件

| | 内容 |
|---|---|
| 报告说法 | `isSafePath` 只挡相对路径与 `..`，随后放行任意 `C:\…` / UNC 路径；无 `NODE_ENV` 判断；读入 `consoleLogBuffer` 后可经 `GET /api/translator/console-logs` 外带 |
| HEAD 实测 | 属实。`isSafePath` 只做正则白名单（Windows 盘符 / UNC），`readFile(path)` 无任何根目录约束；同模块 `DELETE /api/optimizer`（`src/app/api/optimizer/route.js:135`）有开发环境限制，本路由没有 |
| 判定 | **仍有效（P0）→ 已修** |
| 处理动作 | 重写为「先环境开关、再 realpath、再目录前缀白名单、再类型/扩展名/大小校验」：<br>① `isFileImportAllowed()`（`route.js:29`）：`OPTIMIZER_LOG_IMPORT_ALLOW_FILE=1` 放行，`=0` 拒绝，未设置时仅非 `production` 放行；生产默认 403。<br>② `resolveImportFile()`（`:67`）：拒绝非绝对路径与 `..` 片段 → `realpath`（解析符号链接）→ 比较允许根（`<dataDir>/logs` + 可选 `OPTIMIZER_LOG_IMPORT_DIR`，Windows 大小写不敏感）→ `stat().isFile()` → 真实路径扩展名白名单 `.log/.txt` → 5MB 上限。<br>③ 粘贴 `content` 通道保持可用（不受开关影响，仍有 2MB 上限）。<br>④ 拒绝用例 8 条：正常导入、相对路径、`..` 遍历、白名单外文件、非日志扩展名、目录、symlink 逃逸、生产环境默认拒绝 + 显式开关放行。 |

## 2. P1

### P1-1 账号锁→供应商冷却读错配置层级

| | 内容 |
|---|---|
| 报告说法 | `src/sse/services/auth.js` 读根层 `settings.rateLimit*`，而配置在 `settings.autoOptimizer.*`，导致面板开关/上限对直连 429 完全不生效 |
| HEAD 实测 | 属实。`auth.js:1038-1048` 逐字段读根层；`getSettings()` 返回 `mergeWithDefaults()` 产物，`DEFAULT_SETTINGS` 根层无这些键（只有 `autoOptimizer` 下有）。旧测试 `provider-cooldown-from-account-lock.test.js:117` 用扁平假 shape，把这个缺陷「测过了」 |
| 判定 | **仍有效 → 已修** |
| 处理动作 | `auth.js:1040-1050` 改为一次性取 `(await getSettings())?.autoOptimizer` 再读六个字段。测试改为喂**真实 `mergeWithDefaults` 产物**，并双向锁层级：`autoOptimizer.rateLimitCooldownEnabled=false` → 零写入；根层 `rateLimitCooldownEnabled=false` 而 `autoOptimizer` 保持默认 → 仍写入（若有人把读取改回根层，两条都会红）。 |

### P1-2 `enabled:false` 仍裁剪候选，却返回 `changed:false / reason:"disabled"`

| | 内容 |
|---|---|
| 报告说法 | `applyCooldown` 只看 `rateLimitCooldownEnabled`，从不看 `settings.enabled`；无动作无规则时构造 `{changed:false, reason:"disabled"}` 后照样裁剪 |
| HEAD 实测 | 属实（`optimizerRuntime.js:94`、`:243-246`、`:182-190`）。且下游 `changed/reason` 未被热路径消费，只是解释字段，所以修复不改变路由语义之外的行为 |
| 判定 | **仍有效 → 已修（按报告方案②，即守「总开关」语义）** |
| 处理动作 | ① `applyCooldown` 新增 `moduleEnabled = settings.enabled !== false`，`filter = enabled && moduleEnabled && authorized`（`:97`、`:106`）：总开关关闭时**不裁剪**，但 `enabled`（记录 429 到冷却表）仍由独立开关控制，保持「记录/过滤解耦」。<br>② 冷却真的减少了候选时按事实写 `changed=true`，并把 `disabled/unchanged/no_actions` 改成 `reason:"cooldown_filtered"`（`:186-193`）。<br>③ 无动作无规则时区分 `reason":"disabled"`（总开关关闭）与 `"no_actions"`（开启但没有可执行动作）。<br>④ 测试：`optimizer-runtime-ratelimit-gate.test.js` 新增两组（关闭时零裁剪 + `changed:false/disabled`；开启时 `changed:true/cooldown_filtered`）。<br>⑤ 两处旧用例改为 `enabled:true` 起跑（`optimizer-routing-fallback.test.js` 的 `settings()`、`optimizer-runtime-restart.test.js` 的两个用例），因为它们原本用 `enabled:false` 断言「冷却仍裁剪」，正是本次要推翻的契约。 |

### P1-3 `entry:<id>` 跨重启重号，旧 `user_override` 吞新建议

| | 内容 |
|---|---|
| 报告说法 | `consoleLogBuffer` 的 `nextLogId` 进程内自增，重启从 1 开始；`analyzer.js:127` 用 `entry:<id>` 做事件身份；`user_override` 永久保存 → 重启后重号命中旧覆盖 |
| HEAD 实测 | 属实。`consoleLogBuffer.js:12,71`、`analyzer.js:127-129`、`runtimeActions.js:40-57`、`actionsService.js:174-189`、`optimizerRepo.js:339-346`（另有 `LIMIT 1000`） |
| 判定 | **仍有效 → 已修（身份侧）**；`user_override` 的 TTL 与精确查询留作 P2-4 建议 |
| 处理动作 | 事件身份改为**日志行指纹**：`logParser.js:376-386` 新增 `fingerprintLine()`（两路 32 位 FNV-1a 拼 16 位十六进制，无新依赖），事件带 `entryFingerprint`（`:426`），聚合桶带 `lastEntryFingerprint`（`:522`）；`analyzer.js:132-134` 优先 `entry:<fingerprint>`，只有缺失指纹时才退回 `time:…|line:…`。<br>效果：① 同一行日志在任何进程/重启后得到同一个键（「跨重启稳定」）；② 新事件与旧 `entry:200` 不可能相等，旧覆盖不再误吞新建议；③ 不触碰 `optimizerRepo.js`，避免与并行任务争用文件。<br>测试：新增 `optimizer-event-identity.test.js`（同内容不同进程 ID 同键、不同行不同键、旧式 `entry:200` 覆盖不命中、同事件覆盖仍命中、同供应商不同事件互不连带）。 |

### P1-4 `/api/optimizer/issues` 证据合并条件写反

| | 内容 |
|---|---|
| 报告说法 | `current !== providerIssues.get(provider)`：首次插入即真 → 首条自我翻倍；第二条起为假 → 完全不合并 |
| HEAD 实测 | 属实（`issues/route.js:131`）。`mergeCount` 还错误地从顶层 `current[key]` 取值而不是 `current.metrics[key]` |
| 判定 | **仍有效 → 已修** |
| 处理动作 | `issues/route.js:109-134` 改为 `const existing = providerIssues.get(provider)`，`if (existing)` 才合并；`mergeCount` 改读 `current.metrics?.[key]`；合并后按两条建议重算 `defaultAction`（`rateLimit` 优先）与 `defaultCooldownSeconds`（取两者较大值）。<br>测试：新增 `optimizer-issues-merge.test.js`（两条建议 → 计数相加 2+3=5 且只输出 1 个 issue、模型证据并集；单条建议保持真实值；实时冷却覆盖后仍保留合并证据）。 |

### P1-5 `historyAdvisor` 同步读日志阻塞事件循环

| | 内容 |
|---|---|
| 报告说法 | `fs.readdirSync:416` + 循环 `fs.readFileSync:437`，14 天无上限，与全部 LLM 转发共用事件循环 |
| HEAD 实测 | 属实，且 `history`、`issues` 两个路由都直接调用 |
| 判定 | **仍有效 → 已修（异步 + 限量）**；worker_threads 与结果缓存未做 |
| 处理动作 | `historyAdvisor.js`：`node:fs` → `node:fs/promises`；`readdirSync` → `await fs.readdir`（`:444`）；新增 `readLogFileBounded()`（`:405`，单文件 5MB 上限，超限只读开头，可用 `maxBytesPerFile` 收紧）；每天解析后 `await yieldToEventLoop()`（`:479`）让出主线程。<br>输出语义不变：不新增/不删除任何返回字段，`summary`、`recommendations`、`totalLines` 口径与纯函数一致。<br>测试：`optimizer-history-advisor.test.js` 新增 3 条（异步扫描结果与「parse 后交给 `buildHistoryStrategy`」深度相等、`maxBytesPerFile=2KB` 时只读部分行、目录不存在返回空报告）。 |

### P1-6 单模型直连只记录冷却、不消费冷却

| | 内容 |
|---|---|
| 报告说法 | `chat.js:314` 直连直接 `handleSingleModelChat`，不经过 `optimizeCandidates`；冷却表对直连只增不减 |
| HEAD 实测 | 属实（`chat.js:280-314`；组合/适配器路径才调 `optimizeCandidates`；`auth.js:1030` 负责记录） |
| 判定 | **报告判断正确，但这是设计结果，不改运行时行为** |
| 处理动作 | 仅在本文件写明结论与建议（见 §4 决策点 D1）。理由：直连只有一个候选，`inspectModelRateLimits([model])` 的非兜底结果是空列表，等于把「用户点名的模型」直接改成 429 快速失败；这与「冷却只作用于组合/适配器候选裁剪」的既有契约、以及 `optimizer-runtime-ratelimit-gate.test.js:152-164` 的断言一致。若产品要改，应作为独立需求（含 UI 文案与 429 语义讨论），不适合随本次安全/一致性修复一起改。 |

### P1-7 「能力评估」只有 text 一维

| | 内容 |
|---|---|
| 报告说法 | `PROBE_CAPABILITIES=["text"]`，`code/tool/vision` 分支不可达；文档与面板暗示多维能力评估 |
| HEAD 实测 | 属实（`probes.js:4`、`:118`，消费方 `evaluate/route.js:49`） |
| 判定 | **仍有效 → 本次只改表述（不新增三维探针）** |
| 处理动作 | ① `probes.js:3-6` 注释明确「只启用 text，其余分支保留但白名单不可达」；② `docs/plans/OPT-001-auto-optimizer/configs.md` 新增探针现状说明，并删掉已无代码引用的 `comboMinScore` 行；③ `plan.md` 的文件表、OPT-09 验收行、风险行改为「text 单维证据 / 多维未启用」。<br>**面板文案本次不动**：它位于 `OptimizerClient.js` 的评估区块，已被并行的「评估服务端任务化」任务占用（见 §4 决策点 D2）。 |

### P1-8 zh-TW / ja 各缺 20 条词条

| | 内容 |
|---|---|
| 报告说法 | zh-CN 636 键，zh-TW/ja 各 616，缺 20 条且公共词典无回退 |
| HEAD 实测 | 仍成立，但计数已变：zh-CN **641**、zh-TW/ja 各 **621**，两边各缺 **20** 条，且 `public/i18n/literals/{zh-TW,ja}.json` 也无这 20 条（如 `Console Logs`、`Clear All`、`Clear all provider policies?…`） |
| 判定 | **由他任务覆盖（i18n 归位）** |
| 处理动作 | 未改动 `public/i18n/**`（按边界），也未加键集一致性测试（测试一旦落地就会因该任务尚未完成而常红）。建议由 i18n 任务补齐后，再加「zh-TW/ja 覆盖 zh-CN 键集」的断言。 |

## 3. P2 逐条

| # | 报告说法 | HEAD 实测 | 判定 | 处理 |
|---|---|---|---|---|
| P2-1 | 流量健康分是死代码 | `optimizerRuntime.js:66` 恒 `traffic:{}` → `optimizerPolicy.js` 的 `healthPenalty` 恒 0 | 仍有效 | **不修**：接入 `usageHistory` 聚合会改刷新链路与策略排序，属于功能扩展；本次只记录 |
| P2-2 | 探针熔断计数跨 worker 共享；`cursor` 越过未探测模型不入 `skipped` | `probes.js:124,177,217` 属实 | 仍有效 | **不修**：并发>1 时才出现，改法与「顺序/进度回调」耦合，风险高于收益 |
| P2-3 | 设置 PATCH 无乐观并发 | `api/optimizer/route.js:114-127` 无 `expectedUpdatedAt`，与 `generate/route.js` 标准不一致 | 仍有效 | **不修**：需要前端提交版本号，跨前端改动；建议单独立项 |
| P2-4 | 用户覆盖永久累积 / `LIMIT 1000` 截断 | `actionsService.js:174-189`（`expiresAt:null`）、`optimizerRepo.js:343` | 仍有效（P1-3 的次要半） | **不修**：需改 `optimizerRepo.js`，与并行任务有文件争用风险；P1-3 已在身份侧消除「误吞」根因 |
| P2-5 | 清理 run 留孤儿动作 | `optimizerRepo.js:166-185` 只删 runs | 仍有效 | **不修**：同一文件争用 + 审计语义需要产品决定（删除还是标 `run_removed`） |
| P2-6 | 环境变量关调度器会连带关掉快照加载 | `optimizerScheduler.js:63` 早退在 `:85` 的 `refreshOptimizerRuntime` 之前 | 仍有效 | **已修**：把启动期 `refreshOptimizerRuntime({force:true})` 提到早退之前（`:65`）。测试：`optimizer-scheduler-timer.test.js` 新增「关定时器时仍刷新快照」 |
| P2-7 | `lastAnalysisAt` 仅内存 → 每次重启立即分析 | `optimizerScheduler.js:9,42` | 仍有效 | **不修**：落库需改调度状态与 DB（还用 run 表取 max），超出本次最小侵入 |
| P2-8 | 引擎层硬编码评分常数 | `optimizerPolicy.js` 评分常数、`modelRateLimitCooldown.js:174` 等 | 仍有效 | **不修**：抽 `open-sse/config/optimizerConstants.js` 会同时改策略与测试，属于引擎层重构 |
| P2-9 | 跑一次分析会清空控制台日志页 | `analysisService.js:174-183` → `logSnapshot.js` → `consoleLogBuffer.removeConsoleLogEntries` | 仍有效 | **不修**：这是「先存后清」的既有设计，改默认行为需要产品确认；只建议在 UI 明确告警 |
| P2-10 | 面板测试无法装载 | `optimizer-panel.test.js` 仍 0 用例：`@emoji-mart/data` JSON import attribute | 仍有效（**基线问题**） | **不修**：需要 vitest/vite 侧处理 JSON 导入属性或拆组件，且 `OptimizerClient.js` 正在被并行任务修改 |
| P2-11 | 文档/注释漂移 | `prefilterTrace.js:3` 声称有不存在的 `/api/optimizer/prefilter-trace`；`configs.md` 缺 `excludeAll/rateLimit`、仍列 `comboMinScore`；`plan.md` 多维探针表述 | 仍有效 | **部分已修**：`prefilterTrace.js` 注释改为「无对外路由」；`configs.md` 规则 action 补到 6 种、删除 `comboMinScore` 行、新增探针现状说明；`plan.md` 三处探针表述改为 text 单维。<br>**未修**：`plan.md:170-174`、`docs/验收清单.md:303` 的测试文件/用例计数会随每次提交漂移，建议改为「以 `npx vitest run unit/optimizer-*.test.js` 实测为准」而不是写死数字 |
| P2-12 | 分析与评估锁不互斥 | `analysisRunner.js:10`、`evaluate/route.js:11-19` 各自一把锁 | 仍有效 | **不修**：共用一把「优化器重活」锁属于产品策略，且 `evaluate/route.js` 正被并行任务改写 |

## 4. 需要用户决策的点

- **D1（P1-6）直连请求要不要消费冷却？**
  现状：冷却只裁剪组合/适配器候选，直连照常打上游并继续 429。
  选项 A（保持现状）：面板文案明确「冷却仅作用于组合与适配器」，直连仍记录（用于解释与后续组合跳过的时序）。
  选项 B（改行为）：`handleSingleModelChat` 入口 `inspectModelRateLimits([model])`，全冷却且 `allowAllCoolingFallback=false` 时直接返回 429 且零上游调用。
  本次未改，理由是 A 是既有契约且 B 会把「用户点名的模型」变成静默快速失败。
- **D2（P1-7）面板能力文案**：评估区块（探针卡片、`All capabilities` 过滤、`verified` 说明）位于 `OptimizerClient.js` 评估区块，已由「评估服务端任务化」任务占用。本次只改了 `probes.js` 注释与两份文档；面板文案请在该任务里一并改为「text 单维可用性探针」并标注 code/tool/vision 未启用。
- **D3（P1-2）产品口径固化**：本次按「总开关关闭 → 不裁剪候选、只记录」实现（报告方案②）。若希望冷却成为完全独立的基础设施（关闭总开关也裁剪），需要显式给 `rateLimitCooldownEnabled` 单独的 UI 说明并把 `reason` 改成 `cooldown_only` —— 请确认选哪一条。
- **D4（P1-3）旧覆盖记录**：新身份格式为 `entry:<16 位十六进制>`，旧记录 `entry:<数字>` 从此永远不命中（这正是「不误吞」的效果）。若希望同时清理历史 `user_override` 行，需要一次性的 DB 清理，本次未做（避免动 `optimizerRepo.js`）。

## 5. 本次改动清单（文件 / 行号）

| 修复 | 文件 | 位置 |
|---|---|---|
| P0-1 | `src/app/api/optimizer/logs/import/route.js` | 头注释 `:1-6`；常量 `:16-24`；`isFileImportAllowed` `:29-35`；`allowedRoots` `:38-44`；`isInside` `:47-54`；`hasUnsafeSegments/hasAllowedExtension` `:57-63`；`resolveImportFile` `:67-109`；`POST` 环境开关 `:140-147` |
| P1-1 | `src/sse/services/auth.js` | `recordProviderCooldown` 读 `autoOptimizer` `:1040-1050` |
| P1-2 | `src/sse/services/optimizerRuntime.js` | `moduleEnabled`/`filter` `:96-107`；`changed/reason` `:186-194`；passthrough `reason` `:252-259` |
| P1-3 | `src/lib/optimizer/logParser.js`、`src/lib/optimizer/analyzer.js` | `fingerprintLine` `logParser.js:376-386`；`entryFingerprint` `:426`；`lastEntryFingerprint` `:522`；`analyzer.js:84`、`:104`、`:132-134` |
| P1-4 | `src/app/api/optimizer/issues/route.js` | `existing` 判定与合并 `:109-160` |
| P1-5 | `src/lib/optimizer/historyAdvisor.js` | `node:fs/promises` `:2`；上限常量 `:10`；`readLogFileBounded` `:405-418`；`yieldToEventLoop` `:422-426`；`readdir` `:444`；限量读取 `:463-467`；让出循环 `:479` |
| P1-7 | `src/lib/optimizer/probes.js`、`docs/plans/OPT-001-auto-optimizer/{plan.md,configs.md}` | `probes.js:3-6`；`configs.md` 探针说明 + 删除 `comboMinScore` + action 枚举补全；`plan.md:49,109,137` |
| P2-6 | `src/sse/services/optimizerScheduler.js` | 启动期刷新提前到环境变量早退之前 `:62-67` |
| P2-11 | `open-sse/services/prefilterTrace.js` | 头注释 `:3-4` 不再声称存在 `/api/optimizer/prefilter-trace` |

测试改动：

| 文件 | 变更 |
|---|---|
| `tests/unit/optimizer-log-import-path.test.js` | 新增 8 条（P0-1） |
| `tests/unit/provider-cooldown-from-account-lock.test.js` | 改为真实 `mergeWithDefaults` 产物 + 2 条层级锁定（共 13 条） |
| `tests/unit/optimizer-runtime-ratelimit-gate.test.js` | 新增 2 条（P1-2），并调整 2 条既有用例起点 |
| `tests/unit/optimizer-event-identity.test.js` | 新增 5 条（P1-3） |
| `tests/unit/optimizer-issues-merge.test.js` | 新增 3 条（P1-4） |
| `tests/unit/optimizer-history-advisor.test.js` | 新增 3 条异步/限量扫描（共 10 条） |
| `tests/unit/optimizer-scheduler-timer.test.js` | 新增 1 条（P2-6，共 4 条） |
| `tests/unit/optimizer-routing-fallback.test.js`、`optimizer-runtime-restart.test.js` | 3 个用例改为 `enabled:true`，与新总开关语义一致 |

验证结果：

```
npx vitest run unit/optimizer-*.test.js
Test Files  1 failed | 25 passed (26)
     Tests  190 passed (190)
```

唯一失败仍是 `unit/optimizer-panel.test.js` 的**装载失败（0 用例）**：
`TypeError: Module ".../@emoji-mart/data/sets/15/native.json" needs an import attribute of "type: json"`。
该文件不在 `tests/__baseline__/known-fails.txt` 内，改动前后现象一致（`1fe277b6` 时代即为 1 failed / 22 passed / 168 tests），属于**基线问题，不计入本次回归**。

另外顺带跑的相邻套件（`unit/*combo*.test.js`、`unit/*cooldown*.test.js`、`unit/*prefilter*.test.js`、`provider-cooldown-from-account-lock`）：28 文件 / 332 用例全绿。

## 6. 本次明确没做

- 未改 `public/i18n/**`（含 `literals`）与面板 i18n 词条（P1-8 / D2）。
- 未改 `src/app/api/optimizer/evaluate/**`、评估持久化与 `OptimizerClient.js` 评估区块。
- 未改 `src/lib/db/repos/optimizerRepo.js`（P2-4 / P2-5 因此留作建议）。
- 未改官方日志模块、路由表/API 契约/设置键，未做无关重构。
- 未运行全量 `vitest`、未做 `next build`、未启动服务或调用真实供应商。
