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
