# OPT-001 AI 分析模型单选化设计 v1.0（禁止选择组合）

> **已作废（2026-12-18 方向修正）**：本文基于“禁止选择组合”的错误前提，整份作废，不再作为设计或实现依据。
> 新设计见 [analysis-model-combo-supported-v1.0.md](./analysis-model-combo-supported-v1.0.md)。
> 本文中的“UI 拦截组合、API 400、运行时过滤组合”等反向约束全部不适用；保留原文仅作追溯。
>
> 状态：已作废。2026-12-18。
> 适用分支：`local/optimizer-v1.8.7-new`。
> 需求依据：用户 2026-12-18 明确口径「基础设置里的 AI 分析模型不能选模型组合，只能选具体模型」。
> 现行需求权威：[requirements-v2.md](./requirements-v2.md)；现行验收权威：[docs/验收清单.md](../../验收清单.md) §8。
> 本文只做产品与交互设计，不包含业务代码实现。

---

## 0. 结论摘要

| 决策 | 结论 |
|---|---|
| 可选范围 | 只允许**单个具体模型**；组合一律不可选、不可输入、不可保存、不可调用 |
| 控件形态 | 基础设置中的「AI 分析模型」由自由输入框改为**可搜索、按供应商分组的单选下拉** |
| 默认值 | **空**。新装、升级后未配置时均为空，表示 AI 分析关闭，不自动预选任何模型 |
| 空态 | 一个可用模型都没有时，控件禁用，显示「暂无可用模型」并引导去添加供应商/自定义模型 |
| 旧组合值 | **首次打开提示重选**：不自动迁移、不自动回退为空、不自动映射到组合成员；重选或清空前阻止保存，运行时不使用组合 |
| 降级模型 | 与主模型受同一约束；`fallbackOrder[]` 中出现组合名时同样报错并阻止保存 |
| 防绕过 | UI 限制 + API 400 + 运行时过滤三层；即使直接改库，也不会向组合发起分析请求 |
| 验收 | 新增提案 `OPT-RE15`，见 §8 |

---

## 1. 现状核实（代码事实，不是印象）

### 1.1 入口与组件

- 页面入口：智能路由页的「基础设置」页签，`src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js:273`
  （`General Settings` 的中文词条为「基础设置」，`public/i18n/optimizer/zh-CN.json:406`）。
- 「AI 分析模型」字段：`OptimizerClient.js:1038-1046`。
- 「分析降级模型」字段：`OptimizerClient.js:1047-1061`。
- 字段建议列表：`<datalist id="optimizer-router-model-options">`，`OptimizerClient.js:1240-1242`。

当前控件**不是真正的下拉选择器**，而是：

```jsx
<input
  list="optimizer-router-model-options"
  value={settings.analysisModel?.model || settings.routerModel || ""}
  onChange={(event) => updateAnalysisModel({ model: event.target.value })}
  placeholder={translate("e.g. provider/model, or leave empty")}
/>
```

`<input list>` 只提供浏览器建议，**不限制用户输入任意字符串**。

### 1.2 取值来源

- 建议列表来自 `modelOptions`：`OptimizerClient.js:917-918`。
- `modelOptions` 的底座是 `/api/optimizer` 返回的 `data.models`；该接口已经排除了组合：
  `src/app/api/optimizer/route.js:55-56`
  ```js
  // 只保留具体模型，避免把组合自身当成评估成员。
  const catalogModels = catalog.filter((model) => model?.id && model.owned_by !== "combo");
  ```
- 组合是单独返回的：`src/app/api/optimizer/route.js:97`（`combos` 字段）。
- 因此：**本分支的下拉建议里不会列出组合项**。这一点与用户直觉可能不同，但代码事实如此。

### 1.3 那为什么现在仍然能选到组合？

有四条实际路径，任意一条都能把组合名写进配置并真的按组合调用：

1. **自由输入**：控件是 `<input list>`，不是 `<select>`。用户手输组合名（例如 `my-combo`）后 `onChange` 直接写入 `analysisModel.model`，没有任何白名单校验。
2. **旧字段带进来**：UI 取值是 `settings.analysisModel?.model || settings.routerModel || ""`（`OptimizerClient.js:1042`）。历史配置如果只在 `routerModel` 里存了组合名，打开页面就会显示为当前值。
3. **降级列表**：`fallbackOrder` 是逗号分隔的自由文本（`OptimizerClient.js:1047-1061`），同样可以输入组合名。
4. **API 直写**：`PATCH /api/optimizer` 只要求 `autoOptimizer` 是对象（`src/app/api/optimizer/route.js:115-121`）；`normalizeAutoOptimizer` 对 `analysisModel.model` / `fallbackOrder` 只做去空白、去重、限 5 个（`src/lib/db/repos/settingsRepo.js:250-272`），**没有校验是否为组合**。

组合名之所以“能跑”，是因为分析客户端把模型名原样发给本机 OpenAI 兼容入口：

- `src/lib/optimizer/analysisModelClient.js:69-74`
  ```js
  const response = await request(`${baseUrl}/api/v1/chat/completions`, {
    method: "POST",
    headers,
    signal: combinedSignal,
    body: JSON.stringify({ model, stream: false, max_tokens: maxTokens, messages }),
  });
  ```
- `/v1/models` 会把组合名也作为模型 ID 暴露，`owned_by` 为 `"combo"`：
  `src/app/api/v1/models/route.js:603-633`。
- 所以 `model: "my-combo"` 是合法请求，会进入组合路由（fallback / round-robin / router 等），而不是单模型调用。

**结论**：当前不是“下拉里点了组合”，而是“控件允许自由文本 + 后端不校验 + 本机入口接受组合名”。只把下拉选项里的组合去掉，并不能解决问题；必须同时限制输入形态、保存校验和运行时调用。

### 1.4 当前默认值怎么来的

- 默认配置：`src/lib/db/repos/settingsRepo.js:14-18`
  ```js
  export const DEFAULT_AUTO_OPTIMIZER = {
    enabled: false,
    routerModel: "",
    analysisModel: { model: "", fallbackOrder: [], timeoutMs: 0 },
  ```
  新装默认 `enabled: false`、主模型为空、降级列表为空。
- UI 显示值：`settings.analysisModel?.model || settings.routerModel || ""`（`OptimizerClient.js:1042`）。两者都为空时就是空字符串。
- 运行时解析：`resolveAnalysisModelConfig`（`src/lib/optimizer/analysisModelClient.js:113-126`）
  ```js
  model: analysis.model || settings.routerModel || ""
  ```
  即：新字段为空时，会回退到旧字段 `routerModel`。
- 代码中没有“自动挑第一个模型”或“自动挑默认模型”的逻辑。默认值就是空，AI 分析关闭。

### 1.5 已保存的组合值存在哪张表、哪个字段

配置不是单独列，而是整份 JSON：

- 表：SQLite `settings`，固定单行 `id = 1`。
  表结构：`src/lib/db/schema.js:28-33`
  ```js
  settings: {
    columns: {
      id: "INTEGER PRIMARY KEY CHECK (id = 1)",
      data: "TEXT NOT NULL",
    },
  }
  ```
- 列：`data`（JSON 文本）。
- 字段路径：
  - 主分析模型：`data.autoOptimizer.analysisModel.model`
  - 降级顺序：`data.autoOptimizer.analysisModel.fallbackOrder[]`
  - 旧兼容字段：`data.autoOptimizer.routerModel`
- 写入入口：`updateSettings` 对 `settings` 表做 `INSERT ... ON CONFLICT(id) DO UPDATE`，`src/lib/db/repos/settingsRepo.js:491-515`。
- 组合定义本身在 `combos` 表：`name TEXT UNIQUE NOT NULL`，`src/lib/db/schema.js:97-107`；判断一个值是不是组合，用 `getCombos()` 返回的 `name` 集合。
- 运行记录里还会记录实际使用的模型：`optimizerAnalysisRecords.aiModel`（迁移 `src/lib/db/migrations/012-optimizer-analysis-records.js:29`），用于排查“这次到底是哪个模型分析的”。

---

## 2. 设计决策与理由

### 2.1 决策：AI 分析模型只允许单个具体模型

**具体模型**的定义（三项同时满足）：

1. 出现在 `/api/optimizer` 的 `models[]` 中；
2. `owned_by !== "combo"`（不是组合）；
3. 当前可路由、未被手动禁用。

**组合**的定义：

- 出现在 `combos` 表中，名字等于 `combos.name`；在 `/v1/models` 中以 `owned_by: "combo"` 暴露。

### 2.2 为什么组合不适合作为分析模型

规则解析是**单点、单次、结构化输出**的调用，不是普通聊天：

1. **调用契约是单模型**
   `realtimeRuleParser` 只发起一次 `callAnalysisModel`，要求返回一段可解析的 JSON，再交给 `validateInductionOutput` 校验。
   组合会在中间再加一层路由：先决定用哪个成员，失败再换下一个，甚至可能经过 router 决策模型。这条链路不受分析器控制。

2. **耗时不可控**
   当前每次尝试默认 20 秒超时（`DEFAULT_ANALYSIS_TIMEOUT_MS`，`analysisModelClient.js:6`）。
   单模型最坏是一次超时；组合最坏是“成员数 × 每次超时”，还可能叠加 router 决策耗时。实时错误解析虽然异步执行，但拖得越久，规则越晚生效。

3. **token 不可预估**
   每次降级都会把同一段分析 prompt 重新发给下一个成员。组合成员数、失败次数、是否触发 router 都由组合配置决定，用户在设置页看不到一个确定的 token 上限。
   `analysisModel.fallbackOrder` 已经提供了显式、可审计、最多 5 个的降级路径，不需要再用组合叠一层。

4. **说不清规则是哪个模型得出的**
   `callAnalysisModel` 返回的 `aiModel` 是“最后成功的那个成员”。同一个组合今天可能由 A 回答、明天由 B 回答；规则质量、格式遵守度、置信度都不可比，排查时也无法稳定归因。

5. **格式失败概率被放大**
   分析 prompt 要求严格 JSON。不同成员对指令的遵守程度不同，组合让“这次用哪个模型”变成随机因素；一旦某个成员输出格式不对，分析记录只会留下一次失败，用户很难知道是组合里的谁导致的。

6. **组合会被用户或优化器改动**
   组合成员、顺序、策略随时可能被编辑；分析行为会跟着静默变化。分析模型需要稳定，不能跟着另一个可变配置漂移。

**一句话**：分析模型要的是“一个确定的大脑”；组合是“排队换人”，两者语义冲突。

### 2.3 决策：允许空值，空值表示 AI 分析关闭

- 空值是合法状态，不是错误。
- 未选择模型时，实时错误只走本地模板/规则，不调用 AI，不消耗 token。
- 不因为“目录里只有一个模型”就自动选中它；是否让 AI 参与分析必须由用户显式选择。

---

## 3. 交互形态

### 3.1 控件结构

把当前的 `<input list>` 替换为**单选模型下拉**（本页专用组件，建议命名 `SingleModelSelect`）：

- 触发器：显示当前模型完整 ID；未选择时显示占位文案。
- 点击后展开浮层：顶部固定搜索框，下面按供应商分组，组内列出具体模型。
- 不提供自由输入；用户只能从列表中选择，或选择“不启用 AI 分析”。
- 复用现有 `Popover` / `MenuItem` 的视觉语言（`src/shared/components/PopoverMenu.js`），不引入新图片、字体或第三方组件库。

### 3.2 视觉规格

| 元素 | 规格 |
|---|---|
| 触发器高度 | 36px（`h-9`），与当前 `inputClassName` 一致 |
| 触发器圆角 | 8px（`rounded-lg`） |
| 触发器边框 | 1px `--color-border`；聚焦时 `brand-500/60` + 2px `brand-500/10` ring |
| 触发器背景 | `--color-surface-2` 60% 透明 |
| 触发器内边距 | 左右 12px（`px-3`） |
| 触发器字号 | 14px（`text-sm`），颜色 `--color-text-main` |
| 右侧图标 | Material Symbols `expand_more`，18px，`text-text-muted` |
| 已选文本 | 单行截断，`title` 显示完整 ID |
| 下拉浮层 | `rounded-xl`（12px），1px `border-border`，`bg-surface/95`，`backdrop-blur`，`shadow-xl`，`p-1`，`mt-1.5`（6px） |
| 下拉宽度 | 与触发器同宽；最小 280px，最大 420px；390px 视口下 `calc(100vw - 32px)` |
| 下拉最大高度 | 320px，内部滚动 |
| 搜索框 | 高 32px（`h-8`），`rounded-lg`，左侧 `search` 图标 16px，`pl-8 pr-3`，12px 字号 |
| 分组标题 | 粘性置顶，`px-2 py-1`，11px `text-text-muted`；供应商显示名 + 数量徽标（`rounded bg-surface-3 px-1.5 text-[10px]`） |
| 选项行 | `min-h-8`（32px），`px-2.5 py-2`，`rounded-lg`，12px |
| 选项主文本 | 模型显示名或模型 ID，12px `font-medium text-text-main` |
| 选项副文本 | 完整 ID，11px `font-mono text-text-muted`；与主文本相同时省略 |
| 选中态 | `bg-brand-500/10 text-brand-600` + 右侧 `check` 图标 16px |
| 悬停态 | `bg-black/[0.04]`，暗色 `bg-white/[0.06]` |
| 错误态 | 触发器边框 `red-500/50`，下方 12px 红字 + `error` 图标 14px |
| 禁用态 | `opacity-50`，`cursor-not-allowed`，不展开浮层 |
| “单模型”徽标 | 标签右侧 10px 中性徽标：`rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-text-muted` |

颜色一律使用现有 Tailwind token（`brand` / `surface` / `border` / `text-*` / 状态色），不新增硬编码色值；暗色模式由现有 token 自动切换。

### 3.3 分组与搜索

- **分组**：按供应商显示名分组，使用现有 `providerDisplayName(pid)`（`OptimizerClient.js:335-339`）。
- **组顺序**：按供应商显示名 `localeCompare` 升序；当前已选模型所在的组置顶。
- **组内顺序**：当前选中项置顶，其余按模型显示名/ID 升序。
- **搜索匹配**：模型 ID、模型显示名、供应商 ID、供应商显示名，全部不区分大小写。
- **搜索时**：保留分组标题；没有命中的组不显示；搜索词不清空已选值。
- **搜索无结果**：浮层内显示 `search_off` 图标 + 「没有匹配的模型」+「清除搜索」按钮。
- **清空搜索**：点击后焦点回到搜索框，列表恢复全量。
- **组合不可见**：组合名不进入任何分组，也不会被搜索命中；即使用户搜索组合名，也只能看到「没有匹配的模型」。

### 3.4 状态定义

| 状态 | 触发条件 | 表现 |
|---|---|---|
| 未选择（默认） | `analysisModel.model` 为空，且没有旧值 | 占位「未选择 — AI 分析关闭」；触发器正常可点 |
| 已选择 | 值命中 `models[]` 且可路由、未禁用 | 显示完整模型 ID；可重新选择或清空 |
| 展开 | 点击触发器 | 浮层打开，搜索框自动聚焦 |
| 搜索无结果 | 搜索词无命中 | 「没有匹配的模型」+「清除搜索」 |
| 加载中 | `/api/optimizer` 首次加载中 | 触发器禁用，占位「正在加载模型…」 |
| 加载失败 | 页面已有 `loadError` | 保留上次成功值；触发器禁用；沿用页面顶部错误条 + 「立即重试」 |
| 无可用模型 | `models[]` 去掉禁用/不可路由后为空 | 触发器禁用，占位「暂无可用模型」；下方 11px 提示 + 「前往供应商」链接 |
| 历史组合值 | 当前值命中 `combos.name` | 触发器红框，显示「需要重新选择」；字段下方红色错误；卡片顶部琥珀提示条 |
| 历史失效值 | 当前值既不是组合，也不在 `models[]` 中 | 同“历史组合值”，但文案改成“模型不存在或不可用” |
| 历史禁用值 | 命中 `models[]`，但 `disabled` 或 `notRoutable` | 触发器红框，显示“该模型已禁用或不可路由”，要求重选；不阻止用户清空 |
| 保存中 | `busy === "save"` | 控件禁用，防止保存期间改值 |

补充：

- **AI 总开关关闭时，本控件不禁用**。用户可以先配置模型，再打开总开关；否则会被迫先开 AI 才能选模型。
- **不因总开关关闭而清空已选值**。
- 空值不需要“错误提示”；只有历史组合/失效值才进入错误态。

### 3.5 默认值

- 新装：空。
- 升级后：
  - `analysisModel.model` 有值 → 原样展示；
  - `analysisModel.model` 为空、`routerModel` 有值 → 展示 `routerModel`，并标记「旧配置」；保存时收敛到 `analysisModel.model`，同时把 `routerModel` 置空；
  - 两者都为空 → 空。
- 不自动选第一个模型；不自动选评分最高的模型；不自动选适配器默认模型。
- 用户打开 AI 总开关但未选模型时，在字段下方显示 11px 琥珀提示：「未选择分析模型，AI 分析不会运行」，不阻止保存。

### 3.6 降级模型（`fallbackOrder`）

降级模型不是本次的主选择器，但必须受同一约束，否则组合会从降级路径漏进来。

- 保留现有逗号分隔输入形态，不改成多选控件，减少改动面。
- 失焦时拆分、去空白、去重、去掉主模型、最多 5 个（沿用现有逻辑）。
- 逐项校验：
  - 命中组合名 → 该项标红，显示错误「降级模型必须是具体模型，不能是组合：{names}」，阻止保存；
  - 不在 `models[]` 或已禁用 → 显示「该模型不可用」，阻止保存；
  - 全部通过才写回。
- 降级模型同样按顺序尝试；它是**唯一支持的降级机制**，不要再用组合提供第二层降级。

### 3.7 保存行为

- 保存前做本地校验：
  - 主模型是组合 → 阻止保存，滚动到字段并聚焦；
  - 主模型是失效/禁用模型 → 阻止保存；
  - 降级列表含组合/失效模型 → 阻止保存；
  - 主模型为空 → 允许保存（AI 分析关闭）。
- 保存按钮在存在上述错误时 `disabled`，并在按钮旁/悬浮提示说明「请先处理分析模型」。
- 服务端仍要独立校验，不能依赖前端（见 §6）。
- 保存成功后：
  - `analysisModel.model` 写入选中的具体模型；
  - `analysisModel.fallbackOrder` 写入校验后的列表；
  - `routerModel` 置空，避免旧值在下次读取时“复活”；
  - 清除历史组合提示。

---

## 4. 已保存为组合的旧值怎么处理

### 4.1 选定方案：首次打开提示重选

明确选择：**首次打开提示重选**。不做数据库迁移、不自动回退为空、不自动映射到组合成员。

理由：

- **不自动迁移到成员**：组合可能有多个成员，自动选第一个会改变用户实际使用的模型、成本和能力，属于静默改写。
- **不自动清空**：静默清空会让 AI 分析悄悄停掉，用户不知道为什么规则不再更新。
- **不保留可用**：组合继续跑就是本次要修的问题。
- **提示重选**：把选择权交还用户，同时让运行时立即停用组合，避免继续产生不可控调用。

### 4.2 检测顺序

打开基础设置时，按以下顺序得到“当前保存值”：

1. `settings.analysisModel.model`（新字段优先）；
2. 为空时取 `settings.routerModel`（旧字段）；
3. 都为空 → 未选择。

然后判断：

- 命中 `combos[].name` → **历史组合值**；
- 未命中组合，但不在 `models[]` 中 → **历史失效值**；
- 命中 `models[]`，但 `disabled` 或 `notRoutable` → **历史禁用值**；
- 其余 → 正常已选择。

### 4.3 UI 表现

在「AI 分析与自动化」卡片内、分析方式区域上方显示琥珀色提示条（复用现有 `loadError` 提示条样式，`OptimizerClient.js:1007-1013`）：

> 已保存的分析模型是组合「{name}」。组合不能用于分析，AI 分析已停用。请选择一个具体模型。

右侧/下方两个操作：

- **选择具体模型**：打开下拉并聚焦；
- **清空分析模型**：把值置为空（等价于关闭 AI 分析），提示条消失，允许保存。

字段本身：

- 触发器红框；
- 显示文本「需要重新选择」+ 原组合名（11px 辅助行）；
- 下方红色错误：「组合「{name}」不能作为分析模型，请选择一个具体模型。」
- 保存按钮禁用，直到重选或清空。

失效值/禁用值的提示条文案分别改为：

- 「已保存的分析模型不存在或不可用，请重新选择。」
- 「已保存的分析模型当前已禁用或不可路由，请重新选择。」

### 4.4 运行时行为（防止提示前继续跑组合）

仅靠 UI 提示不够：用户可能不打开设置页，或者直接改库。运行时必须 fail closed：

- `resolveAnalysisModelConfig` 解析出候选后，过滤掉命中 `combos.name` 的项；
- 如果主模型被过滤、降级列表还有具体模型，则只使用具体模型；
- 如果全部被过滤，本次分析返回 `skipped_no_model` / `analysis_model_rejected_combo`，**不发起任何上游请求**；
- 分析记录写入失败原因，便于用户看到“为什么没分析”。

### 4.5 用户动作后的数据变化

| 用户动作 | 数据变化 | 结果 |
|---|---|---|
| 选择一个具体模型 | `analysisModel.model = 新模型`；`routerModel = ""` | 提示消失，可保存；运行时用新模型 |
| 点击「清空分析模型」 | `analysisModel.model = ""`；`routerModel = ""` | 提示消失，可保存；AI 分析关闭，0 token |
| 不做任何操作，只改其他设置 | 不写库 | 保存被阻止，提示仍显示 |
| 直接调 API 传组合 | 服务端 400 | 设置不变，返回字段错误 |

### 4.6 不新增数据库迁移

- 不新增 migration 文件。
- 不批量改写 `settings.data`。
- 不改表结构。
- 只在读取时做校验、在保存时收敛字段；这是“读取提示 + 写入校验”，不是数据迁移。

---

## 5. 文案（中英双语键）

英文是源语言；中文写入 `public/i18n/optimizer/zh-CN.json`，繁体同步写入 `zh-TW.json`。其余语言按现有机制回退英文。

### 5.1 字段与提示

| 英文键（源文案） | 简体中文 | 用途 |
|---|---|---|
| `AI analysis model` | `AI 分析模型` | 字段名，保留现有键 |
| `Single model` | `单模型` | 字段名右侧徽标 |
| `A single concrete model used only when a real-time error matches no template or rule, and by manual history analysis. Combos are not allowed: they queue multiple models, making latency and token use unpredictable and hiding which model produced the rule. Leave empty to run local rules only.` | `仅用于实时错误未命中模板或规则、以及手动历史分析。只能选单个具体模型，不能选组合：组合会排队调用多个模型，耗时和 token 不可预估，也说不清规则来自哪个模型。留空则只运行本地规则。` | 字段提示 |
| `Select a model` | `选择模型` | 触发器占位/无障碍标签 |
| `Not selected — AI analysis is off` | `未选择 — AI 分析关闭` | 空值占位 |
| `Disable AI analysis` | `不启用 AI 分析` | 下拉顶部清空项 |
| `Search models or providers…` | `搜索模型或供应商…` | 搜索框 |
| `No matching models` | `没有匹配的模型` | 搜索无结果 |
| `Clear search` | `清除搜索` | 搜索无结果操作 |
| `Loading models…` | `正在加载模型…` | 加载态 |
| `No models available` | `暂无可用模型` | 无模型占位 |
| `Add a provider or a custom model first, then choose the analysis model.` | `请先添加供应商或自定义模型，再选择分析模型。` | 无模型引导 |
| `Go to providers` | `前往供应商` | 无模型引导链接 |
| `Up to 5 fallback models; duplicates and the primary model are removed.` | `最多 5 个降级模型；重复项和主模型会自动移除。` | 降级字段提示 |
| `Select a model before enabling AI analysis, or AI analysis will not run.` | `启用 AI 分析前请选择模型，否则 AI 分析不会运行。` | 总开关开启但未选模型 |

### 5.2 错误与旧值提示

| 英文键（源文案） | 简体中文 | 用途 |
|---|---|---|
| `Combo "{name}" cannot be used as the analysis model. Choose one concrete model.` | `组合「{name}」不能作为分析模型，请选择一个具体模型。` | 字段级错误 |
| `Analysis model must be a concrete model, not a combo.` | `分析模型必须是具体模型，不能是组合。` | API 错误 / 通用错误 |
| `The saved analysis model is a combo. Choose a concrete model; AI analysis stays off until you do.` | `已保存的分析模型是组合。请选择一个具体模型；在此之前 AI 分析不会运行。` | 历史组合提示条 |
| `The saved analysis model no longer exists or is unavailable. Choose another model.` | `已保存的分析模型不存在或不可用，请重新选择。` | 历史失效提示条 |
| `The saved analysis model is currently disabled or unroutable. Choose another model.` | `已保存的分析模型当前已禁用或不可路由，请重新选择。` | 历史禁用提示条 |
| `This model is disabled or unroutable. Choose another model.` | `该模型已禁用或不可路由，请选择其他模型。` | 已选值失效错误 |
| `Fallback models must be concrete models, not combos: {names}` | `降级模型必须是具体模型，不能是组合：{names}` | 降级列表错误 |
| `Please resolve the analysis model first.` | `请先处理分析模型。` | 保存按钮禁用提示 |
| `Legacy value` | `旧配置` | 旧 `routerModel` 标记 |

### 5.3 服务端错误映射

沿用现有后端中文错误 → 前端英文键的映射方式（`OptimizerClient.js:27-55` 的 `SERVER_MESSAGE_KEYS`），新增：

```js
"分析模型必须是具体模型，不能是组合": "Analysis model must be a concrete model, not a combo",
```

API 返回建议：

```json
{
  "error": "分析模型必须是具体模型，不能是组合",
  "field": "analysisModel.model",
  "invalid": ["my-combo"]
}
```

状态码 `400`；不写库。

---

## 6. 影响面

### 6.1 文件改动

| 文件 | 改动 | 风险/说明 |
|---|---|---|
| `src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js` | 替换主模型 `<input list>` 为 `SingleModelSelect`；降级输入增加校验；历史组合提示条；保存前校验与按钮禁用；保存时清空 `routerModel` | 页面主文件，改动集中在 1035-1072 与保存栏 1531-1545 |
| `src/app/(dashboard)/dashboard/optimizer/SingleModelSelect.js`（新增） | 可搜索、按供应商分组的单选下拉；支持空值、禁用、错误、无模型状态；键盘与 aria | 仅本页使用，先不提升为 shared；视觉复用 `Popover` |
| `src/app/api/optimizer/route.js` | PATCH 前校验 `analysisModel.model`、`routerModel`（新字段为空时的实际生效值）与 `fallbackOrder`；组合/非法值返回 400；不写库 | 不能让 API 成为绕过入口 |
| `src/lib/optimizer/analysisModelPolicy.js`（新增或并入现有模块） | 纯函数：`isComboName`、`validateAnalysisModelSelection`、`filterAnalysisCandidates` | 供 API、UI 服务端、运行时共用同一判定 |
| `src/lib/optimizer/analysisModelClient.js` | 候选解析后过滤组合；全被过滤时返回 `analysis_model_rejected_combo`；不发起请求 | 运行时兜底，防直接改库 |
| `src/lib/optimizer/realtimeRuleParser.js` | 读取设置时一并拿到组合名集合；调用前过滤；记录拒绝原因 | 复用 30 秒设置缓存，避免热路径新增查询 |
| `src/lib/optimizer/coldStartJob.js` | 与实时解析同一套候选过滤 | 手动历史分析也不能走组合 |
| `src/lib/db/repos/settingsRepo.js` | 保持 `analysisModel` 规范化；保存收敛时允许 `routerModel` 置空；不在此处引入组合表依赖 | 纯设置层不查 `combos` |
| `public/i18n/optimizer/zh-CN.json` | 新增 §5 词条 | 与现有词条风格一致 |
| `public/i18n/optimizer/zh-TW.json` | 同步新增 §5 词条 | 繁体同步 |
| `tests/unit/optimizer-panel.test.js` | 下拉只列具体模型、搜索组合无结果、旧组合提示、保存阻止、清空恢复 | 组件测试 |
| `tests/unit/optimizer-settings.test.js` | 保存 `routerModel` 收敛、`analysisModel` 旧值读取 | 纯函数测试 |
| `tests/unit/optimizer-analysis-model.test.js` | 候选过滤组合、全过滤不发请求、降级只用具体模型 | 运行时测试 |
| `tests/unit/optimizer-api-contract.test.js` | PATCH 组合返回 400、设置不变 | API 契约测试 |

不涉及 `open-sse/`，不触发引擎白名单检查。

### 6.2 对既有条款的影响

| 条款 | 现状 | 影响 |
|---|---|---|
| `docs/plans/OPT-001-auto-optimizer/rule-engine-v1.3.md:14` | 用户原始目标第 4 条写「分析目标可选模型或组合」 | 与本次口径直接冲突；该文档已整体作废，但“锁定”措辞容易被误读，建议加注「其中‘或组合’已废弃」 |
| `rule-engine-v1.3.md:149、209、241-246、440` | 设计 `analysisTarget.type` 为 `"model"` / `"combo"`，组合取第一个成员 | 与本次冲突；文档已作废，建议在对应段落标「已废弃」 |
| `docs/plans/OPT-001-auto-optimizer/plan.md:45-46` | 写「支持 targetType=model/combo」 | 同上；plan 顶部已声明 v1.3 作废，但文件级表格仍可能被照抄 |
| `docs/验收清单.md §7 OPT-RE07`（第 420 行） | 「分析目标可选择模型或已有组合」，状态已废弃 | 不构成现行冲突；建议在该行备注「组合选项随 2026-12-18 口径一并废弃」 |
| `docs/plans/OPT-001-auto-optimizer/review-v1.4-requirements.md:49` | OPT-RE07 写「可选模型或已有组合」，状态不通过 | 历史评审，已被 requirements-v2 取代；不需要改，但不要据此恢复组合 |
| `requirements-v2.md` REQ-01 | 禁止为旧字段做兼容映射/回退/双写 | 本设计的「旧 `routerModel` 仅用于首次展示」需要在实现说明中写清：它不是运行时回退，保存后清空；若严格执行 REQ-01，应另开任务移除 `routerModel` |
| `docs/验收清单.md §8` | OPT-RE10～RE14 未覆盖分析模型选择 | 建议新增 `OPT-RE15`（见 §8），不改旧编号 |

**建议修订（不静默覆盖）**：

1. 在 `rule-engine-v1.3.md` 第 4 条后（第 14 行）加一句：
   > 2026-12-18 补充：分析目标仅允许具体模型；「或组合」作废，理由见 `analysis-model-single-select-v1.0.md`。
2. 在 `docs/验收清单.md` OPT-RE07 状态列补一句：
   > 组合选项随 2026-12-18 口径一并废弃。
3. 在 `requirements-v2.md` 增加 `REQ-05`（提案，见 §9）。

---

## 7. 为什么不是另外几种方案

| 方案 | 为什么不选 |
|---|---|
| 仍然允许组合，但限制成员数/超时 | 只降低概率，不解决“多模型排队、token 不可预估、无法归因”的语义问题 |
| 允许组合，但内部固定取第一个成员 | 用户以为选的是组合，实际只用一个成员；组合编辑后行为静默变化，且文案欺骗 |
| 保存时自动把组合改成第一个成员 | 静默改变模型、成本和能力；不同组合的第一个成员可能不可用 |
| 保存时自动清空组合值 | AI 分析静默停用，用户不知道规则为什么不再更新 |
| 只做 API 校验，不改 UI | 用户仍可输入并看到保存成功（前端草稿），体验割裂；且旧值仍会显示为可用 |
| 只做 UI 限制，不做运行时过滤 | 直接改库、旧版本回写、其他 API 仍可绕过；组合仍会被调用 |

---

## 8. 验收项（提案 `OPT-RE15`）

### 8.1 验收条目

| 编号 | 必须项（用户可观察） | 禁止项 | 验收方式 | 通过判据 |
|---|---|---|---|---|
| OPT-RE15 | 基础设置的「AI 分析模型」只能选择单个具体模型；下拉按供应商分组、可搜索；组合名不出现在列表、搜索不到、不能输入；空值表示 AI 分析关闭；历史组合值首次打开提示重选；API 与运行时都拒绝组合 | 禁止下拉/搜索出现组合项；禁止自由文本保存任意模型名；禁止自动把组合映射到成员或静默清空；禁止通过 `routerModel` / `fallbackOrder` 绕过；禁止对组合发起分析请求或消耗 token | 组件测试 + API 契约测试 + 运行时 fetch spy + 页面截图/DOM 检查 | 见 8.2～8.7 全部通过 |

### 8.2 UI 验收

- [ ] 打开「基础设置 → AI 分析模型」，下拉只出现 `models[]` 中的具体模型；组合名一个都不出现。
- [ ] 在搜索框输入任意组合名，结果为「没有匹配的模型」，没有可选行。
- [ ] 控件没有自由文本输入入口；点击选项只能选中列表中的模型。
- [ ] 分组标题显示供应商友好名和数量；390px 宽度下不出现页面级横向滚动。
- [ ] 选中项显示完整模型 ID；长 ID 截断且 `title` 可见完整值。
- [ ] 键盘可用：Enter/空格打开、上下键移动、Enter 选择、Esc 关闭；读屏能读出当前值和选项。
- [ ] 暗色模式与浅色模式都使用现有 token，无硬编码颜色。

### 8.3 默认值与空态验收

- [ ] 新装环境：字段为空，显示「未选择 — AI 分析关闭」；不会自动选中第一个模型。
- [ ] 目录中只有一个模型：仍然为空，不自动选中。
- [ ] 一个可用模型都没有：控件禁用，显示「暂无可用模型」+「前往供应商」链接；链接可跳转 `/dashboard/providers`。
- [ ] 加载中显示「正在加载模型…」；加载失败保留上次值并显示页面重试入口。
- [ ] 空值保存成功；分析路径返回 `skipped_no_model`，上游调用数为 0。

### 8.4 旧值验收

- [ ] 预置 `analysisModel.model = "my-combo"`（`my-combo` 为真实组合）：首次打开基础设置，出现琥珀提示条；字段红框；保存按钮禁用。
- [ ] 点击「选择具体模型」直接打开下拉；选择一个具体模型后提示消失，保存成功。
- [ ] 点击「清空分析模型」后值为空，提示消失，保存成功；`routerModel` 同时被清空。
- [ ] 预置 `routerModel = "my-combo"` 且 `analysisModel.model` 为空：同样触发提示；保存时写入 `analysisModel.model` 并清空 `routerModel`。
- [ ] 预置组合名但组合已删除：显示「不存在或不可用」提示，不误报为组合。
- [ ] 不做任何操作直接保存其他设置：请求被阻止，不落库，提示仍在。

### 8.5 API 验收

- [ ] `PATCH /api/optimizer` 传 `analysisModel.model = "my-combo"` 返回 400，响应含 `field` / `invalid`；`settings` 表内容不变。
- [ ] `analysisModel.model` 为空、`routerModel = "my-combo"` 时返回 400；不能靠旧字段绕过。
- [ ] `analysisModel.fallbackOrder` 含组合名返回 400，列出非法项；合法项不被部分写入。
- [ ] 传具体模型返回 200，`analysisModel.model` 正确落库，`routerModel` 被置空。
- [ ] 传空字符串返回 200，表示关闭 AI 分析。

### 8.6 运行时验收

- [ ] 直接把 `settings.data` 改成组合名后触发一次未命中错误：`callAnalysisModel` 不向 `/api/v1/chat/completions` 发送组合名；记录 `analysis_model_rejected_combo`；上游请求数为 0。
- [ ] 主模型为组合、`fallbackOrder` 为具体模型：只调用具体模型；不调用组合。
- [ ] 主模型和降级全部为组合：返回 `skipped_no_model`，不发请求。
- [ ] 正常具体模型：仍然只发一次请求，`aiModel` 稳定为该模型；`usage` 正常记录。
- [ ] `coldStartJob` 手动历史分析同样不调用组合。

### 8.7 回归与验证命令

```bash
cd tests && npx vitest run unit/optimizer-panel.test.js unit/optimizer-settings.test.js unit/optimizer-analysis-model.test.js unit/optimizer-api-contract.test.js
npx eslint src/app/\(dashboard\)/dashboard/optimizer/OptimizerClient.js src/app/api/optimizer/route.js src/lib/optimizer/analysisModelClient.js
npm run check:open-sse
```

- `check:open-sse` 应无新增差异（本设计不改 `open-sse/`）。
- 需要判定整体回归时，使用 `node tests/__baseline__/verify-no-regression.mjs <results.json>`，不以“全绿”作为标准。

### 8.8 手工验收路径

1. 新建空库，打开基础设置：确认默认空、无模型时禁用与引导。
2. 配置一个供应商，确认下拉出现该供应商分组和具体模型。
3. 创建一个组合，确认组合名不出现在下拉、搜索不到。
4. 用 API 直接写组合，刷新页面：确认提示条、红框、保存禁用。
5. 选择具体模型保存，直接改库为组合后触发错误：确认运行时不发组合请求。
6. 390px 与 1440px 各检查一次，浅色/暗色各检查一次。

---

## 9. 待拍板

1. **是否把 `REQ-05` 写入 `requirements-v2.md`、把 `OPT-RE15` 写入 `docs/验收清单.md §8`。**
   建议：写入。否则本设计只是提案，后续实现仍可能被旧 v1.3 的“支持组合”段落误导。
2. **旧 `routerModel` 的清退是否单独立项。**
   建议：单独立项，按 `requirements-v2.md` REQ-01 彻底移除；本次只做“首次展示 + 保存收敛 + 运行时过滤”，不扩大改动面。
3. **降级模型是否也改成多选控件。**
   建议：本次不改控件，只做严格校验；因为降级顺序有意义，现有逗号输入更直接，改成多选还要额外设计排序交互。

### 建议写入 `requirements-v2.md` 的 `REQ-05` 草案

> **REQ-05 AI 分析模型仅允许具体模型**
>
> **必须**
> - 基础设置的 AI 分析模型只允许选择单个具体模型；不提供组合选项，也不接受组合名输入。
> - `analysisModel.model` 与 `analysisModel.fallbackOrder[]` 都不得包含组合名；API 保存时校验并拒绝。
> - 运行时解析分析候选时过滤组合；全部被过滤时不发起 AI 请求，并记录明确原因。
> - 历史组合值首次打开设置页时提示重选；不自动迁移、不自动映射成员、不静默清空。
> - 未选择模型时 AI 分析关闭，不消耗 token。
>
> **禁止**
> - 下拉、搜索或自由输入出现组合。
> - 通过 `routerModel`、`fallbackOrder` 或其他旁路把组合送入分析调用。
> - 为组合分析产生 token 或把组合成员作为隐式默认值。

### 建议写入 `docs/验收清单.md §8` 的 `OPT-RE15` 草案

即 §8.1 表格内容；通过判据为 §8.2～8.7 全部勾选。

---

## 10. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.0 | 2026-12-18 | 初稿：核实当前自由输入与后端不校验的现状；确定单选、默认空、首次打开提示重选、三层防绕过；给出中英文案与 `OPT-RE15` 验收提案 |
