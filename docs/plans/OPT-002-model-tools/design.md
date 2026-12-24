# 模型工具独立模块设计（OPT-002）

> 状态：设计稿，本轮不写业务代码。
>
> 基线：`local/optimizer-v1.8.7-new`（`package.json` 1.8.7）。
>
> 范围：把「模型工具」从「智能路由」中拆出，形成独立功能模块。迁移屏蔽供应商、可达性测试、适配器默认模型、按分数生成组合及其日志；同时完成对应 i18n 词条从 `optimizer` 到新 namespace 的迁移。
>
> 关联清单：[i18n-key-migration.csv](./i18n-key-migration.csv)（215 条，含 zh-CN / zh-TW / ja 三语值与处置方式）。

## 0. 结论摘要

| 项目 | 结论 |
|---|---|
| 新模块名 | **Model Tools / 模型工具**（延续用户已认知的名称，不另造品牌名） |
| 新路由 | `/dashboard/model-tools` |
| 页签 | ① 供应商与可达性 ② 适配器默认模型 ③ 按分数生成组合 ④ 日志 |
| 子页签 | ① 屏蔽供应商 / 可达性测试 ② 视觉适配器 / 音频适配器 ④ 可达性测试日志 / 按分数生成组合日志 |
| 左侧导航 | 一级菜单新增 Model Tools，放在 Smart Routing 之后 |
| 智能路由入口 | 移除「模型工具」页签；保留一个固定的「Open Model Tools」跳转按钮 |
| 旧入口 | `/dashboard/optimizer?tab=labs` 及其子状态重定向到新模块，不保留旧 UI |
| 数据迁移 | 不迁库、不迁表、不改现有设置字段；继续复用 `autoOptimizer` 中的相关字段 |
| API | 新增轻量聚合/设置接口 `/api/model-tools`；探针、生成、日志继续复用现有 `/api/optimizer/*` |
| i18n | 新 namespace `model-tools`；128 条 mover、15 条 shared copy、19 条走公共词典、45 条新增、8 条删除 |
| 三份词典 | `zh-CN` 为源，`zh-TW` / `ja` 必须与 zh-CN 同键集；英文是源语言，不建词典文件 |

## 1. 现状盘点与拆分边界

### 1.1 现有位置

当前「模型工具」不是独立路由，而是智能路由页面里的一个页签：

- 页面：`src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js`
- 页签定义：`TABS` 中的 `labs`，标签 `Model Tools`，图标 `science`
- 子页签：`Combo Tools`（工具）/ `Logs`（生成日志）
- 智能路由页签：`General Settings`、`Request Policies`、`Run Logs`、`Model Tools`、`Console Logs`

### 1.2 现有内容与拆分去向

| 现有卡片/区块 | 现有能力 | 新位置 |
|---|---|---|
| Shield Provider | 全局屏蔽供应商；屏蔽后不进入探针、适配器和按分数生成组合 | 页签 ① / 子页签「屏蔽供应商」 |
| Reachability Probe | 勾选/全选/全部探测/重测不可达；状态、延迟、错误条、禁用模型、评分编辑 | 页签 ① / 子页签「可达性测试」 |
| Adapter Default Models | Vision / Audio 适配器默认模型池；候选来自内置基础评分表 | 页签 ② |
| Generate Combos by Score | 候选范围、档位、每供应商/总数上限、预览、创建/更新组合 | 页签 ③ |
| Generation Logs | 当前仅页面内存中的组合生成中文日志 | 页签 ④ / 子页签「按分数生成组合日志」 |
| 评估运行记录（混在 Run Logs 中） | `optimizerRuns.type = "evaluation"` + `optimizerAssessments` 明细 | 页签 ④ / 子页签「可达性测试日志」 |

### 1.3 现有数据与接口

| 数据/能力 | 现有来源 | 拆分后归属 |
|---|---|---|
| 屏蔽供应商 | `settings.autoOptimizer.shieldedProviders` | Model Tools 读写；字段不迁移 |
| 适配器默认模型 | `settings.capacityAdapter` | Model Tools 读写；字段不迁移 |
| 手动模型评分 | `settings.autoOptimizer.modelScores` | Model Tools 读写；字段不迁移 |
| 组合生成上限 | `autoOptimizer.comboMaxModelsPerProvider`、`comboMaxTotalModels` | Model Tools 读写；字段不迁移 |
| 可达性探针 | `POST/GET /api/optimizer/evaluate` | Model Tools 调用；接口先不改名 |
| 评估运行/明细 | `optimizerRuns(type=evaluation)`、`optimizerAssessments` | Model Tools 日志读取 |
| 组合生成 | `POST /api/optimizer/generate` | Model Tools 调用；接口先不改名 |
| 组合生成日志 | 仅 `OptimizerClient` 内存 `comboLogs` | 新增持久化，落到 `optimizerRuns(type=generation)` |
| 模型目录、组合、评估 | `GET /api/optimizer` 聚合返回 | 新增 `GET /api/model-tools` 轻量聚合 |
| 智能路由分析/规则 | `GET /api/optimizer`、`/api/optimizer/runs` | 留在 Smart Routing |

### 1.4 现有 i18n 与测试约束

- 智能路由使用独立词典 `public/i18n/optimizer/<locale>.json`，扁平 key（英文原文即 key）。
- 运行时在 `src/i18n/runtime.js` 中只对 `namespace === "optimizer"` 做特殊处理，其他 namespace 走公共 `literals`。
- `zh-CN` 当前 835 条；`zh-TW` / `ja` 与 zh-CN 同键集（测试保障）。
- `tests/unit/optimizer-i18n-literals.test.js` 同时约束：
  - 优化器专用 key 不得留在 `literals`；
  - `zh-TW` / `ja` 必须覆盖 `zh-CN` 的 optimizer 键集；
  - 组件中静态 `translate("...")` key 必须存在于 zh-CN 词典。
- 面板测试大量通过点击「模型工具」页签进入模块；拆分后需要迁移为直接渲染新模块。

### 1.5 本轮不做

- 不改组合生成算法、评分算法、探针执行逻辑、供应商别名归一化逻辑。
- 不重命名 `/api/optimizer/*`、不改 `optimizerRuns` / `optimizerAssessments` 表结构、不做数据迁移。
- 不做视觉重构；只做信息架构、路由、组件边界和词条迁移。
- 不新增「手动添加任意模型到适配器」能力；本轮修正旧文案中与现状不符的「+ 按钮」描述。

## 2. 信息架构

### 2.1 模块命名

- 模块名：**Model Tools / 模型工具**。
- 导航标签：`Model Tools`（新 namespace 翻译为「模型工具」）。
- 页面标题：`Model Tools`；副标题说明能力边界，例如：
  - EN: `Probe model reachability, configure adapter defaults, and generate combos by score.`
  - zh-CN: `测试模型可达性、配置适配器默认模型、按分数生成组合。`
- 不采用 `Model Tools 1`、`工具箱`、`模型管理` 等占位或过宽名称；`模型管理` 容易与 Providers 页混淆。

### 2.2 导航结构

```text
Dashboard
├─ Smart Routing (/dashboard/optimizer)
│  ├─ 基础设置
│  ├─ 请求策略
│  ├─ 运行记录（仅分析类）
│  └─ 控制台日志
└─ Model Tools (/dashboard/model-tools)
   ├─ 供应商与可达性
   │  ├─ 屏蔽供应商
   │  └─ 可达性测试
   ├─ 适配器默认模型
   │  ├─ 视觉适配器
   │  └─ 音频适配器
   ├─ 按分数生成组合
   └─ 日志
      ├─ 可达性测试日志
      └─ 按分数生成组合日志
```

### 2.3 页签总表

| tab id | 页签名 | 子页签 | 页面目标 | 主要数据 | 主要操作 |
|---|---|---|---|---|---|
| `providers` | 供应商与可达性 / Providers & Reachability | `shield` 屏蔽供应商；`probe` 可达性测试 | 决定哪些供应商不参与模型工具，并验证模型是否可达 | providers、models、assessments、evaluation runs | 屏蔽/取消屏蔽、批量探测、单模型探测、重测不可达、禁用/启用模型、编辑评分 |
| `adapters` | 适配器默认模型 / Adapter Default Models | `vision` 视觉；`audio` 音频 | 为视觉/音频能力配置默认回退模型池 | `capacityAdapter`、models、assessments、modelScores | 勾选候选、全选/取消、移除、编辑评分、保存 |
| `combos` | 按分数生成组合 / Generate Combos by Score | 无子页签；页内按「范围 → 档位 → 预览 → 保存」分段 | 按综合分档位生成组合预览并创建/更新组合 | combos、models、assessments、modelScores | 选范围、选档位、调上限、排序、勾选成员、创建/更新 |
| `logs` | 日志 / Logs | `reachability` 可达性测试日志；`generation` 按分数生成组合日志 | 查看两类可追溯记录 | evaluation runs + assessments；generation runs | 筛选、展开详情、复制、删除、清空、继续未完成评估 |

### 2.4 URL 与默认状态

- `/dashboard/model-tools` 默认进入 `tab=providers&sub=probe`。
  - 理由：可达性测试是高频操作；屏蔽供应商是低频配置，在探针页顶部用一行摘要 + 「管理」入口提示。
- `/dashboard/model-tools?tab=providers&sub=shield`
- `/dashboard/model-tools?tab=adapters&sub=vision`
- `/dashboard/model-tools?tab=adapters&sub=audio`
- `/dashboard/model-tools?tab=combos`
- `/dashboard/model-tools?tab=logs&sub=reachability`
- `/dashboard/model-tools?tab=logs&sub=generation&run=<runId>`

页签状态与 URL 双向同步：刷新、分享、从日志跳回来源都可用。

## 3. 各页签设计

### 3.1 页签 ①：供应商与可达性

#### 3.1.1 子页签「屏蔽供应商」

**承载信息**

- 供应商列表：已配置账号/凭据的供应商 + 当前模型目录中出现的供应商，按 registry id 归一化去重。
- 每项显示：供应商显示名、provider id、是否已屏蔽、当前账号数（可选）。
- 顶部摘要：`已屏蔽 N 个供应商`；全选/清空；搜索。
- 影响说明：屏蔽后不进入可达性探针、适配器默认模型、按分数生成组合；保存后生效。
- 空状态：无可屏蔽供应商；全部屏蔽警示。

**操作**

- 单个勾选/取消。
- 搜索供应商。
- 全选、清空。
- `保存更改`（与适配器、评分共用模块级保存栏）。
- `还原`未保存修改。

**规则**

- 屏蔽集合使用 `canonicalProviderId` 归一化，alias 与正式 id 不重复显示。
- 屏蔽变更进入设置草稿；保存前会影响当前页探针列表的本地过滤，但不写库。
- 全部屏蔽时给出明确警示：探针、适配器、组合生成都不会有候选。

#### 3.1.2 子页签「可达性测试」

**承载信息**

- 顶部摘要：可选模型数、已选模型数、最近一次探测时间、状态分布（可达/不可达/限流/超时/未探测）。
- 模型列表：按供应商分组、多列卡片；每行显示：
  - 模型 leaf name + 完整 id；
  - 综合评分徽标（可点击编辑综合/视觉/音频分）；
  - 最近一次 text 探针状态、延迟 ms、错误类别；
  - `Authorized`、`Disabled`、`Not routable` 等身份标记。
- 常驻错误条：错误码、原因、影响模型、时间、重试、关闭；不自动消失。
- 运行进度：已完成/总数、当前模型、失败数、正在评估的模型行高亮。
- 后台任务提示：运行中可取消；中断/未完成可继续；刷新页面后从服务端恢复。

**操作**

- 搜索模型。
- 按供应商三态全选（只作用于当前分组可见且可探测的模型）。
- 全选/取消全选（只作用于当前搜索结果）。
- `跳过已评估`（24 小时内 text 探针返回 pass/fail/timeout/rate_limited 视为已评估）。
- `评估所选模型`。
- `探测全部模型`（服务端后台任务，切换页面不中断）。
- `测试不可达模型`（只重测最近明确失败的模型）。
- `取消`运行中的任务。
- `继续未完成模型`。
- 单模型 `禁用` / `启用`（持久化到手动禁用表）。
- 编辑模型评分。
- 错误条 `重试` / `关闭`。
- `查看日志`（跳到页签 ④ 的可达性日志，按当前 run/模型过滤）。

**规则**

- 手动禁用或不可路由模型不能发起计费探针。
- 被屏蔽供应商的模型不进入探针列表；但仍可在「屏蔽供应商」子页签取消屏蔽。
- 探测会产生真实用量；批量操作前必须确认。
- 同步评估单批上限 200，超出分批提交，不静默截断。
- 服务端并发、重试、超时继续使用 `autoOptimizer` 现有字段，不在新模块另建配置。

### 3.2 页签 ②：适配器默认模型

**页签结构**

- 子页签：`视觉适配器` / `音频适配器`。
- 两个子页签共用同一份 `capacityAdapter` 草稿和同一个保存动作；切换子页签不丢未保存修改。

**承载信息**

- 当前默认模型 chips：数量、顺序、移除入口。
- 候选池：内置 vision/audio 基础分 ≥ 50 的模型，排除被屏蔽供应商、探针明确不可达模型；按分数降序、按供应商分组。
- 每个候选显示：模型名、分数徽标、完整 id、不可达原因。
- 影响说明：当请求需要图片/音频能力而目标模型不支持时，自动切换到默认模型池。

**操作**

- 勾选/取消候选。
- 全选（只补可达候选）、取消全选。
- 移除已选 chip。
- 搜索候选模型。
- 编辑评分。
- `保存更改` / `还原`。

**规则**

- 只修改 `capacityAdapter[capability].models`；现有 `enabled` / `roundRobin` 字段原样保留，不在本页展示或重置。
- 被屏蔽供应商、探针确认不可达模型不可选。
- 旧文案「任何模型可用 + 按钮添加」与现状不符；本轮改为「候选来自内置基础评分表」，不新增手动添加入口。
- 没有内置高分候选时给出可执行建议：调整评分，或选择基础分更高的模型。

### 3.3 页签 ③：按分数生成组合

**页签结构**

页内按四段组织，不设子页签：

1. 候选范围
2. 档位与上限
3. 预览
4. 创建/更新

**承载信息与操作**

| 区块 | 信息 | 操作 |
|---|---|---|
| 候选范围 | `授权组合成员` 或 `手动选择模型`；授权组合名列表；手动选择器的已选数量/每供应商上限 | 切换范围、搜索模型、按供应商三态全选、编辑评分 |
| 档位与上限 | 综合分档位：快速 70–79 / 高级 80+ / 自动 70+；每供应商上限、总上限；新组合名；新建/更新目标 | 选档位生成预览、改上限、改名、选目标组合 |
| 预览 | 入选数、供应商数、决策成本、选择策略说明；候选按分数/供应商/模型排序；每行排序值、勾选、分数、是否入选、技能标签、入选原因、供应商配额 | 列头排序、调排序值、单模型勾选、按供应商三态全选（受上限约束） |
| 保存 | 新建组合：自动名/手填名；更新组合：只列文本/通用组合 | 创建新组合、更新现有组合 |

**校验与边界**

- 档位低于 70 的模型不进入组合。
- 媒体组合（图片/音频/视频等）不能作为更新目标；下拉中保留展示并说明原因。
- 重名组合拒绝创建。
- 预览不写库；只有「创建/更新」才写组合。
- 手动勾选名单必须仍在上次预览的候选范围内；为空或全部非法时拒绝提交。
- 更新组合必须携带 `expectedUpdatedAt` 并确认差异，避免并发覆盖。

**与日志联动**

- 每次生成预览都记录一条「按分数生成组合日志」，包含档位、候选范围、排除原因分组、入选模型、最终写入结果。
- 预览失败也记录失败原因。
- 页签 ③ 底部提供「查看本次生成日志」入口。

### 3.4 页签 ④：日志

#### 3.4.1 通用能力

- 子页签：`可达性测试日志` / `按分数生成组合日志`。
- 共用筛选：时间范围、状态、供应商/模型搜索；组合日志额外支持档位筛选。
- 共用操作：展开详情、复制、删除单条、清空（需确认）、保留条数说明。
- 空状态、加载失败、刷新按钮与现有页面一致。
- 日志只读；需要重跑时跳回页签 ① / ③，不在日志页直接发起计费请求（「继续未完成评估」除外）。

#### 3.4.2 可达性测试日志

**列表信息**

- 运行状态：running / completed / failed / interrupted / pending。
- 触发方式：手动所选 / 全部探测 / 重测不可达 / 继续未完成。
- 进度：完成数/总数、失败数、当前模型、跳过数。
- 开始/结束时间、耗时、Run ID。
- 关联的模型范围摘要。

**展开详情**

- 逐模型探针结果：模型、能力、状态、延迟、错误类别、证据来源、评估时间、错误详情。
- 运行级统计：通过/失败/限流/超时数量、写入失败、停止原因。
- 操作：`继续未完成模型`（中断/失败且仍有 pending 时）、`取消`（运行中）、`复制 Run ID`、`删除日志`。
- 跳转：`在可达性测试中重试这些模型`，带模型列表回到页签 ①。

**数据来源**

- 列表：`GET /api/optimizer/runs?type=evaluation`
- 明细：`GET /api/optimizer/assessments?runId=<id>`
- 继续/取消：复用 `/api/optimizer/runs/[id]/resume`、`/api/optimizer/evaluate` 的现有能力。

#### 3.4.3 按分数生成组合日志

**列表信息**

- 生成时间、档位（快速/高级/自动）、候选范围（授权组合/手动选择）、目标（新建/更新）。
- 候选数、排除数、档位过滤后候选数、最终入选数。
- 结果：预览成功 / 已创建 / 已更新 / 失败。
- 最终模型列表、组合名、目标组合 id。

**展开详情**

- 决策日志：档位、屏蔽供应商是否命中、排除原因分组（供应商被屏蔽 / 手动禁用 / 组合内禁用 / 不可路由 / 不在授权范围 / 探测失败 / 无分数 / 低于档位 / 高于档位 / 空模型 / 重复模型）、最终入选模型。
- 写入结果：新建组合 id/名称，或更新组合 id/名称 + 版本。
- 操作：复制、删除、清空、`在生成器中复用本次范围`。

**持久化决策**

当前组合生成日志只存在 `OptimizerClient` 内存中，切页/刷新即丢失，不适合作为独立模块的日志页。本轮设计采用：

- 复用 `optimizerRuns` 表，新增 `type = "generation"`，不改表结构。
- `POST /api/optimizer/generate` 在预览时创建一条 generation run：
  - `status = completed`（预览成功）或 `failed`（预览失败）；
  - `stats` 保存结构化字段，不保存中文句子；
  - 返回 `logRunId`，创建/更新成功后回写同一 run 的结果；
  - 写入后按 `pruneOptimizerRuns(50, "generation")` 保留最近 50 条。
- 不新增独立日志表，避免迁移；后续如需独立审计再拆表。

**结构化日志字段建议**

```js
{
  tier: "fast" | "advanced" | "auto",
  source: "authorized" | "selected",
  targetMode: "create" | "update",
  targetComboId: "combo_xxx" | null,
  name: "自动生成或用户输入",
  candidateCount: 120,
  excluded: [{ model: "provider/model", reason: "provider_shielded" }],
  eligibleCount: 42,
  selectedModels: ["provider/model-a"],
  selectionPolicy: { providerCount: 6, decisionCostLevel: "medium", noteKey: "..." },
  outcome: { status: "created", comboId: "combo_yyy" }
}
```

**服务端中文摘要处理**

- 现有 `optimizerRuns.summary` 是中文（如「实测 N 个模型」「完成 N 项探针」）。日志页优先渲染结构化字段；`summary` 仅作为原始补充文本。
- 新增 `SERVER_MESSAGE_RULES`（新 namespace）或等价映射，把可识别的运行摘要转成当前语言；无法识别的自由文本保持原文，不伪翻译。

## 4. 左侧导航与跨模块入口

### 4.1 左侧导航

在 `src/shared/components/Sidebar.js` 的 `navItems` 中新增：

```js
{ href: "/dashboard/optimizer", label: "Smart Routing", icon: "auto_graph" },
{ href: "/dashboard/model-tools", label: "Model Tools", icon: "handyman" },
```

- 位置：紧跟 Smart Routing，体现「从智能路由拆出」的关系。
- 激活判断：`pathname.startsWith("/dashboard/model-tools")`。
- 标签翻译：`translate(item.label, "model-tools")`。
- 不放入 System 折叠区；这是主功能，不是调试工具。
- 移动端沿用现有 Sidebar 抽屉，不新增二级折叠。

### 4.2 智能路由保留的跳转入口

保留，但只保留一个：

- 智能路由页头右侧新增次级按钮 `Open Model Tools`（图标 `handyman`），链接 `/dashboard/model-tools?from=optimizer`。
- 当 `from=optimizer` 时，新模块顶部展示一条可关闭的说明条：
  - `Model Tools is now a standalone module. Reachability tests, adapter defaults and score-based combo generation have moved here.`
- 不再在智能路由内保留「模型工具」页签或任何旧卡片，避免两套 UI。
- 智能路由「运行记录」只展示 `type=analysis`；评估类运行记录全部由新模块日志页承载。

### 4.3 旧入口下线与兼容

| 旧入口/状态 | 处理 |
|---|---|
| 侧边栏 `Smart Routing` | 保留 |
| 智能路由页签 `Model Tools` (`labs`) | 从 `TABS` 删除 |
| `/dashboard/optimizer?tab=labs` | 客户端重定向到 `/dashboard/model-tools?tab=providers&sub=probe&from=optimizer` |
| `/dashboard/optimizer?tab=labs&labsView=logs` | 重定向到 `/dashboard/model-tools?tab=logs&sub=generation&from=optimizer` |
| 旧页面内部 `activeTab="labs"` | 默认值改为 `general`；如从持久化状态恢复出 `labs`，同样重定向 |
| 旧「Combo Tools」子页签 | 不保留；能力拆分到页签 ①/②/③ |
| 旧「Generation Logs」子页签 | 不保留；迁到页签 ④「按分数生成组合日志」 |
| 旧「Run Logs」中的评估记录 | 不保留；迁到页签 ④「可达性测试日志」 |
| 文档、截图、测试中的「点击模型工具页签」 | 更新为新路由或直接渲染新组件 |

重定向使用 `router.replace`，不产生历史回退死循环；旧路径仍然返回 200，不做 404。

## 5. 数据、接口与状态

### 5.1 不变的部分

- 设置存储：`settings.autoOptimizer.shieldedProviders`、`settings.capacityAdapter`、`autoOptimizer.modelScores`、`autoOptimizer.comboMax*` 保持原字段。
- 数据表：`optimizerRuns`、`optimizerAssessments` 保持原结构。
- 算法：`src/lib/optimizer/comboGenerator.js`、`capabilityScore.js`、`comboSort.js`、`probes.js`、`providerAliases.js` 保持原位，不复制实现。
- 现有动作接口路径：`/api/optimizer/evaluate`、`/api/optimizer/generate`、`/api/optimizer/runs`、`/api/optimizer/assessments` 本轮不改名。

### 5.2 新增/调整的接口

**新增 `GET /api/model-tools`（轻量聚合）**

返回新模块所需数据，避免把分析/规则数据也拉进来：

```js
{
  settings: {
    shieldedProviders, capacityAdapter, modelScores,
    comboMaxModelsPerProvider, comboMaxTotalModels
  },
  models, combos, assessments,
  evaluationRuns, generationRuns,
  runtime: { evaluationRunning, evaluationRunId },
  quotas
}
```

**新增 `PATCH /api/model-tools`**

- 只接受上述设置子集；
- 通过 `updateSettings({ autoOptimizer: patch })` 深合并，保留 `rules`、`analysisModel`、`enabled` 等其他字段；
- 返回最新设置。

**调整 `GET /api/optimizer`**

- `runs` 只返回 `type=analysis`；
- 把 `reconcileInterruptedEvaluationRuns()` 从智能路由聚合接口移到 `/api/model-tools`，避免智能路由仍处理评估遗留状态；
- `runtime.evaluationRunning` / `evaluationRunId` 从智能路由响应中移除（或保持兼容但不再使用）。

**扩展 `POST /api/optimizer/generate`**

- 预览时创建 `optimizerRuns(type=generation)`，返回 `logRunId`；
- 创建/更新成功后回写同一 run 的 `stats.outcome`；
- 失败时记录 `status=failed`、`error`；
- 写入后执行 generation 类型的保留条数清理。

**日志清理**

- 可达性日志：`DELETE /api/optimizer/runs?type=evaluation`；
- 组合生成日志：`DELETE /api/optimizer/runs?type=generation`；
- 单条删除：`DELETE /api/optimizer/runs/[id]`。

### 5.3 保存与草稿语义

新模块统一为一个设置草稿 + 一个保存栏：

- 草稿字段：`shieldedProviders`、`capacityAdapter`、`modelScores`。
- 页签 ①/② 的修改进入草稿；页面底部显示 `保存更改` / `还原`。
- 页签 ① 的探针动作、页签 ③ 的创建/更新、页签 ④ 的删除/清空是即时动作，不进入草稿。
- 保存时只 PATCH 脏字段，避免覆盖智能路由的分析配置。
- 当前适配器的「Save adapters」独立保存改为并入统一保存栏；「Adapter defaults saved」提示保留。

### 5.4 安全与边界

- 探针会产生真实上游调用和费用：批量前确认；错误条常驻；不在日志页直接触发全量重试。
- 日志只展示模型、状态、延迟、错误类别、证据摘要；不展示 API Key、OAuth token、请求正文。
- 日志删除/清空需二次确认。
- 不改变 `open-sse/`；新模块只做宿主 UI 与 API 聚合。
- 不改 `custom-server.js`、`JWT_SECRET`、`INITIAL_PASSWORD` 等安全边界。

## 6. i18n 迁移设计

### 6.1 namespace 与文件

- 新 namespace：`model-tools`（与路由、目录一致）。
- 新目录：`public/i18n/model-tools/`
- 三份必检词典：
  - `public/i18n/model-tools/zh-CN.json`（源）
  - `public/i18n/model-tools/zh-TW.json`
  - `public/i18n/model-tools/ja.json`
- 英文是源语言，不建 `en.json`。
- 其他 locale：实施时从 `public/i18n/optimizer/<locale>.json` 机械复制被迁移 key，保留现有译文；缺失的新 key 回退英文。

### 6.2 运行时改造

`src/i18n/runtime.js` 增加：

```js
let modelToolsTranslationMap = {};

function loadModelToolsTranslations(locale) {
  if (locale === "en") {
    modelToolsTranslationMap = {};
    return Promise.resolve();
  }
  return fetch(`/i18n/model-tools/${locale}.json`)
    .then((response) => (response.ok ? response.json() : {}))
    .then((data) => { modelToolsTranslationMap = data && typeof data === "object" ? data : {}; })
    .catch(() => { modelToolsTranslationMap = {}; });
}
```

- `initRuntimeI18n()` / `reloadTranslations()` 同时加载 optimizer 与 model-tools。
- `translate(text, namespace)` 增加 `namespace === "model-tools"` 分支：
  - 优先 `modelToolsTranslationMap`；
  - 未命中回退公共 `translationMap`；
  - **不回退 optimizer**，保证新模块不依赖旧 namespace。
- `Sidebar` 中 Model Tools 标签使用 `translate(label, "model-tools")`。

### 6.3 迁移规则

| 处置 | 含义 | 数量 |
|---|---|---:|
| `move` | 从 optimizer 三份词典删除，写入 model-tools 三份词典 | 128 |
| `copy` | optimizer 仍在用，同时复制到 model-tools | 15 |
| `common` | 公共 `literals` 已有，model-tools 直接回退，不复制 | 19 |
| `new` | 仅 model-tools 新增 | 45 |
| `delete` | 从 optimizer 删除，不再使用 | 8 |
| 合计 |  | 215 |

迁移执行脚本（实施阶段）：

1. 读取 `i18n-key-migration.csv`。
2. 对每个非 en locale：
   - `move`：`model-tools[locale][key] = optimizer[locale][key]`，然后 `delete optimizer[locale][key]`；
   - `copy`：只复制，不删除；
   - `common`：跳过；
   - `delete`：只删除；
   - `new`：仅 zh-CN / zh-TW / ja 写入，其他 locale 留空回退英文。
3. 校验三份词典键集完全一致。
4. 运行 `optimizer-i18n-literals` 与新增的 `model-tools-i18n-literals` 测试。

### 6.4 关键迁移项

**页签/导航/模块框架（移动或新增）**

- `Model Tools`（移动，模块标题 + 侧边栏）
- `Open Model Tools`（新增）
- `Providers & Reachability`、`Shielded Providers`、`Reachability Test`、`Reachability Logs`、`Combo Generation Logs`（新增）
- `Adapter Default Models`、`Generate Combos by Score`、`Logs`（移动/公共）
- `Back to Smart Routing`、`Model Tools is now a standalone module...`（新增）

**屏蔽供应商（移动）**

- `Shield Provider`
- `Select providers to shield globally; shielded providers are hidden from reachability probe, adapter defaults, and score-based combo generation. Takes effect after saving.`
- `Shield providers from adapter defaults and score combos`
- `{count} shielded`
- 新增：`Search providers`、`No providers available to shield`、`All providers are shielded...`

**可达性测试（移动为主）**

- `Reachability Probe`、`Probe incurs real usage`、`Probe errors`
- `Reachable`、`Unavailable`、`Rate limited`、`Timeout`、`Not probed yet`
- `Evaluate selected models`、`Probe all models`、`Test unreachable models`
- `Continue unfinished models`、`Progress {done}/{total}`、`Current model: {model}`
- `Skip already-evaluated reachability`、`Hidden {count} disabled models`、`Show/Hide disabled models`
- 评分组件与模型选择器：`Score tiers`、`High tier`、`Mid tier`、`Low tier`、`Below 60`、`No score`、`Edit scores`、`Select all models of {provider}`、`Selected {selected}/{limit}` 等

**适配器默认模型（移动）**

- `Adapter Default Models`、`Vision adapter`、`Audio adapter`
- `Adapter defaults saved`、`Save adapters`、`defaults`
- `No defaults yet; pick from the list below.`
- `Probe confirmed unreachable; greyed out and not selectable`
- 改写：旧的「+ 按钮」描述 → `Configure default model pools for vision and audio adapters. Candidates come from the built-in base score table.`
- 改写：旧的「rules tab 添加模型」→ `No built-in high-score candidates. Adjust scores or choose a model with a higher base score.`

**按分数生成组合（移动）**

- `Generate Combos by Score`、`Score dimension`、`Composite (overall)`
- `New combo name`、`Generate target`、`Create as new combo`、`Update existing combo`
- `Max models per provider`、`Max total models`、`Candidate model scope`
- `Quick tier (70–79)`、`Advanced tier (80+)`、`Auto tier (70+)`
- `Sort candidates`、`Ascending`、`Descending`、`Sort value`
- `Included`、`Not included`、`Decision cost`、`Quota`
- `Create with auto name`、`Update combo {name}`
- 改写：媒体组合说明中的 `optimizer` → `Model Tools`
- 删除：`Placed below, full width`

**日志（移动/复制/新增）**

- 移动：`Capability probe`、`Combo generation`、`Generation Logs`（删除，替换为 `Combo Generation Logs`）
- 复制（optimizer 分析日志仍在用）：`Running`、`Completed`、`Pending`、`Interrupted`、`Possibly interrupted`、`Delete run summary`、`Started:`、`; ended:`、`Run ID:`、`Run record`、`Model capability probe`
- 新增：`Reachability Logs`、`Combo Generation Logs`、`Filter by status`、`Filter by tier`、`Time range`、`Copy run ID`、`Delete log`、`Clear logs`、`Retention`、`Trigger`、`Duration`、`Latency`、`Error category`、`Evidence`、`Final models`、`Excluded models`、`Generated at`

**删除项**

- `Combo Tools`
- `Generation Logs`
- `Chinese logs for the latest combo previews: tier filter, shielded providers, pre-filter exclusions, and the final selected models.`
- `No logs yet. Generate a combo preview in Combo Tools to see the decision log.`
- `Configure default model pools for vision and audio adapters. Candidates come from the built-in base score table; any model can be added with the + button.`
- `No built-in high-score candidates. Add any model manually from the rules tab.`
- `Placed below, full width`
- `This combo is marked as a media combo (image/audio/video or another non-text kind), so the optimizer cannot overwrite it. Choose a text/general combo.`

### 6.5 三份词典覆盖要求

- `zh-CN` 是唯一源词典；所有新增 key 先写 zh-CN。
- `zh-TW` / `ja` 必须与 `zh-CN` 键集完全一致（允许值暂为英文，但不允许缺 key）。
- 其他 locale 允许回退英文；迁移脚本保证已有译文不丢。
- 完整 215 条清单与三语值见 [i18n-key-migration.csv](./i18n-key-migration.csv)。
- CSV 中 `disposition=common` 的 19 条不需要写入 model-tools 词典；它们由公共 `public/i18n/literals/<locale>.json` 提供。

## 7. 组件与文件规划

```text
src/app/(dashboard)/dashboard/model-tools/
├─ page.js                         # 仅挂载客户端组件
├─ ModelToolsClient.js             # 壳：数据加载、页签、设置草稿、保存栏、旧参数重定向
└─ components/
   ├─ ProvidersReachabilityTab.js
   ├─ ShieldProvidersPanel.js
   ├─ ReachabilityTestPanel.js
   ├─ AdapterDefaultsTab.js
   ├─ ComboBuilderTab.js
   ├─ LogsTab.js
   ├─ ReachabilityLogsPanel.js
   ├─ ComboGenerationLogsPanel.js
   └─ model-tools/
      ├─ ScoreBadge.js
      ├─ ScoreLegend.js
      ├─ ModelPicker.js
      ├─ ProviderTriState.js
      └─ GroupedModelGrid.js

src/lib/model-tools/
├─ comboGenerationLog.js           # 结构化生成日志构造/本地化
└─ probeStatus.js                  # 探针状态展示映射

src/app/api/model-tools/
└─ route.js                        # GET 聚合 / PATCH 设置子集

public/i18n/model-tools/
├─ zh-CN.json
├─ zh-TW.json
├─ ja.json
└─ <other-locale>.json             # 迁移脚本生成
```

**从 `OptimizerClient.js` 迁出的职责**

- 状态：`labsView`、`comboLogs`、`selectedModels`、`probeQuery`、`probeProgress`、`evaluationTask`、`evaluatingIds`、`skipFreshProbe`、`probeErrors`、`scoreEditor`、`showDisabledProbe`、`locallyDisabled`、`memberPolicy`、`scoreTier`、`comboTarget`、`targetComboId`、`comboMaxPerProvider`、`comboMaxTotal`、`workbenchSource`、`workbenchModels`、`comboName`、`nameManuallyEdited`、`preview`、`previewRequest`、`previewSortValues`、`candidateSort`、`comboQuery`、`quotaTotals` 等。
- 函数：`buildComboLogs`、`probeStatusMeta`、`scoreTierMeta`、`ScoreBadge`、`ScoreLegend`、`ProviderTriState`、`GroupedModelGrid`、`ModelPicker`、`latestTextAssessments`、`evaluationTaskFromRun`、`splitEvaluationBatches`、`isTextCombo`、`evaluate*`、`generatePreview`、`createCombo`、`updateExistingCombo` 等。
- 保留在智能路由：分析、规则、动作、撤销、历史建议、控制台日志等。
- `CollapsibleCard` 如两个页面都用，提升到 `src/shared/components/`；不要在两个页面各复制一份。

**测试规划**

- 新增 `tests/unit/model-tools-panel.test.js`：从 `optimizer-panel.test.js` 拆出所有「模型工具」用例，直接渲染 `ModelToolsClient`。
- 保留 `tests/unit/optimizer-panel.test.js` 中的分析/规则/撤销/运行摘要用例。
- 新增 `tests/unit/model-tools-i18n-literals.test.js`：
  - zh-TW / ja 覆盖 zh-CN；
  - 新组件静态 key 存在；
  - 已迁移 key 不再出现在 optimizer 词典；
  - `model-tools` namespace 回退公共词典。
- 更新 `tests/unit/optimizer-i18n-literals.test.js`：
  - 从 `MIGRATED_EXCLUSIVE` 移除已迁出的 key；
  - 增加「这些 key 不得留在 optimizer」的反向断言。
- 更新 `tests/unit/optimizer-combo-generator.test.js` / `optimizer-combo-sort.test.js` 的导入路径（如导出位置变化）。
- 不涉及 `open-sse/`，无需 `check:open-sse` 白名单变更。

## 8. 实施顺序（下一轮编码）

1. **i18n 脚手架**：新 namespace、加载器、迁移脚本、三份词典、测试。
2. **新模块壳**：路由、Sidebar、页签/子页签、URL 同步、`GET/PATCH /api/model-tools`。
3. **页签 ①**：屏蔽供应商 + 可达性测试（先搬逻辑，再改布局）。
4. **页签 ②**：适配器默认模型（统一保存草稿）。
5. **页签 ③**：按分数生成组合（预览/创建/更新）。
6. **页签 ④**：可达性日志 + 生成日志持久化。
7. **旧入口下线**：删除 `labs` 页签、重定向、智能路由入口按钮、运行记录过滤。
8. **测试迁移与门禁**：拆分面板测试、i18n 测试、定向 vitest。

## 9. 验收清单

### 9.1 信息架构

- [ ] 侧边栏出现 Model Tools，位于 Smart Routing 之后，激活态正确。
- [ ] `/dashboard/model-tools` 默认进入「供应商与可达性 / 可达性测试」。
- [ ] 四个页签、六个子页签均可通过 URL 深链直达。
- [ ] 智能路由不再有「模型工具」页签。
- [ ] 智能路由页头保留 `Open Model Tools`，点击进入新模块。
- [ ] `/dashboard/optimizer?tab=labs` 与 `labsView=logs` 正确重定向。
- [ ] 智能路由「运行记录」只显示分析类运行，不再显示评估/生成记录。

### 9.2 功能

- [ ] 屏蔽供应商保存后，立即影响探针列表、适配器候选、按分数生成候选。
- [ ] 可达性测试支持单模型、所选、全部、重测不可达；进度、取消、继续、错误条、禁用/启用、评分编辑均可用。
- [ ] 适配器默认模型只允许可达且未屏蔽候选；保存保留 `enabled` / `roundRobin` 原值。
- [ ] 按分数生成组合的档位、上限、候选范围、排序、创建/更新、媒体组合拦截均与现行为一致。
- [ ] 可达性日志展示运行列表 + 逐模型明细，可继续未完成、取消、删除。
- [ ] 组合生成日志持久化，刷新/切页后仍可查看；包含档位、排除原因、最终成员、写入结果。
- [ ] 两类日志均支持筛选、复制、删除、清空、保留条数说明。

### 9.3 i18n

- [ ] `model-tools` 三份词典键集一致（zh-CN / zh-TW / ja）。
- [ ] 迁移的 128 条 key 已从 optimizer 词典删除，且新词典存在。
- [ ] 15 条 shared key 在 optimizer 与新词典都存在。
- [ ] 19 条 common key 不写入新词典，运行时正确回退公共词典。
- [ ] 8 条删除 key 不再出现在 optimizer 词典。
- [ ] 新模块所有静态 `translate("...")` key 在 zh-CN 词典中存在。
- [ ] 英文 locale 正常显示英文，不依赖词典文件。
- [ ] 切换语言后，侧边栏、页签、卡片、日志标签均即时更新。

### 9.4 测试与边界

- [ ] `tests/unit/model-tools-panel.test.js` 覆盖拆分后的核心交互。
- [ ] `tests/unit/optimizer-panel.test.js` 只保留智能路由职责。
- [ ] `tests/unit/model-tools-i18n-literals.test.js` 通过。
- [ ] `tests/unit/optimizer-i18n-literals.test.js` 更新后通过。
- [ ] `open-sse/` 无差异；`npm run check:open-sse` 通过。
- [ ] 定向 vitest 通过；全量回归用 `verify-no-regression.mjs` 判定，不要求全绿。

## 10. 风险与决策记录

| 风险/决策 | 说明 | 处理 |
|---|---|---|
| 组合生成日志原来只在内存 | 独立日志页刷新即空，体验不成立 | 复用 `optimizerRuns(type=generation)` 持久化，保留 50 条 |
| 新模块依赖旧 optimizer 词典 | 会导致「拆了但没完全拆」 | namespace 独立，fallback 只到公共词典；shared key 显式复制 |
| 共享 key 归属不清 | 运行状态、评分、模型选择等两模块都用 | CSV 标 `copy` / `common`，测试反向断言 |
| 旧书签/测试仍指向 labs | 入口下线后失效 | `router.replace` 重定向 + 测试迁移 |
| 服务端摘要为中文 | 日志页多语言不完整 | 结构化字段优先；摘要做可识别映射，不伪翻译 |
| API 仍叫 `/api/optimizer/*` | 模块边界不纯粹 | 本轮接受，新增 `/api/model-tools` 聚合；路径重命名留到后续 |
| 适配器「+ 按钮」文案与现状不符 | 用户找不到入口 | 本轮改写文案，不新增手动添加能力 |
| 统一保存栏改变适配器即时保存习惯 | 可能出现未保存即离开 | 草稿 + 脏状态提示 + 保存/还原；离开前提示 |

## 11. 附录

- 完整 i18n 迁移清单：[i18n-key-migration.csv](./i18n-key-migration.csv)
  - 列：`area`、`key`、`zh-CN`、`zh-TW`、`ja`、`disposition`、`notes`
  - `disposition`：`move` / `copy` / `common` / `new` / `delete`
- 相关现有实现：
  - `src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js`
  - `src/app/api/optimizer/route.js`
  - `src/app/api/optimizer/evaluate/route.js`
  - `src/app/api/optimizer/generate/route.js`
  - `src/app/api/optimizer/runs/route.js`
  - `src/app/api/optimizer/assessments/route.js`
  - `src/i18n/runtime.js`
  - `src/shared/components/Sidebar.js`
  - `tests/unit/optimizer-panel.test.js`
  - `tests/unit/optimizer-i18n-literals.test.js`
