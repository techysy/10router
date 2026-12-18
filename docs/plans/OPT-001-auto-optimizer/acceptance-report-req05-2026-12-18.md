# REQ-05 / OPT-RE15 独立验收报告

- 验收对象：`10router` 分支 `local/optimizer-v1.8.7-new`，HEAD `ea5bbf1`（实现提交 `c625a88`）
- 验收日期：2026-12-18
- 验收方式：真实 dev server（`next dev`，端口 20128，临时 `DATA_DIR`）+ 真实 `/api/*` 调用 + 真实 HTTP 抓包小服务 + 浏览器交互 + 全量回归
- 验收边界：只读代码与运行验证，未修改任何业务代码

## 0. 结论

**REQ-05 目前不能算闭环。**

核心执行链（组合展开、只发具体模型、预算、失败归因、记录落库、400 拒绝）大部分可用；但“组合变更后不静默改链”和“模型 → 组合 → 模型”两处存在可复现缺陷，直接违反 OPT-RE15 的禁止项与 UI 通过判据：

| 编号 | 阻断项 | 结论 |
|---|---|---|
| B1 | 组合变更后，只要点一次「保存设置」（哪怕改的是无关设置），服务端会按组合最新成员重新展开，候选链被静默替换，`comboUpdatedAt` 同时刷新，原本的「组合已更新」提示随之消失 | 不通过（禁止项：组合变更后静默改变分析链） |
| B2 | 「模型 → 组合 → 模型」后，`source.type` 已变回 `model`，但 `fallbackOrder` 仍保留组合展开的 4 个备选；页面一句说明已切换为“单模型最快最省”，实际候选链仍是 5 个模型 | 不通过（UI 验收：模型/组合切换后候选链应正确） |
| B3 | 组合成员超过 5 个时，页面只显示「Disabled or unroutable members are skipped. (1)」，没有验收要求的“最多 5 个候选”提示，且把“被 5 个上限截断”误报成“禁用/不可路由” | 不通过（12.3：超过 5 个时页面明确提示） |

因此 **OPT-RE15 状态仍应保持“已实现”，不能改为“已通过”**。

## 1. 验收环境与方法

| 项 | 内容 |
|---|---|
| 代码 | `git switch` 到 `ea5bbf1`（工作区干净） |
| 运行 | `DATA_DIR=/tmp/req05-data npm run dev`，Next.js 16.3.3，实际端口 20128 |
| 数据 | 通过真实 `/api/models/custom`、`/api/combos` 创建 8 个自定义模型与 11 个组合；未直接改业务代码 |
| API 验真 | 全部组合展开/400/预算/记录读取均走真实 HTTP 接口 |
| 运行时抓包 | 临时 HTTP 小服务监听随机端口，`callAnalysisModel` 使用真实 `fetch` 指向该服务，逐条记录请求体 |
| 界面 | 浏览器打开 `http://127.0.0.1:20128/dashboard/optimizer`，真实点击选择器与保存按钮 |
| 清理 | 临时测试文件已删除；临时数据目录仅用于验收 |

## 2. OPT-RE15 逐条判定

### 2.1 必须项

| 必须项 | 判定 | 证据 |
|---|---|---|
| 下拉同时提供具体模型和文本/通用组合 | 通过 | 浏览器确认下拉含 `Combos` / `Models` 两段；`req05-media`（kind=image）不出现；`req05-empty` 组合行禁用 |
| 组合保存时展开为具体模型候选链（≤5） | 通过（数据层） | 6 成员组合保存为 `model=a` + `fallback=[b,c,d,e]`；第 6 个成员被截断；单模型手填 6 个备用也只保留 4 个 |
| 运行时请求体只出现具体模型 | 通过 | 抓包三次请求 `model` 分别为 `openai/req05a`、`openai/req05b`、`openai/req05c`，无 `req05-big` |
| 预算（单次 20s / 总 45s / 最多 3 次 / 每次 1200 tokens）可配置且生效 | 通过 | 默认实测：3 次请求、每次 `max_tokens=1200`、单次超时 20,012ms；显式保存 25000/50000/2/900 后 GET 原样返回，运行时 `max_tokens=800` 生效；总预算 1000ms 时 1.004s 停止 |
| 记录显示命中模型、总 token、总耗时、每次尝试明细 | 通过（数据/接口） | 实时解析落库后记录含 `aiTarget=req05-big`、`aiModel=openai/req05b`、`promptTokens=80`、`completionTokens=40`、`attempts` 2 条；`/api/optimizer/analysis-records` 返回同样字段 |
| 组合变更/删除提示同步，不同步不改变候选链 | **不通过** | 变更：未点同步直接保存，链从 5 个变 2 个且变更提示消失；删除：保存返回 400、转模型链后链保持，删除分支本身可用 |
| 全部不可达或预算耗尽跳过本轮并记录原因 | 通过 | 全 429 → `all_candidates_unreachable`，只发 3 次；慢响应 → `budget_exhausted`，只发 1 次；实时记录 `result=ai_failed`、`reason` 与之一致 |

### 2.2 禁止项

| 禁止项 | 判定 | 证据 |
|---|---|---|
| 把组合名直接发给 `/v1/chat/completions` | 通过 | 抓包请求体无组合名 |
| 无上限串行尝试 | 通过 | 5 候选 + 默认配置只发 3 次，第 4/5 个候选从未被调用 |
| 组合变更后静默改变分析链 | **不通过** | 见 B1：未同步保存把 5 模型链改成 2 模型链，并刷新 `comboUpdatedAt` |
| 只记录最终模型、隐藏失败尝试 | 通过 | 失败尝试以 `promptTokens/completionTokens=null` 保留，页面文案「未返回用量（可能仍计费）」存在 |

### 2.3 UI 与回归子项

| 子项 | 判定 | 说明 |
|---|---|---|
| 组合段只出现文本/通用组合 | 通过 | 媒体组合不在下拉 |
| 搜索组合名能命中、组合行显示成员数/可用数 | 部分通过 | 组合行显示 `5/6`；本轮未单独执行搜索输入，搜索逻辑为代码走查 |
| 选择组合后候选链顺序、预算摘要、一句话说明 | 通过 | 5 个候选顺序 a→e；`3/5 · 20s · 45s · 1200`；组合/单模型文案随选择变化 |
| 组合含禁用/不可路由成员显示“已跳过” | 通过 | `req05-filter` 只保留 `a`，其余 3 个被跳过 |
| 嵌套组合展开、循环不死循环 | 通过 | `outer → inner` 展开为 `a,c,d,b`；`cyc1 ↔ cyc2` 返回 `a,b` |
| 最多 5 个候选提示 | **不通过** | 只显示 `Disabled or unroutable members are skipped. (1)`（B3） |
| 模型 → 组合 → 模型 | **不通过** | 第三次选模型后仍显示 5 个候选（B2） |
| 组合已更新提示 + 同步最新成员 | **不通过** | 提示出现，但预览已是新成员；未同步保存会改链并让提示消失（B1） |
| 组合已删除提示 + 转为模型链 | 通过 | 删除提示出现；直接保存出现可读错误 toast；转模型链后提示消失且链保持 `a,c,d,b` |
| 失败路径可读 | 通过 | toast：`The combo no longer exists; sync the latest members or convert to a model chain`（中文环境对应“组合不存在，请同步最新成员或转为模型链”） |
| 390px / 1440px / 浅色 / 暗色 | 无法验证 | 本轮未做响应式与暗色走查，缺少对应截图与 DOM 证据 |
| 记录详情展开尝试明细（浏览器） | 无法验证（仅接口+代码走查） | 接口字段与页面渲染代码已核对，但未在浏览器逐行展开记录详情 |

## 3. 组合展开实测（真实 API）

请求：`PATCH /api/optimizer`，body `{ autoOptimizer: { analysisModel: ... } }`。

| 用例 | 结果 |
|---|---|
| `req05-big`（6 成员） | 200；`model=openai/req05a`，`fallback=[b,c,d,e]`，`source={type:combo,comboName,comboUpdatedAt}` |
| `req05-filter`（成员 a、已禁用 off、媒体 img、`disabledModels` 中的 b） | 200；只得到 `[a]`，其余 3 个全部跳过 |
| `req05-outer`（a + 嵌套 inner[c,d] + b） | 200；`[a,c,d,b]` |
| `req05-cyc1`（a + cyc2；cyc2 含 b + cyc1） | 200；`[a,b]`，无死循环 |
| `req05-l1 → l2 → l3 → e`（根 + 2 层嵌套） | 200；`[e]`，符合“最多两层嵌套” |
| `req05-l0 → l1 → l2 → l3 → e`（第 3 层嵌套） | **400**“组合没有可用成员”，第三层不再展开 |
| 不存在的组合 | **400**“组合不存在，请同步最新成员或转为模型链” |
| 空组合 | **400**“组合没有可用成员” |
| 媒体组合（kind=image） | **400**“只能选择文本/通用组合” |
| 单模型 + 6 个备用 | 200；`model=a`，`fallback=[b,c,d,e]`（含主模型共 5 个） |
| 空值 | 200；`model=""`，AI 分析关闭 |

显式预算保存：`timeoutMs=25000`、`totalTimeoutMs=50000`、`maxAttempts=2`、`maxOutputTokens=900`，GET 原样返回。

## 4. 运行时抓包（真实 HTTP）

小服务记录到的请求体（第 1 次）：

```json
{"model":"openai/req05a","stream":false,"max_tokens":1200,"messages":[{"role":"user","content":"hi"}]}
```

| 场景 | 结果 |
|---|---|
| 5 候选、第 1/2 个 429、第 3 个 200 | 请求模型序列 `openai/req05a,b,c`；无组合名；`ok=true`；`model=openai/req05c`；`aiTarget=req05-big`；`attempts=3`；`totalPromptTokens=11`、`totalCompletionTokens=22`、`usageComplete=false` |
| 全部 500 | 只请求 a,b,c 三次；`skipped=all_candidates_unreachable`；`attempts=3`；失败尝试 token 为 `null` |
| 总预算 1000ms、上游 2.5s 才响应 | 1.004s 返回；`skipped=budget_exhausted`；`attempts=1`；`error=timeout` |
| 默认预算（不传任何预算字段） | 3 次请求；每次 `max_tokens=1200`；单候选挂起时 20,012ms 超时 |
| 显式 `maxOutputTokens=800` | 请求体 `max_tokens=800` |

## 5. 记录闭环

### 5.1 实时解析写库（真实仓储 + 临时 SQLite）

| 场景 | 记录结果 |
|---|---|
| 两个候选全失败 | `result=ai_failed`、`reason=all_candidates_unreachable`、`aiTarget=req05-big`、`aiModel=null`、`promptTokens=0`、`completionTokens=0`、`attempts=2`（429 + timeout，usage 均为 null） |
| 第 1 个 429、第 2 个成功 | `result=rule_created`、`aiTarget=req05-big`、`aiModel=openai/req05b`、`promptTokens=80`、`completionTokens=40`、`attempts=2` |
| 旧记录 `attemptsJson=NULL` | `attempts=[]`，`aiTarget=null`，`aiModel` 等旧字段正常，不报错 |

### 5.2 查询接口（真实 dev server）

`GET /api/optimizer/analysis-records?signature=...` 返回：

- 新记录：`aiTarget=req05-big`、`attemptsJson` 原始串、`attempts` 已反序列化为 2 条、`promptTokens=0`、`completionTokens=0`、`durationMs=21200`；
- 旧记录：`aiTarget=null`、`attemptsJson=null`、`attempts=[]`。

## 6. 界面走查

1. 选择器初始：`Select a model or combo`；下拉含 `Combos`、`Models`。
2. 选 `openai/req05a`：`Primary openai/req05a`；摘要 `3/3 · 20s · 45s · 1200`；文案“单模型最快最省”。
3. 选 `req05-big`：`Combo` 徽标；候选 `Primary a / Fallback 1 b / 2 c / 3 d / 4 e`；摘要 `3/5`；文案“更稳但更慢更贵”。
4. **再选 `openai/req05a`：单模型文案出现，但候选链仍是 5 个模型（B2）。**
5. 保存 `req05-big`：成功 toast `Optimizer settings saved and applied`。
6. 外部把 `req05-big` 改为 `[a,b]` 后刷新：出现 amber「组合已更新」提示，但候选链已显示 `a,b`，不是保存时的 `a-e`；点「同步最新成员」后仍为 `a,b`（B1 的界面侧表现）。
7. 保存 `req05-outer` 后外部删除该组合：出现「组合已删除」提示；直接点保存出现可读红色 toast；点「转为模型链」后提示消失、链保持 `a,c,d,b`；再次保存成功。
8. 组合 6 成员时页面只提示“Disabled or unroutable members are skipped. (1)”，没有“最多 5 个候选”（B3）。

## 7. 回归与边界检查

### 7.1 优化器全量

```text
cd tests && npx vitest run optimizer --reporter=json --outputFile=/tmp/req05-optimizer-results.json
```

- 42 个测试文件、318 个用例：**317 通过 / 1 失败**。
- 唯一失败：`unit/optimizer-rule-repository.test.js :: ruleRepository 归档后 7 天内禁止同 ruleKey 重新生成，超过后允许`。
- 该文件与用例在 `7871cec5..ea5bbf1` 中均未改动；在父提交 `7871cec5` 的独立 worktree 复跑同样失败 → **预存在失败，不是 REQ-05 引入**。

### 7.2 全量基线闸门

```text
cd tests && npx vitest run --reporter=json --outputFile=/tmp/req05-full-results.json
node tests/__baseline__/verify-no-regression.mjs /tmp/req05-full-results.json
```

- 728 个文件、8695 个用例：8567 通过 / 39 失败 / 89 跳过。
- 闸门退出码 1，报 4 个 pass→fail + 1 个 missing。逐条归因：

| 闸门项 | 归因 |
|---|---|
| `migration-006...`、`migration-009...` 期望最新迁移版本 10，实际 16 | 父提交 `7871cec5` 已有迁移 015，实际为 15，同样失败；在父提交 worktree 复跑确认 |
| `optimizer-rule-repository...` 归档冷却 | 父提交 worktree 复跑同样失败 |
| `provider-rate-limit-http.integration...` | 父提交 worktree 复跑同样失败（真实 HTTP 用例，与 REQ-05 文件无关） |
| `endpoint-digest-24h-window... :: ... says 24h, not today` | 分支内 `0acb9075` 已把用例改名为 `says today, not 24h`，基线仍保留旧名；该文件单独运行 7 个用例全部通过 → 基线漂移，不是 REQ-05 |

结论：**没有发现由 REQ-05 改动文件导致的回归**；但官方闸门在当前基线下是红的，且 `known-inventory.json` 中优化器用例数为 0，闸门无法覆盖优化器套件，因此本报告同时做了优化器逐用例对照与父提交复跑。

### 7.3 `open-sse` 边界

```text
npm run check:open-sse
```

**PASS**：`open-sse/` 没有白名单外差异（17 个白名单文件 + `AGENTS.md` 豁免）。

## 8. 缺陷定位（只读代码，不含修复）

| 缺陷 | 代码位置 | 说明 |
|---|---|---|
| B1 未同步保存静默改链 | [route.js](../../../src/app/api/optimizer/route.js#L130-L151) + [analysisTarget.js](../../../src/lib/optimizer/analysisTarget.js#L121-L146) | `source.type=combo` 时无条件按“当前组合”重算，未比较 `source.comboUpdatedAt`；因此任何 PATCH 都会跟随最新成员，并写入新的 `comboUpdatedAt` |
| B1 界面预览与提示矛盾 | [AnalysisModelPicker.js](../../../src/app/(dashboard)/dashboard/optimizer/AnalysisModelPicker.js#L54-L68) | `changed` 状态下仍用当前组合展开预览，而不是已保存的 `model/fallbackOrder` |
| B2 组合转模型残留备用链 | [AnalysisModelPicker.js](../../../src/app/(dashboard)/dashboard/optimizer/AnalysisModelPicker.js#L87-L90) | `selectModel` 只改 `model` 与 `source`，没有清空组合带来的 `fallbackOrder` |
| B3 5 个上限提示缺失 | [AnalysisModelPicker.js](../../../src/app/(dashboard)/dashboard/optimizer/AnalysisModelPicker.js#L230) | 把“超过 5 个被截断”累加进 `skipped`，复用“禁用/不可路由”文案 |

建议修复方向（未实施）：

1. 保存时若 `source.type=combo` 且 `source.comboUpdatedAt` 与当前 `combo.updatedAt` 不一致，保留已保存链（或返回 409 要求显式同步），只有显式同步动作才重算。
2. `selectModel` 切换来源时清空 `fallbackOrder`，或提供可见、可编辑的备用链。
3. 区分 `capped` 与 `skipped`，单独显示“最多保留 5 个候选”。
4. `changed/deleted` 状态下预览改用已保存的 `model + fallbackOrder`。

## 9. 无法验证项与缺口

1. **390px / 1440px 响应式与浅色/暗色**：本轮未做，缺少截图与 DOM 证据。
2. **记录详情页的浏览器逐行展开**：接口字段与渲染代码已核对，但未在浏览器点击展开。
3. **搜索框输入命中的浏览器验证**：只做了代码走查，未单独输入搜索词。
4. **目录抓取失败时的可用性过滤**：`normalizeAnalysisModelSave` 在模型目录为空时 `availableModels=null`，会 fail-open 不过滤禁用/不可路由成员；本轮未构造“目录抓取失败”场景。
5. **基线缺口**：`tests/__baseline__/known-inventory.json` 没有优化器用例（0 条），官方闸门无法判断优化器 pass→fail，只能靠父提交复跑与人工对照。

## 10. 最终判定

REQ-05 的执行内核（组合作为入口、具体模型链执行、预算、归因、记录、400 校验）已经可用，但 **OPT-RE15 仍有三项不通过**：

- 组合变更后未同步保存会静默改链并清除变更提示（禁止项）；
- 模型 → 组合 → 模型后仍是 5 模型链（UI 判据）；
- 超过 5 个成员没有“最多 5 个候选”提示（12.3 判据）。

在这三项修复并复验前，**REQ-05 不能算闭环，`docs/验收清单.md` 中 OPT-RE15 不应从“已实现”改为“已通过”。**
