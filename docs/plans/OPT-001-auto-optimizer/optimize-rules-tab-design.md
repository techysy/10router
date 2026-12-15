# 优化器 Rules Tab 重构 —— 设计说明（2026-12-14）

> 目标读者：其他 AI 评审者。本文档聚焦**两个决策**：① Rules tab UI 扁平化重构 ② 规则 schema 从模型级改为纯 provider 级。评审范围限于交互方案和运行时语义是否合理。

---

## 1. 需求背景

### 1.1 功能定位（评审基线）

优化器是**前置故障过滤器**，不是决策模型：
- 解决的是限流（429/Retry-After/队列/锁定）、token 失效（401/403）这类**会导致请求撞墙**的粗粒度故障
- 后置到代理层的 fallback / round-robin / router，**不接管精细模型选择**
- 动作粒度：`exclude`（移出首选、后置到完整 fallback 尾部）/ `avoid` / `prefer` / `observe`
- 运行时：fail-open——全部排除时恢复完整候选，不会导致请求直接失败

### 1.2 原始问题

Rules tab 原来的 UI：

```
Rules Tab
├─ Card A: 历史日志扫描控制
└─ Card B: 可配置请求策略
   └─ 手动规则列表
      └─ [查看规则详情 ▾] ← 内层折叠（已删除）
```

同时，规则 schema 是**模型级**的：
```js
rule = { models: ["openai/gpt-4o", "openai/gpt-4o-mini"], ... }
```

用户反馈两个问题：
1. UI 内层折叠冗余，所有字段应直接可见
2. 模型级 schema 太精确——用户想"对 OpenAI 整体降权"，得手动敲一堆具体模型名

### 1.3 两个决策

| # | 决策 | 变更 |
|---|------|------|
| **D1** | UI 扁平化 + 按供应商分组展示 | 删除内层折叠，只有卡片展开这一级；按 provider 友好名分组 |
| **D2** | schema 改为纯 provider 级 | `rule.models` → `rule.provider: "string"`；匹配从 `.includes(model)` 改为 provider id 对比 |

两个决策**独立**：D1 是展示层（不影响运行时语义），D2 是运行时语义（需要改 3 层代码）。

---

## 2. 运行时语义变更（D2）

### 2.1 Schema 对比

```js
// 旧 schema（模型级，已淘汰）
rule = {
  models: ["openai/gpt-4o", "openai/gpt-4o-mini"],  // 精确模型数组
  capabilities: ["vision"],
  scope: "combo", comboNames: ["main"],
  action: "avoid", weight: 50
}

// 新 schema（纯 provider 级，当前实现）
rule = {
  provider: "openai",       // 单个 provider id，自动覆盖所有该供应商下模型
  capabilities: ["vision"],
  action: "avoid", weight: 50
}
```
> 2026-12-15 修复轮：`scope` / `comboNames` 已从规则 schema 移除，组合授权由 `autoOptimizer.comboNames` 统一控制；同一 `provider + action + capabilities` 的重复规则在规范化时合并为一条（`settingsRepo.mergeProviderRules`）。

### 2.2 匹配逻辑变更

[optimizerPolicy.js](file:///d:/Code/me/10router/open-sse/services/optimizerPolicy.js) — `ruleMatches()`：

```js
// 旧：精确模型匹配
rule.models.includes(normalizeModelKey(candidate))

// 新：provider 级匹配
extractProvider(candidate) === rule.provider.toLowerCase()
// 其中 extractProvider("openai/gpt-4o") → "openai"
```

### 2.2.1 2026-12-15 复核纠正：provider 字段不等于“按供应商配置”

用户验收口径是**一个供应商一个策略对象**，而不是“多条模型规则拥有相同 provider，再放进同一张供应商卡片”。当前历史建议仍按模型逐条生成，20127 实测 33 条规则/9 个供应商，因此 §2.2 的“纯 provider 级”只代表匹配字段，不代表信息架构和数据聚合已经达标。

后续整改必须同时满足：

1. 同一 provider 的启用/停用、动作、权重、能力和优先级有唯一编辑入口；若确需保留多条能力规则，必须明确解释为何这不是“仍按具体规则配置”，并由用户确认。
2. 历史模型建议合并为供应商级建议，不能仅改名称或分组外壳。
3. 列表摘要、详情、保存、读取和运行时匹配均使用同一供应商身份；`rule.name/reason/evidence` 不得继续以具体模型作为规则主体。
4. 验收以用户实际页面为准，不再以 `provider` 字段存在或单元测试通过作为完成条件。

**2026-12-15 修复轮结果（源码层）**：

| 缺口 | 修复 |
|---|---|
| 历史建议按模型逐条生成 | [historyAdvisor.js](file:///d:/Code/me/10router/src/lib/optimizer/historyAdvisor.js) 先按供应商聚合指标，再为每个供应商生成一条建议（`model`/`provider` 均为供应商 id，`evidence.models` 仅作证据） |
| 实时分析建议按模型 | [analyzer.js](file:///d:/Code/me/10router/src/lib/optimizer/analyzer.js) `buildDeterministicSuggestions` 按供应商聚合，动作目标为供应商，运行时覆盖该供应商全部模型 |
| 已保存规则一供应商多条 | [settingsRepo.js](file:///d:/Code/me/10router/src/lib/db/repos/settingsRepo.js) `mergeProviderRules` 在保存/读取规范化时按 `provider + action + capabilities` 合并，刷新和重启后保持一条 |
| “生成策略”弹窗为空 | [issues/route.js](file:///d:/Code/me/10router/src/app/api/optimizer/issues/route.js) 改用 `getCombos()` 与 `getDataDir()/logs`，并把每个供应商的多条 issue 合并为一条 |
| 规则名称/原因语言不随切换 | 生成名使用稳定模板（`Demote · {provider}`）并在展示时本地化；后端固定消息走 `localizeServerMessage` |

用户实例中是否已从 33 条降为 9 条供应商策略，仍需在用户数据库上确认（本仓库未持有该实例数据）。

### 2.3 旧数据策略（2026-12-15 起取消 models 兼容）

用户明确要求去掉精确模型兼容匹配，因此不再从 `rule.models[0]` 反推 provider：

| 层 | 当前策略 |
|---|---|
| settingsRepo 规范化 | 只读取显式 `rule.provider`；旧 `models` 不参与推导，规范化后不再保留具体模型列表 |
| optimizerPolicy.ruleMatches | 只比较规范化后的 provider；`provider` 为空的规则不命中任何候选 |
| pause actions / assessments | 仍可定位到具体模型；日志 provider 与组合 uiAlias 通过注册表别名归一化，不走手工 `rule.models` 兼容 |

旧格式规则需要用户重新选择/填写目标供应商后保存。

### 2.4 变更理由

**前置策略是粗粒度过滤器**：
- 限流是供应商整体行为（OpenAI 挂了不只是 gpt-4o 挂了）
- 后置决策模型（代理层 router）会做精细模型选择
- provider 级更简洁、自动生效、不会因为供应商增减模型而让规则失效

**Trade-off**：纯 provider 级无法在同 provider 内区分模型。比如候选全是 `"p/a", "p/b", "p/c"` 时，`prefer provider="p"` 对三个同等加分。但这是**刻意接受的简化**——精细选择交给代理层。

### 2.5 改动的文件

| 文件 | 改动 |
|---|---|
| [settingsRepo.js](file:///d:/Code/me/10router/src/lib/db/repos/settingsRepo.js) | `normalizeOptimizerRule`：只保留显式 `provider`，不再从 `models` 兼容提取；`mergeProviderRules` 合并同供应商重复策略 |
| [optimizerPolicy.js](file:///d:/Code/me/10router/open-sse/services/optimizerPolicy.js) | `ruleMatches` 只做 provider 对比；动作支持注册表别名和供应商级目标；返回 `ruleMatches` 供面板展示命中证据 |
| [historyAdvisor.js](file:///d:/Code/me/10router/src/lib/optimizer/historyAdvisor.js) | 先按供应商聚合日志指标，再产出单条 `rule.provider` 建议；别名（qdc/qoder-cn）归一化 |

---

## 3. UI 重构（D1）

### 3.1 交互方案

```
Rules Tab
├─ Card A: 历史日志模型权重扫描（保持原样）
│  ├─ 日期范围选择
│  ├─ [生成策略建议] 按钮
│  └─ historyReport 汇总
│
└─ Card B: 按供应商查看策略（两列 Grid）
   │
   │  ┌─────────────────────────┬──────────────────────────────┐
   │  │  OpenAI                 │  Anthropic                    │
   │  │  3条历史 · 2条手动       │  1条历史                      │
   │  │  [详情 ▾]               │  [详情 ▾]                     │
   │  │                         │                               │
   │  │  ── 展开后 ──────────── │  ── 展开后 ───────────────── │
   │  │  ▸ 历史日志建议          │  ▸ 历史日志建议                │
   │  │    ☑ 建议降权            │    ☑ 建议降权                  │
   │  │    name 输入框            │    name 输入框                  │
   │  │    provider: openai (固定)│    provider: anthropic (固定)   │
   │  │    ... (直接编辑所有字段)  │    ... (直接编辑所有字段)       │
   │  │  ▸ 手动规则              │                               │
   │  │    同历史建议结构         │                               │
   │  └─────────────────────────┴──────────────────────────────┘
   │  （md:grid-cols-2）
   │
   └─ 空状态: "还没有任何供应商的策略数据" + 快速操作按钮
```

### 3.2 关键交互点

| # | 交互 | 设计意图 |
|---|------|---------|
| 1 | 默认折叠 | 无策略时显示空状态而非空表单 |
| 2 | 展开后直接平铺，**无内层折叠** | 删除了"查看规则详情"三级嵌套 |
| 3 | 两列 Grid | 供应商数量通常 ≤ 5，紧凑展示 |
| 4 | Badges 始终可见 | 折叠时也能看出哪个供应商有策略 |
| 5 | 空组过滤 | history 和 rules 都空的供应商**完全不渲染** |
| 6 | provider 字段在表单中**固定** | 用户不能改——分组就是 provider，改了就不在这张卡片下了 |

### 3.3 分组逻辑（providerGroups）

```js
// 1. 从 historyReport.recommendations 按 item.model 提取 provider
"p/vision" → providerId = "p"

// 2. 从 settings.rules 按 rule.provider 直接取
rule.provider = "openai" → providerId = "openai"

// 3. 空 provider → 归入 "全局 / 未指定供应商" 组
rule.provider = "" → providerId = "__global__"

// 4. REGISTRY 查友好名
entry.id === "openai" → entry.name === "OpenAI"
找不到 → fallback 到 providerId 本身

// 5. 过滤空组 → 按友好名排序 → __global__ 最前
```

### 3.4 关键代码位置

| 代码 | 位置 |
|---|---|
| import translate/REGISTRY | [OptimizerClient.js L5-8](file:///d:/Code/me/10router/src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js#L5-L8) |
| expandedProviders state | [OptimizerClient.js L422-423](file:///d:/Code/me/10router/src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js#L422-L423) |
| extractProvider + getProviderDisplayName | [OptimizerClient.js L885-900](file:///d:/Code/me/10router/src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js#L885-L900) |
| providerGroups useMemo | [OptimizerClient.js L902-935](file:///d:/Code/me/10router/src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js#L902-L935) |
| Card B JSX | [OptimizerClient.js ~L1210-1355](file:///d:/Code/me/10router/src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js#L1210-L1355) |

### 3.5 hooks 顺序安全

新 state 和 useMemo 全部**追加在 `if (!settings) return` 早 return 之前**：
- `expandedProviders` useState → 在现有所有 useState 之后
- `providerGroups` useMemo → 在现有所有 useMemo 之后

确保 React 两次 render（第一次 settings=null、第二次 settings 加载完成）的 hooks 数量完全一致，不触发 "Rendered more hooks than during previous render"。

---

## 4. 完整改动清单

| 文件 | 改动 | 类型 |
|------|------|------|
| [settingsRepo.js](file:///d:/Code/me/10router/src/lib/db/repos/settingsRepo.js) | `models: []` → `provider: string` + 向后兼容 | **底层 schema** |
| [optimizerPolicy.js](file:///d:/Code/me/10router/open-sse/services/optimizerPolicy.js) | 加 `extractProvider()`；`ruleMatches` 改 provider 对比 + 向后兼容 | **运行时匹配** |
| [historyAdvisor.js](file:///d:/Code/me/10router/src/lib/optimizer/historyAdvisor.js) | AI 建议产出 `rule.provider` | **数据生产者** |
| [OptimizerClient.js](file:///d:/Code/me/10router/src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js) | UI 重构（import/state/useMemo/JSX） | **展示层** |
| optimizer-routing.test.js | 3 fixture 跨 provider + 显式 `provider` 字段 | 测试适配 |
| optimizer-settings.test.js | 1 fixture 改 `provider` | 测试适配 |
| optimizer-history-advisor.test.js | 1 断言改 `provider` | 测试适配 |
| optimizer-runtime-restart.test.js | 1 fixture 跨 provider + 显式 `provider` | 测试适配 |

---

## 5. 测试验证

```
optimizer-panel.test.js:          13 passed / 0 failed
全量 optimizer + combo:           38 files / 331 tests / 0 failed
ESLint:                           0 errors / 1 warning（react-hooks/exhaustive-deps，非阻塞）
```

改动测试的原因：**纯 provider 级无法在同 provider 内区分模型**。原测试 fixture 全用 `"p/x"`（同一假 provider），规则 `models: ["p/b"]` 能精确选 b，但现在按 provider 级匹配，`prefer provider="p"` 对所有 `"p/x"` 同等加分。解决方案：把 fixture 改成跨 provider（openai / anthropic / google）。

---

## 6. 已知约束

| 项 | 说明 | 严重度 |
|----|------|-------|
| 同 provider 内无法区分模型 | 纯 provider 级 trade-off——精细选择交给代理层 | **已接受** |
| ESLint warning | `rules || []` 每次 render 新数组引用 → providerGroups useMemo 等于没缓存 | Low |
| rateLimits 未接入 | Card B 实时冷却状态还没接入，当前只有历史建议 + 手动规则 | Medium |
| token 失效语义错配 | 评审意见指出：token 失效（持续故障）塞进限时暂停模型是语义错配，应拆为独立"待重新授权"状态 | **后续迭代** |
| token 失效粒度 | 账号级故障 vs 模型级过滤——块 A 不应承担账号级故障处理 | **后续迭代** |

---

## 7. 评审关注点建议

1. **provider 级决策是否符合定位**：前置策略管粗粒度故障、后置决策模型管精细选择——这个分层是否合理？
2. **向后兼容是否完整**：三层（settingsRepo / optimizerPolicy / UI）的兼容策略是否覆盖所有入口？
3. **空组过滤边界**：当前只按 history + rules 过滤，若后续接入 rateLimits，"冷却中但无规则"的供应商也应显示
4. **provider 字段在 UI 中固定是否合理**：分组就是 provider，用户改了就不在这张卡片下了——要不要允许编辑？
5. **同 provider 内全量生效是否是缺陷**：比如一个组合里有 openai/gpt-4o 和 openai/o1-mini，降权 openai 会同时降两个——这对用户心智是否清晰？
6. **国际化**：`translate()` 找不到 key 原样返回——有没有 key 遗漏导致界面显示 key 名？

---

## 8. 2026-12-15 结构整改补充

### 8.1 供应商维度真正落地

- 原实现只把 `rule.models` 换成 `rule.provider`，但分析器仍按模型桶逐条生成建议，导致同一供应商出现“`loomy/deepseek-...` + `loomy`”两条策略。
- 现在 `analyzer.js` 先按 `canonicalModelIdentity().provider` 聚合计数，再为每个供应商生成一条 `pause_model` 建议；具体受影响模型只放在 `evidence.models`，面板以“受影响模型”展示。
- 运行时仍以 provider 作为动作目标：`optimizerPolicy` 的 `getActionsForModel` 同时查完整模型键和 provider 键，因此供应商级动作作用于该 provider 下全部模型。

### 8.2 observe 从“装饰”变为“可观测”

- `applyOptimizerPolicy` 返回 `ruleMatches`（规则 ID、名称、动作、命中模型），覆盖 prefer/avoid/exclude/observe 全部动作。
- `optimizerRuntime.optimizeCandidates` 把命中累计到全局 `state.ruleHits`，`GET /api/optimizer` 的 `runtime.ruleHits` 返回给面板。
- 规则卡显示“路由命中 N 次 · 最近命中 …”，并说明：observe 只记录命中、不改变排序；长期 0 命中说明该规则没有观察到问题，应删除。
- 判断：observe **有用**，但只在“先观察、再决定是否 prefer/avoid”的流程中有用；它不能单独修复故障。没有命中数据时，它等价于空规则。

### 8.3 其他同步口径

- 探针与结果合并为同一卡片网格；删除 `fullEvaluation` 和同名跳过，勾选几个模型就测几个。
- 组合生成保留综合/图片/音频三个分数维度（分段按钮）：`targetCapability` 固定为综合文本 `text`，`scoreDimension` 取所选维度（`composite`/`vision`/`audio`）；不再提供 tool/structured 等目标能力分组。
- `zh-CN/zh-TW/ja` 模块词典补齐；值等于英文时回退公共词典，避免“有 key 但永远英文”。
