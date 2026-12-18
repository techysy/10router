> **已废弃（2026-12-19）**：TeleAgent 供应商已整体移除，本文仅作历史追溯。文中需求/验收条目（如 TA-REQ-*、ACC-TA-*）全部作废，所述代码路径、接口、配置均已删除；相对链接可能失效。

# REQ-05 / OPT-RE15 独立验收报告（复验版）

- 第一轮验收：`local/optimizer-v1.8.7-new` @ `ea5bbf1`，结论“未闭环”，3 个阻断项见 §2。
- 复验对象：`fix/req05-combo-chain` @ `350f5229`（基于 `fed6d40b`，已包含第一轮报告提交 `07b262d7`）
- 对照基线：`local/optimizer-v1.8.7-new` 当前远端 `a43cc014`
- 验收日期：2026-12-18
- 验收方式：真实 dev server（`next dev`，端口 20128，临时 `DATA_DIR`）+ 真实 `/api/*` 调用 + 真实 HTTP 抓包小服务 + 浏览器交互 + 全量回归
- 验收边界：只读代码与运行验证，未修改任何业务代码；未合并 `local/optimizer-v1.8.7-new`

## 0. 结论

**三个阻断项在 `fix/req05-combo-chain` 上均已闭环；在本分支范围内，REQ-05 / OPT-RE15 可以判定通过。**

但该分支落后 `local/optimizer-v1.8.7-new` 当前远端 9 个提交（TeleAgent/安全相关，见 §7），**不能直接合并或作为发布分支**；合并前需要 rebase 到当前 `local/optimizer-v1.8.7-new` 并重跑一次冒烟。

| 编号 | 第一轮阻断项 | 复验判定 | 关键证据 |
|---|---|---|---|
| B1 | 未同步保存会静默重算组合链并刷新快照 | **通过** | 组合从 `[a,b,c,d,e,f]` 改为 `[a,b]` 后，保存旧配置 + 无关开关，链仍为 `a-e`、快照仍是旧 `comboUpdatedAt`，仅返回 `analysisOutdated=true`；显式同步后才变为 `a,b` |
| B2 | 模型 → 组合 → 模型后残留 5 模型链 | **通过** | 浏览器切回单模型后候选链只剩 `Primary openai/req05a`，摘要 `3/3`，无 Fallback |
| B3 | 超过 5 个成员没有“最多 5 个候选”提示 | **通过** | 6 成员组合显示 5 个候选、`3/5`，并出现“最多保留 5 个候选，从第 6 个起被截断。”对应中英文词条 |

## 1. 复验环境

| 项 | 内容 |
|---|---|
| 代码 | `fix/req05-combo-chain` @ `350f5229`（工作区干净） |
| 运行 | `DATA_DIR=/tmp/req05b-data npm run dev`，Next.js 16.3.3，端口 20128 |
| 数据 | 通过真实 `/api/models/custom`、`/api/combos` 创建 8 个自定义模型与 12 个组合 |
| API 验真 | 组合展开、无关保存、显式同步、400、预算均为真实 HTTP 请求 |
| 运行时抓包 | 临时 HTTP 小服务记录 `callAnalysisModel` 的真实请求体 |
| 界面 | 浏览器打开 `http://127.0.0.1:20128/dashboard/optimizer`，真实点击选择器、同步、转换与保存 |
| 清理 | 临时测试文件已删除；临时数据目录仅用于验收 |

## 2. 三个阻断项复核

### B1 无关设置保存不再重算已保存链

真实 API 顺序：

1. 保存 `req05-big`（6 成员）→ `model=a`，`fallback=[b,c,d,e]`，`comboUpdatedAt=2026-12-18T03:54:02.535Z`。
2. 外部把组合成员改为 `[a,b]` → `comboUpdatedAt=2026-12-18T03:54:15.120Z`。
3. 把第 1 步的旧配置原样保存，并同时改无关开关 `enabled/autoDisable`：

```json
{"model":"openai/req05a",
 "fallbackOrder":["openai/req05b","openai/req05c","openai/req05d","openai/req05e"],
 "source":{"type":"combo","comboName":"req05-big","comboUpdatedAt":"2026-12-18T03:54:02.535Z"},
 "outdated":true}
```

链和旧快照都保留，没有跟随新成员，`analysisOutdated=true` 供页面继续提示。

4. 模拟“同步最新成员”：提交 `fallback=[b]` 且快照使用新 `comboUpdatedAt` → 返回 `model=a, fallback=[b], comboUpdatedAt=新值, outdated=false`。

浏览器侧：

- 刷新后出现 amber「组合已更新」提示；
- **同步前候选链仍显示保存时的 `a-e` 5 个候选**，不是新的 `a,b`；
- 点「Sync latest members」后链变为 `a,b`，提示消失；
- 保存成功。

### B2 切回单模型候选链归零

浏览器实测「模型 → 组合 → 模型」：

1. 选 `openai/req05a`：`Primary openai/req05a`，摘要 `3/3`；
2. 选组合 `req05-big`：5 个候选，摘要 `3/5`；
3. 再选 `openai/req05a`：**只剩 `Primary openai/req05a`，摘要 `3/3`，无 Fallback**。

API 侧单模型 `fallbackOrder=[]` 保存后为 `model=openai/req05a, fallbackOrder=[], source.type=model`。
「转为模型链」路径仍保留原链（见 §3），不会被误清空。

### B3 超过 5 个成员提示上限截断

6 成员组合 `req05-big`：

- 候选链 5 个（a-e），预算摘要 `3/5`；
- 出现提示：`At most 5 candidates are kept; members from the 6th onward are truncated.`
- 中文词条已核对：`最多保留 {max} 个候选，从第 {next} 个起被截断。`，渲染后即“最多保留 5 个候选，从第 6 个起被截断。”
- 单元测试对 7 成员组合断言 `truncated=2`、`skipped=0`，不再把上限截断混入“禁用/不可路由”。

## 3. 上一轮已通过能力回归

| 用例 | 结果 |
|---|---|
| 6 成员组合 | 200；`a` + `[b,c,d,e]`（共 5 个） |
| 禁用/媒体/`disabledModels` 过滤 | 200；只保留 `a`，其余 3 个跳过 |
| 嵌套 `outer(a + inner[c,d] + b)` | 200；`[a,c,d,b]` |
| 循环 `cyc1 ↔ cyc2` | 200；`[a,b]`，无死循环 |
| 2 层嵌套 `l1 → l2 → l3 → e` | 200；`[e]` |
| 第 3 层嵌套 `l0 → l1 → l2 → l3 → e` | **400**“组合没有可用成员” |
| 不存在的组合 | **400**“组合不存在，请同步最新成员或转为模型链” |
| 空组合 | **400**“组合没有可用成员” |
| 媒体组合（kind=image） | **400**“只能选择文本/通用组合” |
| 单模型 + 6 个备用 | 200；`model=a`，`fallback=[b,c,d,e]`（保留 4 个） |
| 空值 | 200；`model=""`，AI 分析关闭 |
| 预算持久化 | 200；`25000/50000/2/900` 原样返回 |

## 4. 运行时抓包与失败语义

抓到的请求体：

```json
{"model":"openai/req05a","stream":false,"max_tokens":1200,"messages":[{"role":"user","content":"hi"}]}
```

| 场景 | 结果 |
|---|---|
| 5 候选、第 1/2 个 429、第 3 个 200 | 只请求 `a,b,c`，无组合名；`aiModel=openai/req05c`；`attempts=3`；`totalPromptTokens=11` |
| 全部 500 | 只请求 `a,b,c`；`skipped=all_candidates_unreachable`；`attempts=3` |
| 总预算 1000ms、上游 2.5s | 1.007s 返回 `budget_exhausted`；`attempts=1` |
| 显式 `source=model` 且链为 `a,c,d,b` | 实际请求序列 `a,c,d,b`，共 4 次；“转为模型链”不会被运行时截成单模型 |
| 每次输出上限 | 请求体 `max_tokens=1200` |

## 5. 记录闭环

| 场景 | 记录 |
|---|---|
| 两个候选全失败 | `result=ai_failed`、`reason=all_candidates_unreachable`、`aiTarget=req05-big`、`aiModel=null`、`promptTokens=0`、`attempts=2` |
| 第 1 个 429、第 2 个成功 | `result=rule_created`、`aiTarget=req05-big`、`aiModel=openai/req05b`、`promptTokens=80`、`completionTokens=40`、`attempts=2` |
| 旧记录 `attemptsJson=NULL` | `attempts=[]`、`aiTarget=null`，不报错 |

## 6. 界面复验

| 操作 | 观察 |
|---|---|
| 选单模型 `openai/req05a` | 1 个候选，`3/3`，单模型文案 |
| 选组合 `req05-big` | 5 个候选，`3/5`，上限提示出现 |
| 再切回单模型 | 候选链归零为 1 个，`3/3` |
| 组合被外部修改后刷新 | amber 变更提示；同步前链仍为旧 `a-e`；同步后变 `a,b`，提示消失 |
| 组合被外部删除后刷新 | deleted 提示；直接保存出现可读错误 `The combo no longer exists; sync the latest members or convert to a model chain` |
| 点「转为模型链」 | 提示消失，候选链保持 `a,c,d,b`；保存成功 |

非阻断观察：嵌套组合 `req05-outer` 在下拉行显示 `4/3`（4 个展开后的可用具体模型 / 3 个声明成员），数字口径不一致，仅为展示问题，不影响候选链与保存结果。

## 7. 与 `local/optimizer-v1.8.7-new` 的差异

- `fix/req05-combo-chain` @ `350f5229` 基于 `fed6d40b`；
- `local/optimizer-v1.8.7-new` 当前远端为 `a43cc014`，比 `fed6d40b` 多 **9 个提交**、46 个文件（+2219/-124）；
- 差异集中在 TeleAgent 接入、CDP/书签、网关 Key、错误脱敏与 provider 路由，例如：
  - `src/sse/services/teleagentCdp.js`
  - `src/sse/services/teleagentGatewayKey.js`
  - `src/sse/services/errorRedaction.js`
  - `src/app/api/oauth/teleagent/*`
  - `src/app/api/providers/*`
  - `open-sse/executors/teleagent.js`
- 这些差异与 `analysisModel` / `analysisTarget` / `analysisModelClient` / 优化器设置与记录无文件重叠，**对本轮 REQ-05 结论无影响**；
- 但分支缺少上述 9 个提交，**不能直接合并或发布**；按用户要求未执行合并，只记录差异与影响。

## 8. 回归与边界检查

### 8.1 定向用例

```text
npx vitest run unit/optimizer-analysis-target.test.js unit/optimizer-analysis-model.test.js unit/optimizer-api-contract.test.js unit/optimizer-analysis-records.test.js
```

4 个文件、28 个用例全部通过。

### 8.2 优化器全量

```text
npx vitest run optimizer --reporter=json --outputFile=/tmp/req05b-optimizer-results.json
```

- 42 个文件、320 个用例：**319 通过 / 1 失败**；
- 唯一失败：`optimizer-rule-repository.test.js :: ruleRepository 归档后 7 天内禁止同 ruleKey 重新生成，超过后允许`；
- 该失败在第一轮 `ea5bbf1` 与父提交复跑中同样存在，属预存在失败；本分支 4 个修复提交未新增失败。

### 8.3 全量基线闸门

```text
npx vitest run --reporter=json --outputFile=/tmp/req05b-full-results.json
node tests/__baseline__/verify-no-regression.mjs /tmp/req05b-full-results.json
```

- 728 个文件、8697 个用例：8569 通过 / 39 失败 / 89 跳过；
- 闸门退出码 1，报告与第一轮完全相同的 4 个 pass→fail + 1 个 missing：
  - `migration-006` / `migration-009`：期望最新迁移版本 10，实际 16；父提交已有迁移 015，第一轮已在父提交复跑确认；
  - `optimizer-rule-repository`：第一轮已在父提交复跑确认；
  - `provider-rate-limit-http.integration`：第一轮已在父提交复跑确认；
  - `endpoint-digest-24h-window :: ... says 24h, not today`：分支内改名导致基线漂移，该文件单独运行全部通过；
- 本分支 4 个修复提交没有新增任何失败。

### 8.4 `open-sse` 边界

```text
npm run check:open-sse
```

**PASS**：`open-sse/` 没有白名单外差异。

## 9. 未验证项与残余风险

1. 390px / 1440px 响应式、浅色/暗色仍未做浏览器走查。
2. 记录详情页的浏览器逐行展开未重做，数据字段与渲染代码已核对。
3. 搜索框输入命中的浏览器验证未重做。
4. 模型目录为空时 `availableModels=null`，禁用/不可路由过滤会 fail-open；本轮未构造目录抓取失败场景。
5. `known-inventory.json` 仍无优化器用例，官方闸门无法覆盖优化器套件；本轮继续用逐用例结果与父提交复跑来判定。

## 10. 最终判定

- **B1 / B2 / B3 三个阻断项已闭环。**
- 在本分支 `fix/req05-combo-chain` @ `350f5229` 范围内，**REQ-05 / OPT-RE15 可以判定通过**，`docs/验收清单.md` 中 OPT-RE15 可考虑从“已实现”推进到“已通过”。
- 该判定不能自动外推到 `local/optimizer-v1.8.7-new` 当前远端：分支落后 9 个 TeleAgent/安全提交，合并前必须 rebase 并重跑冒烟。
