# 模型工具 / 可达性测试修复记录（fix/model-tools-reachability）

> 基线：`origin/fix/remove-teleagent-tests` @ `021da7c4`
> 分支：`fix/model-tools-reachability`
> 范围：仅模型工具与可达性探针，不涉及正在处理的 TeleAgent 移除文件。

## 1. 探针调度：供应商轮转 + 组内固定种子随机

**根因**
- 旧调度先把全部模型按繁忙分排序，再按供应商分组做简单轮转；组内顺序固定为输入顺序，
  同一供应商的模型在连续两轮里保持相同相对位置，重测时容易连续命中同一家上游。
- 组间轮转按“首次出现顺序”推进，数量不均衡时尾部会集中撞同一供应商。

**修法**
- `buildProbeSchedule` 改为 LRU 式挑选：每轮优先选择最久未使用的供应商，并尽量排除上一个供应商；
  只有剩余供应商不足时才允许相邻同供应商。
- 组内先按繁忙档（复用 `BUSYNESS_TUNING.highThreshold/mediumThreshold`）分层，同层用
  mulberry32 + 固定种子 `PROBE_SCHEDULE_SEED` 洗牌；显式传 `seed` 可复现，不传也稳定。
- `runModelProbes` 透传 `seed`；结果仍按输入索引排序，界面展示顺序不变。

**测试**
- 新增 `tests/unit/optimizer-probe-schedule.test.js`：均衡时相邻不同供应商、不均衡时相邻次数受限、
  固定种子可复现、高繁忙仍后置、交叉调度后结果顺序稳定。
## 2. 恢复“当前供应商/模型 + 进度”显示

**根因**
- `flushProgress` 750ms 节流：`state.inFlight.add(model)` 后调用 `flushProgress(false)`，
  初始写入后紧接着的第一条“当前模型”几乎必然被节流丢弃；90 秒长请求期间不会再刷新，
  UI 只能显示进度数字，`currentModel` 长期为空。
- 进度快照只有 `currentModel`，没有供应商字段，前端只能拿到完整模型 ID。

**修法**
- `buildStats` 增加 `currentProvider`；`evaluationTaskFromRun` 对旧记录按模型前缀兜底。
- 新增 `flushCurrentModel()`：在在途模型发生变化的瞬间强制落库（add/remove 都写），
  其余进度仍走 750ms 节流，不放大写库次数。
- 前端 `currentProbeLabel()` 组合供应商友好名 + 模型名，进度行恢复“当前模型：供应商 · 模型”。

**测试**
- `optimizer-evaluation-tasks.test.js`：挂起请求期间必须出现 `currentModel/currentProvider`，
  收尾后清空。
- `model-tools-panel.test.js`：恢复运行中任务时页面显示“当前模型：p · a”和“进度 3/9”。
## 3. 探针卡片行内布局

**根因**
- 卡片是单行 `flex items-center`：名称、Sort、禁用按钮横向争抢宽度，窄列下模型名被截得过短，
  控件垂直居中而不是贴右上/右下。

**修法（按截图）**
- 卡片改为顶部对齐；右侧控件独立成一列 `flex flex-col items-end justify-between self-stretch`：
  - 排序控件（含繁忙圆点）固定在右上；
  - 禁用/启用按钮固定在右下；
  - 名称区 `min-w-0 flex-1` 独立截断，不再与控件互相挤压。
- 繁忙圆点从绝对定位移入右上控件行，避免与 Sort 重叠；排序输入宽度从 `w-12` 收到 `w-10`。
- 保留 `data-probe-model` / `data-probe-controls` / `data-probe-disable` 供测试定位。

**测试**
- `model-tools-panel.test.js` 断言卡片 `items-start`、控件列纵向/右对齐/撑满高度、
  排序在禁用之前且禁用是控件列最后一个元素。
## 4. `Sort` 文案国际化

**根因**
- 组件使用 `translate("Sort")`，但 model-tools 词典此前只有 zh-CN / zh-TW / ja 三语；
  其余 31 个 locale 缺 key，运行时按设计回落英文原文。

**修法**
- 保留 base 分支已有的三语 `Sort`，不重复定义；
- 其余 31 个 locale 各补一条 `Sort` 本地化值（ar/bn/cs/da/de/el/es/fa/fi/fr/he/hi/hu/id/it/km/ko/nl/no/pl/pt-BR/pt-PT/ro/ru/sv/th/tl/tr/uk/ur/vi）。
- 三语键集仍保持一致（290 条）。

**测试**
- `model-tools-i18n-literals.test.js` 新增：所有 locale 必须有非空且不等于英文 `Sort` 的译文。
## 5. 可达性测试卡住：逐项排查与收尾

**排查结论**
1. **单模型请求无超时（主因）**：`runModelProbes` 完全依赖注入的 `request` 自己实现超时。
   `requestOptimizerProbe` 虽有 90s `AbortSignal.timeout`，但 `buildInternalHeaders()` 等前置 await
   不在超时内；任何 one-off 调用方/异常路径忽略 signal 就会永久挂起。
2. **整体无上限**：只有 `probeMaxModelsPerRun` 数量上限，没有时间预算；118 个模型串行 × 90s
   天然表现为“卡住数小时”。
3. **Promise 不返回**：请求 Promise 不 settle 时，worker 永久停在 `await`；结束后的
   `Promise.all(writes)` 也要等它，最终状态无法回写。
4. **并发锁未释放**：锁本身在 `finally` 释放，但 `finally` 只有在 `probePromise` settle 后才执行，
   所以被“永不返回的请求”拖住；`activeTask` 同理。
5. **状态未回写**：进度节流漏掉当前模型（问题 2）；预算中断原先会以 `completed + pending` 结束，
   `isResumableRun` 不提供“继续”，看起来像无解释的漏测。

**修法**
- 探针层自建超时：`requestWithTimeout` 用独立 `AbortController` + `Promise.race`，超时/外部取消/
  同步抛错都在探针层收敛；单次超时取 `min(probeTimeoutMs, 整批剩余预算)`。
- 新增设置 `probeRunBudgetMs`（默认 600000，范围 10s–2h）；worker 领取模型前、能力循环前、
  请求结束后都检查 deadline，耗尽即 `stoppedReason=run_budget_exceeded`，未测模型进入 skipped。
- `evaluationTasks`：预算耗尽且仍有 pending 时标记 `interrupted` + `statusReason=budget_exhausted`，
  保留“继续未完成模型”；最终状态即使异常也走 `finally` 释放锁。
- UI：运行中/结束后都展示停止原因（预算、熔断、冷却、取消、暂停），卡住的模型卡片落 `timeout`
  状态与 errorCategory；同步评估返回的 `stoppedReason` 进入错误条。

**可复现测试**
- `optimizer-probes.test.js`：
  - 请求永不返回 → 5s 后落 `timeout`，后续模型继续被测；
  - 全部请求挂起 → 10s 整体预算停止，只发 1 个请求并保留 2 个 skipped；
  - 取消后未返回的请求立即中断，不等到 90s。
- `optimizer-evaluation-tasks.test.js`：预算耗尽 → `interrupted/budget_exhausted`、pending 保留、锁释放。
- `model-tools-panel.test.js`：预算中断的日志行显示“超过整体探测预算”，并出现“继续未完成模型”。
## 6. 禁用模型双入口：单一存储 + 双向刷新

**排查结论**
- 静态/注册表模型只有一套存储：`kv` 的 `disabledModels`（`disabledModelsDb` 只是 `db/repos/disabledModelsRepo` 的 shim），
  供应商页与模型工具都调用 `/api/models/disabled`，没有第二份禁用表。
- 真正的断点有两处：
  1. **自定义兼容节点键不一致**：模型目录把节点 `prefix` 作为 `owned_by`，可达性页按 prefix 写入；
     供应商管理按节点 ID（`providerStorageAlias = providerId`）读写。键映射只覆盖注册表，
     于是同一供应商出现 prefix / 节点 ID 两行，互相读不到。
  2. **页面级缓存**：供应商页只在挂载时读一次；模型工具只在首次加载读一次。跨标签页或切回页面时
     看到的是旧状态。
- 自定义模型的 `customModels.enabled` 是“是否暴露到 /v1/models”的目录开关，不是第二份禁用表；
  本轮未合并（见未修项）。

**修法**
- `disabledModelsRepo.loadKeyGroups()` 每次动态合并 `providerNodes`：`id` 与 `prefix` 归一到节点 ID
  （供应商管理的存储键），读路径把结果发布到两个名字，写路径收敛为一行。
- 注册表静态映射仍缓存，节点映射不缓存，避免新增/删除节点后键表过期。
- 模型工具与供应商页都监听 `focus` / `visibilitychange`，回到页面即静默重拉禁用状态。

**测试**
- `disabled-models-key-consistency.test.js`：创建节点（id + prefix），prefix 禁用后节点 ID 可读、
  存储只有节点 ID 一行；prefix 启用后节点 ID 同步为空。
- `model-tools-panel.test.js`：`window.focus` 必须触发 `/api/model-tools` 重新请求。
## 7. 智能路由 / 模型工具评审与低风险收敛

**已收敛**
1. `src/app/api/optimizer/evaluate/route.js` 删除自建 `ALIAS_TO_CANONICAL`（它把字符串 `entry.alias`
   当数组遍历，且漏掉 `uiAlias/aliases`），改用宿主统一 `canonicalProviderId`。冷却表按 registry id 记录，
   目录可能用 uiAlias，归一后才能正确跳过冷却供应商（有路由单测）。
2. 前端 `evaluateAll` 删除第二份“供应商桶轮转”，调度唯一来源收敛到服务端 `buildProbeSchedule`。
3. 探针繁忙分档复用 `BUSYNESS_TUNING` 阈值，不再硬编码 0.66/0.33。
4. 前端模型名/供应商解析复用 `splitModelId`（`modelLeafText`），替换三处手工 `split("/")`。

**评审后暂不改**
- `runModelProbes` 的繁忙度记录在 evaluate route 与 evaluationTasks 各有一份完全相同的 try/catch；
  可抽 helper，但属于热路径，收益小于回归风险，留待后续。
- `customModels.enabled` 与 `disabledModels` 的语义合并（见未修项），需要改目录暴露契约，不做大重构。
- `providerDisplayName` 与供应商聚合的展示名仍是两条路径，当前行为一致，暂不合并。

## 8. 验证

- `npm run build`：PASS
- `npm run check:open-sse`：PASS（无白名单外差异）
- 定向 vitest：8 个文件 56 条用例全部通过
- 全量测试与父提交失败集合对比：见交付说明（`verify-no-regression.mjs`）

**环境问题（未修，按要求记录）**
- `npm --prefix tests install` 需要 `--legacy-peer-deps`。
- 全量套件基线不是全绿，回归判定以 `verify-no-regression.mjs` 为准。
- `/tmp` 偶发 EAGAIN，属于沙箱环境。

## 9. 未修项

1. 自定义模型的 `enabled` 与 `disabledModels` 未合并：供应商管理批量禁用自定义模型走 `enabled=false`
   （模型从目录消失），可达性页禁用走 `disabledModels`（模型仍在目录、显示禁用）。
   要统一需调整 `/v1/models` 暴露契约与导入默认值，超出本轮低风险范围。
2. `createOptimizerAssessment` 写库 Promise 没有独立超时；SQLite 驱动挂死属于进程级故障，
   本轮只保证请求侧不再无限等待。
3. 全量测试既有失败（约 36 条预期红）未逐一修复。
