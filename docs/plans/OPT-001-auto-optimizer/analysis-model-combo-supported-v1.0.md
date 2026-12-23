# OPT-001 AI 分析模型允许组合设计 v1.0（保留兜底，讲清代价）

> 状态：已实现（2026-12-18，提交 `c625a88`）。
> 适用分支：`local/optimizer-v1.8.7-new`。
> 需求依据：用户 2026-12-18 修正口径——AI 分析模型**允许选择组合**；单模型更容易不可达，组合的价值是兜底。
> 关联文档：旧稿 [analysis-model-single-select-v1.0.md](./analysis-model-single-select-v1.0.md) 已作废；现行需求权威 [requirements-v2.md](./requirements-v2.md)；现行验收权威 [docs/验收清单.md](../../验收清单.md) §8。
> 本文只做产品与交互设计，不包含业务代码实现。

---

## 0. 结论摘要

| 决策 | 结论 |
|---|---|
| 是否允许组合 | **允许**。用户可以直接选择已有组合，也可以选择单个具体模型 |
| 执行方式 | **组合只作为配置入口，不把组合名交给 `/v1/chat/completions`**。保存时把组合展开成一条「具体模型候选链」，运行时逐个具体模型调用 |
| 为什么 | 直接让组合路由执行，内部尝试次数、耗时和 token 不可见；展开成链后每次尝试都可计时、计量、归因 |
| 存储 | 继续用 `analysisModel.model`（主模型）+ `analysisModel.fallbackOrder[]`（备选），新增 `analysisModel.source` 记录“来自哪个组合、保存时组合版本” |
| 默认值 | 仍为空，表示 AI 分析关闭；不自动预选模型或组合 |
| 组合变更 | 保存时做**成员快照**；组合后来变更/删除时提示同步，不静默改变分析链 |
| 全部不可达 | **跳过本轮分析**，不越界调用未选中的模型；记录 `all_candidates_unreachable` |
| 预算 | 单次 20s、总预算 45s、最多 3 次尝试、每次输出 1200 tokens；可在页面调整 |
| 记录 | `aiModel` 记录实际命中模型；新增 `attemptsJson` 记录每次尝试的模型、耗时、用量和错误；`aiTarget` 记录组合/目标名 |
| 页面一句话 | “选组合更稳，但更慢更贵：最多尝试 3 个模型、约 45 秒、约 3600 tokens。” |

---

## 1. 现状核实（2026-12-18 分支 tip）

### 1.1 入口与控件

- 页面入口：智能路由页「基础设置」页签，`src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js:273`
  （中文词条 `public/i18n/optimizer/zh-CN.json:406`）。
- 「AI 分析模型」字段：`OptimizerClient.js:1038-1046`。
- 「分析降级模型」字段：`OptimizerClient.js:1047-1061`。
- 建议列表：`<datalist id="optimizer-router-model-options">`，`OptimizerClient.js:1240-1242`。
- 可控模型来源：`const modelOptions = useMemo(() => (data?.models || []).map(...), [data?.models])`，`OptimizerClient.js:917-918`。

当前控件仍是 `<input list>` 自由输入框，不是严格选择器；它只提供具体模型建议，**不提供组合选项**。

### 1.2 组合数据

- 组合列表由 `/api/optimizer` 单独返回：`src/app/api/optimizer/route.js:97`。
- 模型列表已经过滤掉组合：`route.js:55-56`（`owned_by !== "combo"`）。
- 组合定义在 `combos` 表：`name`、`kind`、`models`（有序数组）、`disabledModels`、`updatedAt`，`src/lib/db/schema.js:97-107`、`src/lib/db/repos/combosRepo.js:5-15`。
- 组合策略不在 `combos` 表，存在设置 `comboStrategies[name]`，默认空对象：`src/lib/db/repos/settingsRepo.js:354`。
- 组合成员可能嵌套另一个组合（组合编辑弹窗允许把组合加入成员）：`src/shared/components/ComboFormModal.js:100-101`。

### 1.3 当前分析调用链

- `callAnalysisModel` 按 `resolveAnalysisCandidates` 的顺序逐个请求：
  `src/lib/optimizer/analysisModelClient.js:46-109`。
- 请求体只带一个 `model` 字符串，发到本机 `/api/v1/chat/completions`：
  `analysisModelClient.js:69-74`。
- 如果这个字符串是组合名，本机入口会按组合路由，可能使用 fallback / round-robin / router 等策略，**分析器看不到组合内部试了谁、试了几次**。
- 当前每次尝试超时默认 20s：`analysisModelClient.js:6`；输出上限默认 1500 tokens：`analysisModelClient.js:46`。
- 当前候选顺序：`analysisModel.model` 优先，然后 `fallbackOrder[]` 去重；旧配置回退 `routerModel`：
  `analysisModelClient.js:113-126`。

### 1.4 现有记录能力

- 分析记录表 `optimizerAnalysisRecords` 已有：
  `aiModel`（实际命中模型）、`promptTokens`、`completionTokens`、`durationMs`、`result`、`reason`。
  `src/lib/db/schema.js:388-413`、迁移 `src/lib/db/migrations/012-optimizer-analysis-records.js:10-34`。
- 实时解析已把 `aiModel` 和 usage 写入记录：
  `src/lib/optimizer/realtimeRuleParser.js:230-232`。
- 冷启动/历史分析也写同样字段：
  `src/lib/optimizer/coldStartJob.js:202-204`。
- 缺口：没有“每次尝试”的明细；如果直接让组合执行，失败成员的耗时/用量不会进入记录。

### 1.5 当前存储位置

- `settings` 表单行 `id=1`，`data` 为 JSON：`src/lib/db/schema.js:28-33`。
- 分析模型配置路径：
  - `data.autoOptimizer.analysisModel.model`
  - `data.autoOptimizer.analysisModel.fallbackOrder[]`
  - `data.autoOptimizer.analysisModel.timeoutMs`
  - 旧字段 `data.autoOptimizer.routerModel`
- 写入：`updateSettings`，`src/lib/db/repos/settingsRepo.js:491-515`。
- 规范化：`normalizeAutoOptimizer`，`settingsRepo.js:250-272`；目前只保留 model / fallbackOrder / timeoutMs，新增字段需要同步扩展。

---

## 2. 真问题与设计目标

用户要组合，理由成立：单模型是单点故障，供应商 429、宕机、模型下线都会让本轮分析直接失败；组合能继续试下一个成员。

但组合直接参与分析会带来三个真问题：

1. **慢**：组合可能有 5 个以上成员，内部逐个试，最坏耗时是成员数 × 单次超时；页面上的 20s 只约束一次尝试，不约束整轮。
2. **token 不可预估**：每次换成员都会重新发送分析 prompt；失败成员也可能计费，但组合响应通常只返回最终 usage。
3. **说不清是谁出的规则**：同一个组合今天可能由 A 回答、明天由 B 回答；如果只看最终 `aiModel`，失败尝试和总花费都不透明。

因此设计目标不是“禁止组合”，而是：

- 保留组合的兜底能力；
- 把“最多试几个、最多多久、最多多少 token、最后是谁出的”变成确定值；
- 每一次尝试都能在分析记录里查到。

---

## 3. 核心决策：组合作为入口，模型链作为执行

### 3.1 两个方案对比

| 维度 | A. 直接把组合交给分析路由 | B. 组合作为入口，展开成分析模型链（选定） |
|---|---|---|
| 兜底能力 | 有 | 有 |
| 顺序确定性 | 取决于组合策略（fallback / round-robin / router / fusion），可能每次不同 | 固定为组合成员顺序，逐项尝试 |
| 耗时可见 | 内部尝试不可见，只能看到最终耗时 | 每次尝试单独计时，可看到总耗时 |
| token 可见 | 通常只有最终响应的 usage，失败尝试不可见 | 每次尝试记录 usage；失败的未知用量明确标注 |
| 归因 | 只能看到最终成员 | 记录命中模型 + 每次尝试明细 |
| 组合成员变化 | 下次调用静默改变行为 | 保存时快照；变更时提示同步 |
| 配置成本 | 低（选组合即可） | 低（选组合即可，系统自动展开） |
| 结论 | 不作为执行方式 | **采用** |

### 3.2 选定方案

- 页面允许选择「具体模型」或「已有组合」。
- 选择组合后，系统按组合成员顺序展开成候选链：
  - 只保留文本/通用组合（`isTextCombo`，`OptimizerClient.js:353-360`）；
  - 排除当前不可路由、手动禁用、媒体类成员；
  - 嵌套组合递归展开，检测循环，最多 2 层；
  - 去重，最多保留 5 个候选。
- 保存时写入：
  - `analysisModel.model` = 候选链第 1 个具体模型；
  - `analysisModel.fallbackOrder[]` = 第 2～5 个具体模型；
  - `analysisModel.source = { type: "combo", comboName, comboUpdatedAt }`；
  - 如果用户选的是单个模型，`source = { type: "model" }`。
- 运行时永远只把**具体模型 ID**发给 `/api/v1/chat/completions`，不把组合名发进去。
- 这样既满足“可以选组合”，又让分析执行可控、可计量、可归因。

### 3.3 组合成员快照

- 保存时记录当时的 `comboUpdatedAt`，并保存展开后的具体成员链。
- 组合后来变更：
  - 页面显示琥珀信息条：「组合已更新，当前分析仍使用保存时的候选链。同步后可能改变耗时和费用。」
  - 提供「同步最新成员」按钮；点击后重新展开、预览、保存。
- 组合后来删除：
  - 页面显示「组合已删除，分析仍使用保存时的候选链。」
  - 提供「转为模型链」按钮（保留当前链，只把 `source.type` 改为 `model`）和「重新选择」。
- 不做自动跟随：避免用户编辑组合后，分析成本和模型静默变化。

---

## 4. 交互形态

### 4.1 控件

把当前 `<input list>` 改成**可搜索的模型/组合选择器**：

- 触发器：显示当前选择；组合用「组合」徽标标识。
- 下拉浮层分两段：
  1. **具体模型**：按供应商分组；
  2. **组合**：只列文本/通用组合，显示成员数和可用成员数。
- 搜索同时匹配模型 ID、模型名、供应商名、组合名。
- 选择组合后，字段下方展开「分析候选链」预览，并显示预算摘要。
- 选择单个模型后，显示可选的「备用模型」输入（沿用现有 `fallbackOrder` 逗号输入，但增加逐项校验和状态提示）。

复用现有 `Popover` / `MenuItem` 视觉语言（`src/shared/components/PopoverMenu.js`），不引入新图片、字体或第三方组件。

### 4.2 视觉规格

| 元素 | 规格 |
|---|---|
| 触发器 | 高 36px（`h-9`），`rounded-lg`，1px `border-border`，`bg-surface-2/60`，`px-3`，14px |
| 触发器右侧 | `expand_more` 18px，`text-text-muted` |
| 组合徽标 | 10px，`rounded bg-brand-500/10 px-1.5 py-0.5 text-brand-600` |
| 下拉浮层 | `rounded-xl`，1px `border-border`，`bg-surface/95`，`backdrop-blur`，`shadow-xl`，`p-1`，`mt-1.5` |
| 下拉宽度 | 同触发器；最小 280px，最大 420px；移动端 `calc(100vw - 32px)` |
| 下拉最大高度 | 340px，内部滚动 |
| 搜索框 | 高 32px，`rounded-lg`，左 `search` 图标 16px，`pl-8 pr-3`，12px |
| 分组标题 | 粘性置顶，`px-2 py-1`，11px `text-text-muted`；数量徽标 `bg-surface-3` |
| 模型行 | 32px，`px-2.5 py-2`，12px；副行完整 ID 11px `font-mono` |
| 组合行 | 32px；`layers` 图标 16px；组合名 12px；成员数 11px `text-text-muted` |
| 组合不可用行 | 禁用态 `opacity-50`，右侧提示「无可用成员」 |
| 候选链容器 | `rounded-xl border border-border-subtle bg-surface-2/40 p-3`，间距 8px |
| 候选 chip | `rounded-lg border border-border bg-surface px-2 py-1`，11px `font-mono`；主模型前标「主」，备选标「备 1/2/3」 |
| 预算摘要 | 11px `text-text-muted`，用 `·` 分隔 |
| 警告条 | `rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400` |
| 输入框 | 预算/备用模型沿用 `h-9 rounded-lg` 输入样式 |

暗色模式全部走现有 token，不新增硬编码色值。

### 4.3 状态

| 状态 | 表现 |
|---|---|
| 默认空 | 占位「选择模型或组合」；AI 分析关闭 |
| 选中具体模型 | 触发器显示模型 ID；下方显示「备用模型（可选）」 |
| 选中组合 | 触发器显示组合名 + 「组合」徽标；下方显示候选链和预算摘要 |
| 组合展开后成员不足 | 显示「组合共 N 个成员，其中 M 个当前不可用，已跳过」 |
| 组合零可用成员 | 该组合在下拉中禁用；如历史已保存，页面显示错误并阻止保存 |
| 组合有嵌套 | 显示「已展开嵌套组合」，列出最终具体模型 |
| 组合已更新 | 琥珀信息条 + 「同步最新成员」 |
| 组合已删除 | 琥珀信息条 + 「转为模型链」/「重新选择」 |
| 加载中 | 触发器禁用，占位「正在加载…」 |
| 无模型/组合 | 触发器禁用，显示「暂无可用模型或组合」+「前往供应商」/「前往组合」 |
| 保存中 | 控件禁用 |

### 4.4 默认值

- 默认仍为空（AI 分析关闭），不自动选第一个模型或第一个组合。
- 打开 AI 总开关但未选择时，显示 11px 琥珀提示：「未选择分析模型，AI 分析不会运行」。
- 历史值：
  - `analysisModel.model` 有值 → 原样展示；
  - 为空、`routerModel` 有值 → 作为旧配置展示，保存时收敛到 `analysisModel.model` 并清空 `routerModel`；
  - 旧值恰好是组合名 → 自动按组合展开（这是本次允许的行为），并在预览中显示展开结果。

---

## 5. 预算与超时

### 5.1 默认预算

| 配置 | 默认 | 范围 | 说明 |
|---|---|---|---|
| `analysisModel.timeoutMs` | 20000 | 1000-120000；0 表示默认 20s | 单次尝试超时，沿用现有字段 |
| `analysisModel.totalTimeoutMs` | 45000 | 5000-180000 | 整轮分析总预算 |
| `analysisModel.maxAttempts` | 3 | 1-5 | 一轮最多尝试几个候选 |
| `analysisModel.maxOutputTokens` | 1200 | 256-2000 | 每次尝试的输出上限 |
| 候选链上限 | 5 | 固定 | 组合展开后最多保留 5 个具体模型 |

### 5.2 执行规则

- 有效单次超时 = `min(timeoutMs, totalTimeoutMs - 已用时间)`。
- 达到 `maxAttempts`、总预算耗尽或候选耗尽，立即停止。
- 每次尝试独立计时；总耗时 = 第一次开始到最后一次结束。
- 一次组合分析最多 3 次尝试，不会因为组合有 5 个成员就串行跑满 5 次。
- 手动历史分析按“每个签名一轮预算”执行；job 级并发/条数仍受现有上限约束。

### 5.3 页面摘要

选中组合后显示：

> 本次最多尝试 3/5 个候选 · 单次 20s · 总预算 45s · 每次输出上限 1200 tokens
> 最坏约 45 秒、约 3600 输出 tokens（不含失败请求可能产生的输入 token）

选中单个模型后显示：

> 单模型最快、最省；不可达时本轮分析会跳过。

---

## 6. 全不可达时的确定行为

选定：**跳过本轮分析**。

- 候选链全部失败或总预算耗尽后：
  - 不调用候选链之外的任何模型；
  - 返回 `{ ok:false, skipped:"all_candidates_unreachable" }` 或 `{ skipped:"budget_exhausted" }`；
  - 写入分析记录：`result: "ai_failed"`、`reason` 为上述原因、`attemptsJson` 保留每次失败明细；
  - 不写规则，下一次同签名错误在短冷却后可重试。
- 不提供隐藏的“最后兜底模型”。如果用户想要最后兜底，就把那个模型放到候选链最后一位（组合成员或备用模型列表里）。
- 失败缓存沿用现有短期缓存，避免同一签名在几秒内反复打满候选链；缓存时长单独配置为 60 秒，不与成功缓存混用。

---

## 7. 记录：让“谁出的、花了多少”可查

### 7.1 数据字段

在 `optimizerAnalysisRecords` 增加两个可空字段（迁移 015）：

| 字段 | 类型 | 用途 |
|---|---|---|
| `aiTarget` | TEXT | 本次配置的目标：组合名或主模型 ID |
| `attemptsJson` | TEXT | 每次尝试的 JSON 数组 |

现有字段继续使用：

- `aiModel`：实际成功命中的具体模型；
- `promptTokens` / `completionTokens`：所有尝试中**已知 usage 的汇总**；
- `durationMs`：整轮耗时。

`attemptsJson` 结构：

```json
[
  {
    "model": "openai/gpt-4.1",
    "ok": true,
    "status": 200,
    "durationMs": 12400,
    "promptTokens": 820,
    "completionTokens": 160,
    "error": null
  },
  {
    "model": "anthropic/claude-sonnet-4",
    "ok": false,
    "status": 429,
    "durationMs": 1200,
    "promptTokens": null,
    "completionTokens": null,
    "error": "http_429"
  }
]
```

补充规则：

- 失败尝试没有返回 usage 时，`promptTokens` / `completionTokens` 写 `null`，页面显示「未返回用量（可能仍计费）」。
- `promptTokens` / `completionTokens` 汇总只累加非空值；`attemptsJson` 里保留每一项，避免“总数看起来很小但实际失败也计费”的误解。
- `aiModel` 写第一个成功模型；如果全部失败，写 `null`。

### 7.2 分析记录页面

在现有分析记录详情中增加：

- 概要行：`命中模型 openai/gpt-4.1 · 总 tokens 2,140 · 用时 33.6s · 3 次尝试`
- 展开「尝试明细」：
  - `1. openai/gpt-4.1` 200 · 12.4s · 820/160 tokens
  - `2. anthropic/claude-sonnet-4` 429 · 1.2s · 未返回用量
  - `3. google/gemini-2.5-pro` timeout · 20s · 未返回用量
- 如果 `aiTarget` 是组合，概要行显示 `组合：my-analysis-combo`，并可点击查看当前组合成员。

### 7.3 运行时返回结构

`callAnalysisModel` 返回扩展：

```js
{
  ok: true,
  model: "openai/gpt-4.1",
  content: "...",
  usage: { prompt_tokens: 820, completion_tokens: 160 },
  attempts: [
    { model, ok, status, durationMs, usage, error }
  ],
  totalDurationMs: 33600,
  totalPromptTokens: 2140,
  totalCompletionTokens: 420,
  usageComplete: false
}
```

`realtimeRuleParser` / `coldStartJob` 将 `attempts` 序列化到 `attemptsJson`，把汇总值写入现有 token 字段。

---

## 8. 文案（中英双语键）

英文为源语言；中文写 `public/i18n/optimizer/zh-CN.json`，繁体同步 `zh-TW.json`。

### 8.1 选择器

| 英文键 | 简体中文 | 用途 |
|---|---|---|
| `Select a model or combo` | `选择模型或组合` | 占位 |
| `Models` | `具体模型` | 下拉分组 |
| `Combos` | `组合` | 下拉分组 |
| `Search models or combos…` | `搜索模型或组合…` | 搜索 |
| `No matching models or combos` | `没有匹配的模型或组合` | 搜索空态 |
| `No usable combos` | `暂无可用组合` | 组合空态 |
| `Create a text combo first, then choose it here.` | `请先创建文本/通用组合，再回到这里选择。` | 组合空态引导 |
| `Go to combos` | `前往组合` | 组合空态链接 |
| `Combo has no usable members` | `组合没有可用成员` | 禁用组合提示 |
| `Disabled or unroutable members are skipped.` | `已禁用或不可路由的成员会自动跳过。` | 展开说明 |
| `Nested combos are expanded to concrete models.` | `嵌套组合会展开为具体模型。` | 展开说明 |

### 8.2 候选链与预算

| 英文键 | 简体中文 | 用途 |
|---|---|---|
| `Analysis candidate chain (tried in order)` | `分析候选链（按顺序尝试）` | 预览标题 |
| `Primary` | `主` | 主模型标记 |
| `Fallback {index}` | `备 {index}` | 备选标记 |
| `Per-attempt timeout` | `单次超时` | 预算字段 |
| `Total budget` | `总预算` | 预算字段 |
| `Max attempts` | `最多尝试` | 预算字段 |
| `Max output tokens per attempt` | `每次输出上限` | 预算字段 |
| `A combo is more resilient but slower and costlier: if one model is unavailable it tries the next, up to {attempts} models, about {seconds}s and {tokens} tokens.` | `选组合更稳，但更慢更贵：某个模型不可达时会继续试下一个，最多 {attempts} 个模型、约 {seconds} 秒、约 {tokens} tokens。` | 一句话说明 |
| `A single model is fastest and cheapest; if it is unreachable, analysis is skipped for this round.` | `单个模型最快、最省；该模型不可达时，本轮分析会跳过。` | 单模型说明 |
| `Worst case: about {seconds}s and {tokens} output tokens (input tokens from failed attempts may still be billed).` | `最坏约 {seconds} 秒、约 {tokens} 输出 tokens（失败请求的输入 token 可能仍会计费）。` | 最坏情况 |

### 8.3 组合变更与失败

| 英文键 | 简体中文 | 用途 |
|---|---|---|
| `The combo changed after this chain was saved. Analysis keeps using the saved chain until you sync.` | `组合在保存候选链后已发生变化。同步前，分析仍使用已保存的候选链。` | 变更提示 |
| `Sync latest members` | `同步最新成员` | 变更操作 |
| `The combo was deleted. Analysis keeps using the saved chain.` | `组合已删除，分析仍使用已保存的候选链。` | 删除提示 |
| `Convert to model chain` | `转为模型链` | 删除操作 |
| `All analysis candidates were unreachable; this round was skipped.` | `分析候选全部不可达，本轮已跳过。` | 失败原因 |
| `Analysis budget exhausted; this round was skipped.` | `分析预算已用尽，本轮已跳过。` | 失败原因 |
| `Combo has no usable members. Choose another combo or a single model.` | `组合没有可用成员，请换一个组合或选择单个模型。` | 保存错误 |

### 8.4 记录详情

| 英文键 | 简体中文 | 用途 |
|---|---|---|
| `Hit model` | `命中模型` | 记录概要 |
| `Total tokens` | `总 tokens` | 记录概要 |
| `Attempts` | `尝试明细` | 记录展开 |
| `Usage not returned (may still be billed)` | `未返回用量（可能仍计费）` | 失败尝试 |
| `Target` | `分析目标` | 组合/模型名 |

---

## 9. 影响面

| 文件 | 改动 | 说明 |
|---|---|---|
| `src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js` | 模型/组合选择器、候选链预览、预算字段、组合变更提示；保留现有 `modelOptions` 和 `combos` | 改动集中在 1035-1072 与保存栏 1531-1545 |
| `src/app/(dashboard)/dashboard/optimizer/AnalysisModelPicker.js`（新增） | 可搜索的「具体模型 + 组合」选择器、候选链预览 | 仅本页使用，先不提升 shared |
| `src/app/api/optimizer/route.js` | PATCH 接受组合名，展开为具体模型链；校验媒体组合/空组合；返回 `analysisModel.source`；GET 返回组合成员数/可用数 | 组合展开逻辑放纯函数，路由只编排 |
| `src/lib/optimizer/analysisTarget.js`（新增） | `expandComboToCandidates`：递归展开、去重、过滤禁用/不可路由、最多 5 个、检测循环；`resolveAnalysisTarget` | 供 API 与 UI 共用 |
| `src/lib/db/repos/settingsRepo.js` | 规范化新增字段 `source` / `totalTimeoutMs` / `maxAttempts` / `maxOutputTokens`；保持旧字段兼容 | 不引入新表 |
| `src/lib/optimizer/analysisModelClient.js` | 总预算、最多尝试、每次尝试计时/usage、`attempts[]`、全失败返回明确原因；只接受具体模型 | 不把组合名发给本机入口 |
| `src/lib/optimizer/realtimeRuleParser.js` | 记录 `aiTarget`、`attemptsJson`、汇总 token；新增 `all_candidates_unreachable` / `budget_exhausted` | 现有 `aiModel` 保留 |
| `src/lib/optimizer/coldStartJob.js` | 同实时解析；历史分析也记录尝试明细 | 与实时共用 client |
| `src/lib/optimizer/analysisRecordRepository.js` | 读写 `aiTarget` / `attemptsJson` | 兼容旧记录空值 |
| `src/lib/db/schema.js` + `src/lib/db/migrations/015-optimizer-analysis-attempts.js` | `optimizerAnalysisRecords` 增加 `aiTarget TEXT`、`attemptsJson TEXT` | 只增列，不破坏旧数据 |
| `public/i18n/optimizer/zh-CN.json`、`zh-TW.json` | 新增 §8 词条 | 其他语言回退英文 |
| `tests/unit/optimizer-panel.test.js` | 组合可选、展开预览、预算校验、变更提示 | 组件测试 |
| `tests/unit/optimizer-analysis-model.test.js` | 预算/最多尝试/attempts/全失败 | 运行时测试 |
| `tests/unit/optimizer-api-contract.test.js` | 组合保存展开、媒体组合拒绝、空组合拒绝 | API 契约 |
| `tests/unit/optimizer-analysis-records.test.js` | `attemptsJson` / `aiTarget` 读写与汇总 | 记录测试 |

不涉及 `open-sse/`，不触发引擎白名单检查。

---

## 10. 对既有文档的影响

| 文档/条款 | 现状 | 处理 |
|---|---|---|
| `analysis-model-single-select-v1.0.md` | 基于“禁止组合”的旧稿 | 顶部已标「已作废」，指向本文 |
| `rule-engine-v1.3.md:14` | 旧 v1.3 目标写「分析目标可选模型或组合」 | 与新方向一致（允许组合），但旧 `analysisTarget` schema 仍作废；不要恢复旧结构，按本文的 `analysisModel` 链实现 |
| `docs/验收清单.md §7 OPT-RE07` | 写「分析目标可选择模型或已有组合」，状态已废弃 | 与新方向一致；不需要加“组合已废弃”注记，上一轮误加的注记已撤回 |
| `requirements-v2.md` | 未覆盖分析模型选择与预算 | 已写入 `REQ-05`（见 §13） |
| `docs/验收清单.md §8` | 未覆盖组合分析的预算/记录 | 已写入 `OPT-RE15`（见 §12），状态已实现（提交 `c625a88`） |

**明确撤回**：上一轮按错误前提在 `rule-engine-v1.3.md` 和 `验收清单.md §7` 加的“组合已废弃”注记已撤回，不再保留。

---

## 11. 为什么不是其他做法

| 做法 | 为什么不做 |
|---|---|
| 直接选组合，运行时交给组合路由 | 内部尝试不可见，耗时/token/归因都说不清；组合策略变化会静默改变分析行为 |
| 只允许单模型，用 `fallbackOrder` 兜底 | 用户需要复用已有组合，且组合成员数量、顺序已经在别处维护；强制重建一份链增加负担 |
| 允许组合，但限制为 fallback 策略 | 组合策略可能被用户改成 round-robin/router；分析侧不能依赖组合策略，且仍看不到内部尝试 |
| 组合全部失败后自动用一个全局默认模型 | 越界使用用户没选的模型，成本和范围不可控；不如让用户把兜底模型放进链尾 |
| 不记录尝试明细，只记最终 `aiModel` | 失败尝试的耗时和 token 被隐藏，用户无法判断“为什么这次花了这么多” |

---

## 12. 验收项（提案 `OPT-RE15`）

### 12.1 验收条目

| 编号 | 必须项（用户可观察） | 禁止项 | 验收方式 | 通过判据 |
|---|---|---|---|---|
| OPT-RE15 | AI 分析模型允许选择具体模型或文本/通用组合；组合保存时展开为具体模型候选链；执行有总预算、最多尝试次数和每次输出上限；分析记录能看到命中模型、总 token、每次尝试明细；组合全部不可达时明确跳过本轮 | 禁止把组合名直接发给 `/v1/chat/completions`；禁止无上限串行尝试；禁止组合变更后静默改变分析链；禁止越界调用候选链外的模型；禁止记录只留最终模型而隐藏尝试明细 | 组件测试 + API 契约 + 运行时 fetch spy + 记录详情走查 | 见 12.2～12.7 全部通过 |

### 12.2 UI 验收

- [ ] 下拉同时有「具体模型」和「组合」两段；组合段只出现文本/通用组合，媒体组合不出现。
- [ ] 搜索组合名能命中；组合行显示成员数和可用成员数。
- [ ] 选择组合后显示候选链预览：主模型、备选 1/2/3，顺序与组合成员顺序一致。
- [ ] 组合含禁用/不可路由成员时显示「已跳过 N 个」；零可用成员时该组合禁用。
- [ ] 嵌套组合显示展开后的具体模型；循环嵌套不会死循环。
- [ ] 预算摘要显示“最多尝试 X/Y 个 · 单次 Xs · 总预算 Xs · 每次输出 X tokens”。
- [ ] 一句话说明随选择变化：组合显示“更稳但更慢更贵”，单模型显示“最快最省，不可达则跳过”。
- [ ] 390px 与 1440px 无页面级横向滚动；浅色/暗色正常。

### 12.3 保存与展开验收

- [ ] 选择组合保存后，`analysisModel.model` 为第一个具体模型，`fallbackOrder` 为其余具体模型，`source.type = "combo"` 且记录 `comboName` / `comboUpdatedAt`。
- [ ] 组合成员超过 5 个时只保留前 5 个，页面明确提示“最多 5 个候选”。
- [ ] 媒体组合保存返回 400，并提示“只能选择文本/通用组合”。
- [ ] 组合零可用成员保存返回 400，设置不变。
- [ ] 选择单个模型保存时 `source.type = "model"`，`fallbackOrder` 为空或用户手填的链。
- [ ] 空值保存成功，AI 分析关闭。

### 12.4 运行时验收

- [ ] `callAnalysisModel` 收到的每个候选都是具体模型 ID；fetch spy 断言没有组合名。
- [ ] 5 个候选、`maxAttempts=3` 时最多发 3 次请求，不会跑满 5 次。
- [ ] `totalTimeoutMs=45s` 时，整轮在 45s 左右停止；单次超时不会超过剩余总预算。
- [ ] 第 1 个候选 429、第 2 个成功：`aiModel` 为第 2 个；`attemptsJson` 有 2 条；token 汇总包含两次已知 usage。
- [ ] 全部失败：返回 `all_candidates_unreachable`，不调用候选链外模型，记录可见。
- [ ] 预算耗尽：返回 `budget_exhausted`，记录可见。
- [ ] 失败尝试没有 usage：记录 `null`，页面显示「未返回用量（可能仍计费）」。

### 12.5 组合变更验收

- [ ] 保存组合链后修改组合成员：页面出现「组合已更新」提示，分析仍使用旧链；点击「同步最新成员」后才更新。
- [ ] 删除组合：页面出现「组合已删除」提示，分析仍使用旧链；「转为模型链」后提示消失，链不变。
- [ ] 组合更新但用户不同步：新分析记录的 `attemptsJson` 仍是旧链成员，不静默跟随。

### 12.6 记录验收

- [ ] 记录详情显示命中模型、总 tokens、总耗时、尝试次数。
- [ ] 展开尝试明细，逐条显示模型、状态、耗时、prompt/completion tokens、错误。
- [ ] 组合目标显示 `aiTarget = 组合名`；单模型目标显示模型 ID。
- [ ] 旧记录没有 `attemptsJson` 时页面正常显示，不报错。

### 12.7 回归与验证命令

```bash
cd tests && npx vitest run unit/optimizer-panel.test.js unit/optimizer-analysis-model.test.js unit/optimizer-api-contract.test.js unit/optimizer-analysis-records.test.js
npx eslint src/app/\(dashboard\)/dashboard/optimizer/OptimizerClient.js src/app/api/optimizer/route.js src/lib/optimizer/analysisModelClient.js src/lib/optimizer/analysisTarget.js
npm run check:open-sse
```

- `check:open-sse` 应无新增差异（本设计不改 `open-sse/`）。
- 回归判定使用 `node tests/__baseline__/verify-no-regression.mjs <results.json>`，不以“全绿”为标准。

### 12.8 手工验收路径

1. 创建一个 5 模型文本组合，确认组合段可见、成员数正确。
2. 选择组合，检查候选链顺序、预算摘要和“一句话说明”。
3. 把组合中的一个成员禁用，重新选择/同步，确认预览标记“已跳过”。
4. 保存后手动修改组合成员，刷新页面，确认“组合已更新”提示且分析仍用旧链。
5. 触发一次未命中错误，让前两个成员失败、第三个成功，检查分析记录明细。
6. 让全部成员不可达，确认本轮跳过、记录原因、无候选链外调用。
7. 390px / 1440px、浅色 / 暗色各走一遍。

---

## 13. 已拍板（2026-12-18 用户确认，按建议值实现）

1. **候选链上限 5、默认最多尝试 3、总预算 45s** 是否接受。
   建议接受：与现有 `fallbackOrder` 最多 5 个一致，3 次尝试足以覆盖常见故障，45s 不会把实时解析拖太久。
2. **组合成员快照是否接受**。
   建议接受：可预测成本和模型；组合变更时用“同步最新成员”显式更新，而不是静默跟随。
3. **是否新增 `aiTarget` / `attemptsJson` 两列**。
   建议新增：这是“谁出的、花了多少”唯一可靠的落点；只增列，不破坏旧记录。
4. **`REQ-05` / `OPT-RE15` 是否写入权威文档**。
   建议写入，避免后续又回到“禁止组合”的旧稿。

### 建议写入 `requirements-v2.md` 的 `REQ-05` 草案

> **REQ-05 AI 分析模型允许组合，但必须可预算、可归因**
>
> **必须**
> - 允许选择具体模型或文本/通用组合；组合保存时展开为具体模型候选链，运行时只调用具体模型。
> - 候选链最多 5 个模型；单次超时、总预算、最多尝试次数、每次输出上限可配置并有默认值。
> - 分析记录必须记录实际命中模型、总 token、总耗时和每次尝试明细；失败尝试无 usage 时明确标注。
> - 组合成员变更/删除时提示同步；同步前继续使用保存时的候选链。
> - 全部候选不可达或预算耗尽时跳过本轮分析，不调用候选链外模型，并记录原因。
>
> **禁止**
> - 把组合名直接发给 `/api/v1/chat/completions` 作为分析模型。
> - 无上限串行尝试组合成员。
> - 组合变更后静默改变分析链。
> - 只记录最终模型、隐藏失败尝试的耗时和 token。

### 建议写入 `docs/验收清单.md §8` 的 `OPT-RE15` 草案

即 §12.1 表格内容；通过判据为 §12.2～12.7 全部勾选。

---

## 14. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.0 | 2026-12-18 | 方向修正：允许选择组合；确定“组合作为入口、模型链作为执行”；增加预算、尝试明细、组合快照与全不可达跳过；旧“禁止组合”稿作废 |
| v1.1 | 2026-12-18 | 状态改为已实现；REQ-05 / OPT-RE15 已写入权威文档；实现提交 `c625a88` |
