# 「自动优化」评审报告逐条对账（review @ 1fe277b6 → 实测 @ 8c511d8b）

> 对象：`OPTIMIZER-REVIEW-local-optimizer-v1.8.7.md`（评审基线 `local/optimizer-v1.8.7` HEAD `1fe277b6`，2026-12-16 22:32）。
> 本文件只做两件事：把每条结论放回当前代码里核对；记录本次真正落地的修复与未采纳项的理由。
> 判定口径：**已修**（本次已改）/ **仍有效**（问题存在但本次按边界不修）/ **不采纳**（报告判断不成立或不该改）/ **由他任务覆盖**（属于并行任务的文件范围）。

## 0. 基线校正（与报告不一致的地方）

| 项 | 报告 | 实测（本次） |
|---|---|---|
| 分支 HEAD | `1fe277b6` | 评审基线 **`8c511d8b`**（`git ls-remote origin local/optimizer-v1.8.7`）。`1fe277b6` 是其祖先，中间还有 4 个提交：`69d6abe5`、`5db97ce8`（创建名单供应商三态全选）、`4a99fb01`、`4581c038`（模块显示名统一「智能路由」）与合并提交 `8c511d8b` |
| 最新 origin HEAD（对账时） | — | **`79f67415`**：`a5eb1918`（本分支修复经 `origin/trae/optimizer-review-fixes` 合入）之上再合并 `merge/optimizer-evaluate-task`（`8524fad9` = `a5eb1918` + `e219c4a3`）。本文件 §5/§7 的「已合入」结论以此为准；代码行号仍以 `8c511d8b` 为准，因为本文件涉及的 10 个代码文件在 `79f67415` 上逐字节未变 |
| 起点工作区分支 | 报告在 `local/optimizer-v1.8.7` 上评审 | 本 sandbox 起点是 `trae/agent-*`（基于 `main`）；修复分支 `trae/optimizer-review-fixes` 从 `8c511d8b` 切出，文档同步分支 `trae/optimizer-review-triage-sync` 从 `79f67415` 切出 |
| 定向测试 | 23 文件 / 168 用例，`optimizer-panel` 装载失败 | `npx vitest run unit/optimizer-*.test.js`（在 `8c511d8b` + 本次修复后实测）→ **25 个文件通过、1 个装载失败（0 用例），190 个用例全过**；唯一失败仍是 `optimizer-panel.test.js` 的装载失败（正文见 §5）。评估任务合入后该计数会再变，见 §7 |
| 已含前置修复 | 组合层 `dedupeMs`、502 只认 991210/991502、`source` 三值、PREFILTER 单行摘要、供应商三态全选、「智能路由」改名 | 一致，本次未回退、未重复实现 |

**为什么以 `8c511d8b` 为准、而不是报告里的 `1fe277b6`：**

1. 任务要求「origin 的该分支 HEAD 若已新于 `1fe277b6`，以最新 HEAD 为准并在结果里注明」，对账时 `git ls-remote` 实测 `refs/heads/local/optimizer-v1.8.7 = 8c511d8b`。
2. 两者之间的差异**不覆盖报告涉及的任何 P0/P1 代码路径**。`git diff --name-only 1fe277b6 8c511d8b` 的非二进制文件只有 7 个：
   `public/i18n/optimizer/{ja,zh-CN,zh-TW}.json`、`src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js`、`src/shared/components/{Header,Sidebar}.js`、`tests/unit/optimizer-panel.test.js`。
   即只含「显示名统一智能路由」「供应商三态全选」「i18n 词条」「面板测试补充」，没有改动 `auth.js`、`optimizerRuntime.js`、`logParser.js`、`analyzer.js`、`issues/route.js`、`logs/import/route.js`、`historyAdvisor.js`、`probes.js`。
3. 因此报告对 P0/P1/P2 的结论在 `8c511d8b` 上**逐条仍然成立**（本文件每条都重新核对过代码，未直接采信报告）。当时需要更新的计数只有测试与 i18n 两项；i18n 在后续提交里又变化，已按 `79f67415` 重新统计（见 P1-8）。
4. 修复分支 `trae/optimizer-review-fixes` 从 `8c511d8b` 切出，增量 patch 也以它为基线；该修复已通过 `a5eb1918` 合入主线，**patch 无需再应用**（见 §7）。

以下所有「HEAD 实测」均指 `8c511d8b` + 本次改动前的代码；`79f67415` 上同样内容（已逐文件 diff 确认）。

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
| 处理动作 | ① `applyCooldown` 新增 `moduleEnabled = settings.enabled !== false`，`filter = enabled && moduleEnabled && authorized`（`:97`、`:106`）：总开关关闭时**不裁剪**，但 `enabled`（记录 429 到冷却表）仍由独立开关控制，保持「记录/过滤解耦」。<br>② 冷却真的减少了候选时按事实写 `changed=true`，并把 `disabled/unchanged/no_actions` 改成 `reason:"cooldown_filtered"`（`:186-193`）。<br>③ 无动作无规则时区分 `reason":"disabled"`（总开关关闭）与 `"no_actions"`（开启但没有可执行动作）。<br>④ 测试：`optimizer-runtime-ratelimit-gate.test.js` 新增两组（关闭时零裁剪 + `changed:false/disabled`；开启时 `changed:true/cooldown_filtered`）。<br>⑤ 两处旧用例改为 `enabled:true` 起跑（`optimizer-routing-fallback.test.js` 的 `settings()`、`optimizer-runtime-restart.test.js` 的两个用例），因为它们原本用 `enabled:false` 断言「冷却仍裁剪」，正是本次要推翻的契约。<br>**当前口径 / 待决策**：已落地的是「总开关关闭 → 冷却只记录、候选原样返回」；是否改成「冷却完全独立于总开关（关闭也裁剪，`reason:"cooldown_only"`）」需产品拍板，见 §4 **D3**。在 D3 决定前，面板不要承诺「关闭总开关也会跳过冷却供应商」。 |

### P1-3 `entry:<id>` 跨重启重号，旧 `user_override` 吞新建议

| | 内容 |
|---|---|
| 报告说法 | `consoleLogBuffer` 的 `nextLogId` 进程内自增，重启从 1 开始；`analyzer.js:127` 用 `entry:<id>` 做事件身份；`user_override` 永久保存 → 重启后重号命中旧覆盖 |
| HEAD 实测 | 属实。`consoleLogBuffer.js:12,71`、`analyzer.js:127-129`、`runtimeActions.js:40-57`、`actionsService.js:174-189`、`optimizerRepo.js:339-346`（另有 `LIMIT 1000`） |
| 判定 | **仍有效 → 已修（身份侧）**；`user_override` 的 TTL 与精确查询留作 P2-4 建议 |
| 处理动作 | 事件身份改为**日志行指纹**：`logParser.js:376-386` 新增 `fingerprintLine()`（两路 32 位 FNV-1a 拼 16 位十六进制，无新依赖），事件带 `entryFingerprint`（`:426`），聚合桶带 `lastEntryFingerprint`（`:522`）；`analyzer.js:132-134` 优先 `entry:<fingerprint>`，只有缺失指纹时才退回 `time:…|line:…`。<br>效果：① 同一行日志在任何进程/重启后得到同一个键（「跨重启稳定」）；② 新事件与旧 `entry:200` 不可能相等，旧覆盖不再误吞新建议；③ 不触碰 `optimizerRepo.js`，避免与并行任务争用文件。<br>测试：新增 `optimizer-event-identity.test.js`（同内容不同进程 ID 同键、不同行不同键、旧式 `entry:200` 覆盖不命中、同事件覆盖仍命中、同供应商不同事件互不连带）。<br>**当前口径 / 待决策**：已落地「新身份不命中旧覆盖」，但历史 `user_override` 行仍然永久留在表里、且读取上限 1000（P2-4）。是否做一次性清理 / 加 TTL 需动 `optimizerRepo.js`，与并行分支有文件争用风险，见 §4 **D4**。 |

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
| 处理动作 | ① `probes.js:3-6` 注释明确「只启用 text，其余分支保留但白名单不可达」；② `docs/plans/OPT-001-auto-optimizer/configs.md` 新增探针现状说明，并删掉已无代码引用的 `comboMinScore` 行；③ `plan.md` 的文件表、OPT-09 验收行、风险行改为「text 单维证据 / 多维未启用」。<br>**面板文案本次不动**：它位于 `OptimizerClient.js` 的评估区块。评估服务端任务化分支已合入（`8524fad9` → `79f67415`），该区块现已无在途分支，D2 已解锁，可直接排期（见 §4 D2 / §7）。 |

### P1-8 zh-TW / ja 词条缺口

| | 内容 |
|---|---|
| 报告说法 | zh-CN 636 键，zh-TW/ja 各 616，缺 20 条且公共词典无回退 |
| HEAD 实测（评审基线 `8c511d8b`） | 仍成立，计数已变：zh-CN **641**、zh-TW/ja 各 **621**，两边各缺 **20** 条，`literals` 也无这 20 条 |
| HEAD 实测（最新 `79f67415`，i18n 归位 `dad0c19c` 之后） | **缺口没有关闭，反而扩大到 37 条**：zh-CN **661**、zh-TW/ja 各 **624**，两边各缺 **37**；`public/i18n/literals/` 按归位方案缩减（zh-TW 1414→1336、ja 353→275 键），这 37 条里 **zh-TW 有 35 条、ja 有 37 条完全没有回退**（zh-TW 仅 `Quota`、`skipped` 能在 `literals` 命中），实际仍显示英文 |
| 判定 | **仍有效 / 未关闭**。i18n 归位任务（`dad0c19c refactor(i18n): 优化器文案归位到 optimizer 词典`，已是 `79f67415` 的祖先）完成的是「把词条从 `literals` 搬进 `optimizer` 词典」，**不是**补齐 zh-TW/ja 译文；两个语言的键集合仍落后于 zh-CN |
| 缺哪些键（zh-TW / ja 共同缺的 37 条） | 日志区：`Console Logs`、`Logs`、`Which log time range to analyze`、`Last 1 hour`、`Last 2 hours`、`Last 4 hours`、`Last 8 hours`、`Last 12 hours`、`Clear All`、`Clear all`、`Clear all provider policies`、`Clear all provider policies? This clears the draft only; changes take effect after saving.`、`Provider policies cleared`；屏蔽供应商：`Shield Provider`、`Shield providers from adapter defaults and score combos`、`Select providers to shield globally; shielded providers are hidden from reachability probe, adapter defaults, and score-based combo generation. Takes effect after saving.`、`{count} shielded`；组合工具：`Combo Tools`、`Manual sort order`、`Manual sort order (display only)`、`Providers are ordered by quota total; a blank manual order falls back to score. The manual order only affects the preview display.`、`Provider quota total from the quota tracker`、`Quota`、`Nothing to test`、`No unreachable models to test`、`Test unreachable models`、`Generation Logs`、`No logs yet. Generate a combo preview in Combo Tools to see the decision log.`、`Chinese logs for the latest combo previews: tier filter, shielded providers, pre-filter exclusions, and the final selected models.`、`Testing…`、`skipped`；评估任务化新增：`Interrupted`、`Continue unfinished models`、`Current model: {model}`、`Evaluation task started`、`Evaluation interrupted: {done}/{total}; {count} remaining`、`Continued from:` |
| 处理动作 | 本次仍不改 `public/i18n/**`（属 i18n 任务范围），也不加键集一致性断言（现状必红）。**建议**：i18n 任务按上表补齐 37 条 → 再加「zh-TW/ja 覆盖 zh-CN 键集」的测试；若短期补不完，至少让缺失键显式回退到 zh-CN（而不是英文原文）。 |

## 3. P2 逐条

未落地项的「处理」一列都写明**改法代价 / 波及文件 / 为什么本次不做**，而不是只写「不修」。统一约束：本次只做「安全 + 用户改了要生效 + 可测且局部」的修复，凡需改 `optimizerRepo.js`、`OptimizerClient.js` 评估区块、引擎层常量或引入新 DB 字段的，一律留作建议。

| # | 报告说法 | HEAD 实测 | 判定 | 处理（为什么不改） |
|---|---|---|---|---|
| P2-1 | 流量健康分是死代码 | `optimizerRuntime.js:66` 恒 `traffic:{}` → `optimizerPolicy.js` 的 `healthPenalty` 恒 0 | 仍有效 | **不修**：要让它有意义必须把 `usageHistory` 聚合接进 `refreshOptimizerRuntime`（新增一次 DB 读取 + 快照字段 + 面板维度），否则删掉 `healthPenalty` 又会改策略打分与既有断言。两条路都不是「局部可测」，且当前 `healthPenalty` 恒 0 等同于「不生效但也不误判」，无正确性风险 |
| P2-2 | 探针熔断计数跨 worker 共享；`cursor` 越过未探测模型不入 `skipped` | `probes.js:124`（`consecutiveRateLimits` 在 `probeModel` 外）、`:177-179`、`:217-218`（`cursor` 已越过未完成模型） | 仍有效 | **不修**：默认 `probeConcurrency=1`（面板「全部探测」才显式传 3），串行下两处语义都正确；改成「每 worker 局部计数 + 全局阈值 + 按未产出结果计算 skipped」会同时改动 `onProgress/onBatchBoundary` 回调时序和 6 条既有探针断言，属于行为重写，收益只在并发>1 时体现 |
| P2-3 | 设置 PATCH 无乐观并发 | `api/optimizer/route.js:114-127` 无 `expectedUpdatedAt`；同模块 `generate/route.js:143-145` 已有 409 保护 | 仍有效 | **不修**：服务端加版本条件只需几行，但必须同时让面板 PATCH 回传版本并处理 409（`OptimizerClient.js` 配置 Tab），否则「服务端拒绝、前端不重试」会变成新的保存失败。评估任务合入后该前端已无在途分支，可独立排期 |
| P2-4 | 用户覆盖永久累积 / `LIMIT 1000` 截断 | `actionsService.js:174-189`（`expiresAt:null`）、`optimizerRepo.js:343`（`LIMIT 1000`） | 仍有效（P1-3 的次要半） | **不修（已解锁，可排期）**：TTL 与按 `model+eventKey` 精确查询都要改 `optimizerRepo.js`；评估持久化分支已合入，该文件已无在途修改，**不再有争用风险**。当前超 1000 条才失效、无证据达到；P1-3 已在身份侧消除「误吞新建议」这一用户可见后果，TTL 属独立改进 |
| P2-5 | 清理 run 留孤儿动作 | `optimizerRepo.js:166-185` 只删 `optimizerRuns`，不级联 `optimizerActions` | 仍有效 | **不修（已解锁，可排期）**：文件争用已随评估持久化合入消失，剩下的是语义分叉——删除动作会破坏审计链，标 `run_removed` 又要新增状态并让 `listActiveOptimizerActions` 过滤，属产品/审计口径决定 |
| P2-6 | 环境变量关调度器会连带关掉快照加载 | `optimizerScheduler.js:63` 早退在 `:85` 的 `refreshOptimizerRuntime` 之前 | 仍有效 | **已修**：把启动期 `refreshOptimizerRuntime({force:true})` 提到早退之前（`:65`）。改动 3 行、无新依赖，测试：`optimizer-scheduler-timer.test.js` 新增「关定时器时仍刷新快照」 |
| P2-7 | `lastAnalysisAt` 仅内存 → 每次重启立即分析 | `optimizerScheduler.js:9`（`lastAnalysisAt:0`）、`:42`（`!state.lastAnalysisAt` 即视为到期） | 仍有效 | **不修**：要么新建调度状态表，要么在启动时查 `optimizerRuns` 取 `max(startedAt)`（多一次 DB 读 + 与「分析最小间隔」口径合并），都超出本次「最小侵入」；且是否该用「上次分析时间」还是「上次手动/定时分析时间」需产品确认 |
| P2-8 | 引擎层硬编码评分常数 | `optimizerPolicy.js:221,230,232,237,239,243`、`modelRateLimitCooldown.js:115-117,174` | 仍有效 | **不修**：抽 `open-sse/config/optimizerConstants.js` 会同时改引擎纯函数、宿主装配和十余条策略断言，属于引擎层重构；本次不动 `open-sse/` 的常量布局，只碰了一行注释（`prefilterTrace.js`） |
| P2-9 | 跑一次分析会清空控制台日志页 | `analysisService.js:174-183` → `logSnapshot.js:20-41` → `consoleLogBuffer.removeConsoleLogEntries(:128-145)` | 仍有效 | **不修**：这是文档写明的「先存后清」设计（避免同一批日志被重复分析计费），改为「只标记已分析」会改变分析窗口与去重口径；属产品行为变更，建议先加 UI 提示而不是改默认 |
| P2-10 | 面板测试无法装载 | `optimizer-panel.test.js` 仍 0 用例：`@emoji-mart/data` JSON import attribute；改动前后均为 1 failed 套件 | 仍有效（**基线问题**） | **不修**：修法在 `tests/vitest.config.js`/依赖侧（处理 JSON 导入属性）或拆掉 `OptimizerClient.js` 对整页 `ConsoleLogClient` 的引用；面板文件已随评估任务合入而空出，但本环境无法在不改依赖/不改面板的前提下让该套件通过 |
| P2-11 | 文档/注释漂移 | `prefilterTrace.js:3` 声称有不存在的 `/api/optimizer/prefilter-trace`；`configs.md:33` 仍列已删除的 `comboMinScore`、规则 action 只写 4 种；`plan.md:49` 写多探针 | 仍有效 | **部分已修**（低风险、无代码依赖的三处）：`prefilterTrace.js` 注释改为「无对外路由」；`configs.md` 删除 `comboMinScore` 行、action 补到 6 种、新增探针现状说明；`plan.md:49,109,137` 改为 text 单维。<br>**未修**：`plan.md:170-174`、`docs/验收清单.md:303` 的「19 文件 126/149 例」写死计数，改一次数字下次提交又漂移，建议直接改成「以 `npx vitest run unit/optimizer-*.test.js` 实测为准」——这属文档口径决定，且 `docs/` 被 gitignore，改了也不会随包分发 |
| P2-12 | 分析与评估锁不互斥 | `analysisRunner.js:10`（`analysisRunning`）、`evaluate/route.js:11-19`（`evaluationRunning`）各自一把锁 | 仍有效 | **不修（已解锁，可排期）**：评估任务化分支已把评估改为服务端后台任务并合入（`8524fad9`），`evaluate/route.js` 不再有在途修改；共用一把「优化器重活」锁可以按产品口径直接评估（会影响两个按钮的 409 文案与前端交互，属产品决定，不是技术阻塞） |

## 4. 需要用户决策的点

- **D1（P1-6）直连请求要不要消费冷却？**
  现状：冷却只裁剪组合/适配器候选，直连照常打上游并继续 429。
  选项 A（保持现状）：面板文案明确「冷却仅作用于组合与适配器」，直连仍记录（用于解释与后续组合跳过的时序）。
  选项 B（改行为）：`handleSingleModelChat` 入口 `inspectModelRateLimits([model])`，全冷却且 `allowAllCoolingFallback=false` 时直接返回 429 且零上游调用。
  本次未改，理由是 A 是既有契约且 B 会把「用户点名的模型」变成静默快速失败。
- **D2（P1-7）面板能力文案**：评估区块（探针卡片、`All capabilities` 过滤、`verified` 说明）位于 `OptimizerClient.js`。评估服务端任务化分支已合入（`8524fad9` → `79f67415`），该区块不再被占用，**本项已解锁、可直接排期**：把「分维度证据 / 能力评估」改为「text 单维可用性探针」并显式标注 code/tool/vision 未启用。本次只改了 `probes.js` 注释与两份文档。
- **D3（P1-2）产品口径固化**：本次按「总开关关闭 → 不裁剪候选、只记录」实现（报告方案②）。若希望冷却成为完全独立的基础设施（关闭总开关也裁剪），需要显式给 `rateLimitCooldownEnabled` 单独的 UI 说明并把 `reason` 改成 `cooldown_only` —— 请确认选哪一条。
- **D4（P1-3）旧覆盖记录**：新身份格式为 `entry:<16 位十六进制>`，旧记录 `entry:<数字>` 从此永远不命中（这正是「不误吞」的效果）。若希望同时清理历史 `user_override` 行，需要一次性的 DB 清理；评估持久化已合入，`optimizerRepo.js` 不再有在途修改，**本项已解锁**（与 P2-4 的 TTL 一起排期即可）。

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

## 7. 与两条并行分支的关系（已合入，状态更新）

**状态已变化：两条并行分支都已合入 `origin/local/optimizer-v1.8.7`，本分支修复也已合入。** 下面按最新事实重写，§7 早前「等该分支落地」的结论作废。

| 分支 / 任务 | 合入事实（实测） | 本分支是否触碰 | 现状与后续 |
|---|---|---|---|
| 本分支修复 `trae/optimizer-review-fixes` | `a5eb1918` = merge(`775a48f1` 主线, `15596369` 本分支) ，其中包含 `e4b509e6`（本次 P0/P1/P2 修复）。在 `79f67415` 上逐字节对比 10 个代码文件**全部相同** | 只本分支 | **已合入，无需再应用 patch**。`optimizer-review-fixes-8c511d8b.patch` 已过期：以 `8c511d8b` 为基线，在 `a5eb1918`/`79f67415` 上 `git apply --check` 直接失败（文档文件「已存在」+ `configs.md`/`plan.md` 上下文冲突）。另外该 patch 文件本身被当时的自动提交流带进了主线（`79f67415` 中可见 1351 行），**已删除**（`trae/optimizer-cleanup-artifacts` 提交 `9e4b08fa`，同批删除 `local-optimizer-v1.8.7.bundle`、`optimizer-evaluate-task-merged.patch`、`optimizer-provider-select-all.patch`） |
| 本文档 | 主线 `79f67415` 里还是**旧版 178 行**（无 §7、旧 P2 表），因为自动提交 `15596369` 抓到的是第二轮修改之前的版本 | — | 本次以「文档补丁」形式提交到 `trae/optimizer-review-triage-sync`（基线 `79f67415`），只含 `docs/zh-CN/optimizer-review-1fe277b6-triage.md` 一个文件 |
| 评估服务端任务化 | `8524fad9` = merge(`a5eb1918`, `e219c4a3`)，其上 `4e648d56 feat(optimizer): 评估全部改为服务端后台任务并支持中断恢复`；该合并再经 `79f67415` 进入 origin HEAD | **否**。本分支未改 `evaluate/**`、未改 `PROBE_CAPABILITIES` 值（只改注释）、未动 `optimizerRepo.js` / `db/index.js` / `OptimizerClient.js` | **已解锁**：D2 面板探针文案、P2-12 评估锁统一、P2-4/P2-5 仓储清理不再受「等该分支」限制，可按 §4 决策与 §3 建议独立排期 |
| i18n 归位 | `dad0c19c refactor(i18n): 优化器文案归位到 optimizer 词典`，已是 `79f67415` 的祖先 | **否**。未改任何 `public/i18n/**` | 归位已完成，但**只归位未补齐**：zh-TW/ja 仍各缺 37 条（详见 P1-8）。键集一致性测试仍不能加，否则必红 |

对决策项的影响：

- **D2（P1-7 面板文案）已解锁**：`OptimizerClient.js` 评估区块已随评估任务落地，文案改动不再有跨分支冲突风险；建议把「All capabilities / 分维度证据」改为「text 单维可用性探针」并显式标注 code/tool/vision 未启用。
- **P2-12（评估锁）已解锁**：`evaluate/route.js` 已改为服务端后台任务（含中断恢复），与 `analysisRunner` 共用一把「优化器重活」锁可以按产品口径直接评估，不必再等分支。
- **P2-4 / P2-5（`optimizerRepo.js`）已解锁**：评估持久化已落地，该文件不再有在途修改；`user_override` TTL、`pruneOptimizerRuns` 级联可按 §3 建议实施（仍需产品确认审计语义）。
- **P1-8 仍未关闭**：缺口从 20 增到 37，且归位后 `literals` 回退面更小（zh-TW 35/37、ja 37/37 无回退）。

补充两点：

- **本分支内部顺序**（供回看历史）：P0-1 与 P1-1/P1-2 是「安全 + 用户改了要生效」，先合；P1-3/P1-4/P1-5 是「静默错误 + 主路径阻塞」，次之；P1-7 只改文档/注释。P1-2 的语义变更会让 3 个旧用例改起点（已在同一提交内处理），**不要**把它拆成单独提交后跳过测试更新。
- **P1-3 仍不建议改成「改 `optimizerRepo.js` 加 TTL」的替代实现**：身份侧修复已消除「旧覆盖吞新建议」这一用户可见后果；TTL 现在虽已解锁，但属于 P2-4 的独立改进，不需要回填到 P1-3。


