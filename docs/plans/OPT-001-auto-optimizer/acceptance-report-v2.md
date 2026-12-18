# OPT-001 智能路由 v2 验收测试报告

- 分支：`local/optimizer-v1.8.7-new`
- 初次验收提交：`6ae1cc5f`（含 `7ae78766` 限流即时生效、`8dd32030` TTL 基线恢复、`1460e6a7` 删除未知签名/候选链路）
- 复核提交：`c8a53726`（含 `b9cb5e76`/`63cebe31`/`d9a8447f`/`ede6c37b`/`4dfe83ea` 修复）
- 验收依据：[requirements-v2.md](./requirements-v2.md)、[docs/验收清单.md](../../验收清单.md) §8（OPT-RE10～RE14）
- 执行日期：2026-12-18
- 执行方式：vitest 验收用例 + 真实 `next dev` 服务 HTTP 验证
- 业务代码改动：无（仅新增验收测试与本报告）

> **复核更新（2026-12-18，代码提交 `c8a53726`，分支 `e5b0a440` 仅文档）**：前次验收的 8 条失败已全部关闭。独立重跑 2 个用例文件 **25/25 通过**；抽查 ruleKey、`/api/settings`、刷新失败三处实现均符合要求；优化器全量 **320/320 通过**（需先 `git fetch origin tag v1.8.7`，否则 i18n 基线用例会因缺少本地 tag 报环境错误）。§1～§5 保留 `6ae1cc5f` 的初次验收记录作为对照，最新复核结论见 **§7**。

## 1. 初次验收结论（`6ae1cc5f`，已被 §6/§7 复核更新）

**OPT-001 v2 尚未闭环：5 条验收项中 1 条通过、2 条部分通过、2 条失败。**

> 2026-12-18 复测更新：报告中 8 条失败用例已逐项修复，25/25 全部通过，详见 [§6 修复后状态](#6-修复后状态2026-12-18-复测)。本节保留修复前结论作为基线。

| 验收项 | 结论 | 通过/失败用例 | 主要原因 |
|---|---|---|---|
| OPT-RE10 旧版清零与单一权威 | **失败** | 1 / 3 | 旧设置字段 `minAnalysisIntervalSeconds`、`logWindowLines` 仍在默认值、设置 API 与读取路径；候选审核与未知签名轮询已删除 |
| OPT-RE11 定时分析移除，历史日志仅手动 | **通过** | 3 / 0 | 24 小时 tick 零 AI、零日志读取、零历史 job；仅手动 job 入口；启动与首次 tick 不分析 |
| OPT-RE12 解析后立即生效（含限流类） | **部分通过** | 4 / 1 | 非限流类与限流类都能立即命中；但快照刷新失败仍静默返回成功 |
| OPT-RE13 覆盖一致性与并发 | **失败** | 1 / 2 | 同 `(provider, category)` 不同 `action` 会留下两条 active；不同签名覆盖时旧条件既不合并也无替换审计 |
| OPT-RE14 avoid/降权 TTL 上限与自动恢复 | **条件通过** | 5 / 1 | 基线、59/61 分钟恢复、30 天夹取、重启过期、restored 事件均通过；但 24h/7d 常量仍硬编码在宿主/引擎文件，未集中到 `open-sse/config` |
| 补充项：分析记录可追溯 | **部分通过** | 3 / 1 | 历史 job 的非错误/重复/命中规则/AI 失败/配额记录齐全；实时解析同签名重复报错不留记录；历史记录 `jobId` 为空 |

验收用例合计 **25 条：17 通过，8 失败**。相关既有优化器测试（6 个套件、36 条）全部通过，说明失败集中在 v2 口径的遗留差异，不是测试环境或基线本身导致。

## 2. 执行环境与限制

- Node `v22.23.4`，npm `10.9.9`，Next.js `16.3.3`（Turbopack）。
- 依赖：`npm ci` 成功；`tests/` 目录因 npm 10 的 arborist 缺陷需用
  `npm install --no-save --legacy-peer-deps vitest@4.1.12 esbuild` 安装测试运行器。
- 真实服务：`DATA_DIR=/tmp/10router-e2e JWT_SECRET=... INITIAL_PASSWORD=... npm run dev`，
  通过 `https_proxy=http://127.0.0.1:18080` 启动，服务正常监听 `20128`，迁移 #1～#14 全部执行成功。
- 未覆盖：真实上游 429/500 错误链路（没有可用供应商凭据，且不希望消耗真实模型额度）；
  真实 AI 模型调用（验收中使用 mock 返回值）；7 天 TTL 真实等待（使用注入时间/伪造时钟）；
  OS 级进程重启（通过关闭数据库、清空全局运行时状态并重新加载模块模拟）；浏览器 DOM 视觉检查
  （使用 HTTP API + 源码静态检查）。

## 3. 验收用例执行结果

复现命令：

```bash
cd tests
npx vitest run unit/optimizer-acceptance-v2.test.js unit/optimizer-acceptance-scheduler-v2.test.js --reporter=verbose
```

测试文件：

- [optimizer-acceptance-v2.test.js](../../../tests/unit/optimizer-acceptance-v2.test.js)
- [optimizer-acceptance-scheduler-v2.test.js](../../../tests/unit/optimizer-acceptance-scheduler-v2.test.js)

### OPT-RE10 旧版清零与单一权威（4 条，1 通过 3 失败）

| 用例 | 期望 | 实际 | 结果 |
|---|---|---|---|
| RE10-1 默认设置与规范化 | `DEFAULT_AUTO_OPTIMIZER` / `normalizeAutoOptimizer` 不含旧字段 | 仍含 `minAnalysisIntervalSeconds: 60`、`logWindowLines: 5000` | 失败 |
| RE10-2 设置保存/读取 JSON | `getSettings()` 不回填旧字段 | 仍回填 | 失败 |
| RE10-3 运行时代码静态扫描 | 无旧字段、5/10/20、旧轮询 worker | 仍命中 3 处旧字段读取/归一化 | 失败 |
| RE10-4 候选审核入口 | 候选确认/驳回 API 与 UI 不再是生产入口 | API 已删除（404），UI 入口已移除 | 通过 |

证据：

- [settingsRepo.js](../../../src/lib/db/repos/settingsRepo.js#L26-L27) 默认值仍定义 `minAnalysisIntervalSeconds`、`logWindowLines`；
  [settingsRepo.js](../../../src/lib/db/repos/settingsRepo.js#L284-L286) 仍做归一化写回。
- [analysisService.js](../../../src/lib/optimizer/analysisService.js#L62) 仍读取 `settings.logWindowLines`。
- 真实服务 `GET /api/settings` 返回的 `autoOptimizer` 仍包含
  `"minAnalysisIntervalSeconds":60,"logWindowLines":5000`。
- 已确认清零的部分：`unknownSignatureWorker.js`、`unknownSignaturesRepo.js` 的出队阈值已删除；
  `GET /api/optimizer/rules/candidates` 返回 `404`；规则页不再有候选确认/驳回入口。

### OPT-RE11 定时分析移除，历史日志仅手动（3 条，全部通过）

| 用例 | 期望 | 实际 | 结果 |
|---|---|---|---|
| RE11-1 24 小时 tick | 仅到期/衰减/刷盘/快照，AI/日志/历史 job 均为 0 | 生命周期调用 >1440 次；所有分析入口 0 次 | 通过 |
| RE11-2 启动与首次 tick | 不自动分析 | 0 次 AI/历史 job | 通过 |
| RE11-3 单一手动入口 | 调度器不引用分析/AI/日志模块；`runColdStartJob` 仅 jobs 路由调用 | 源码检查通过 | 通过 |

证据：

- [optimizerScheduler.js](../../../src/sse/services/optimizerScheduler.js#L1-L6) 只导入设置、到期、衰减、刷盘、运行时刷新；
  [optimizerScheduler.js](../../../src/sse/services/optimizerScheduler.js#L16-L47) tick 内没有任何日志读取或 AI 调用。
- 真实服务启动及运行期间日志没有自动 `ANALYZE_JOB`；手动
  `POST /api/optimizer/rules/jobs` 后日志才出现 `ANALYZE_JOB ... action=start/completed`。

### OPT-RE12 解析后立即生效（含限流类）（5 条，4 通过 1 失败）

| 用例 | 期望 | 实际 | 结果 |
|---|---|---|---|
| RE12-1 未命中立即异步触发 | 未命中立即异步触发且不阻塞；命中不触发 | 未命中已异步触发；命中不触发 | 通过 |
| RE12-2 非限流类立即命中 | 写规则后不推进调度时间，下一次同签名 `RULE_HIT` | 下一次请求命中 `server_error` 规则 | 通过 |
| RE12-3 限流类立即命中 | 429 解析后冷却/规则立即进入请求路径 | 下一次同签名 429 命中 cooldown 规则 | 通过 |
| RE12-4 快照刷新失败 | 不得静默返回成功 | 刷新抛错后仍返回 `ok: true` | **失败** |
| RE12-5 命中现有规则 | 按规则处理，不再调 AI | 已命中并跳过 AI | 通过 |

证据：

- 限流类已改为写入带 TTL 的 cooldown 规则并立即刷新：
  [realtimeRuleParser.js](../../../src/lib/optimizer/realtimeRuleParser.js#L156-L163)、
  [realtimeRuleParser.js](../../../src/lib/optimizer/realtimeRuleParser.js#L206-L219)；
  [autoRuleWriter.js](../../../src/lib/optimizer/autoRuleWriter.js#L19-L23) 为限流类配置 10～15 分钟 TTL。
- [autoRuleWriter.js](../../../src/lib/optimizer/autoRuleWriter.js#L64-L66) 快照刷新使用 `.catch(() => null)` 吞掉失败，仍返回写入成功，
  不符合“刷新失败必须记录明确原因，不得静默返回成功”。

### OPT-RE13 覆盖一致性与并发（3 条，1 通过 2 失败）

| 用例 | 期望 | 实际 | 结果 |
|---|---|---|---|
| RE13-1 不同 action 同槽位 | 同 `(provider, category)` 只有 1 条 active | `avoid` 与 `cooldown` 各留 1 条，共 2 条 | **失败** |
| RE13-2 连续 3 个不同签名 | version 递增；旧签名仍命中或替换有审计 | version 递增；旧签名不命中，`updated` 事件也没有旧条件摘要 | **失败** |
| RE13-3 并发 10 次写同 ruleKey | 不产生两条 active | 唯一索引保证 1 条 active | 通过 |

证据：

- [ruleRepository.js](../../../src/lib/optimizer/ruleRepository.js#L21-L25) `ruleKey` 含 `action`，动作变化即生成新键，无法保证同 provider/category 唯一。
- [ruleRepository.js](../../../src/lib/optimizer/ruleRepository.js#L117-L141) 更新分支直接覆盖 `matchJson`，
  [ruleRepository.js](../../../src/lib/optimizer/ruleRepository.js#L141) 只记录 `{ ruleKey, version }`，没有旧条件摘要或 `overwritten` 事件。
- 并发保护依赖 [schema.js](../../../src/lib/db/schema.js#L273) 的 active 唯一索引，因此 active 计数为 1。

### OPT-RE14 avoid/降权 TTL 上限与自动恢复（6 条，5 通过 1 失败）

| 用例 | 期望 | 实际 | 结果 |
|---|---|---|---|
| RE14-1 写入前基线 | 保存 `baselineWeight` / `baselineStatus` 或等价字段 | 已保存 55 / active | 通过 |
| RE14-2 1 小时 TTL 59/61 分钟 | 59 分钟生效；61 分钟恢复基线并退出匹配 | 59 分钟 active；61 分钟 archived，`restoredWeight=55` | 通过 |
| RE14-3 30 天 TTL | 夹到 7 天硬上限 | `ttlMs`/`maxTtlMs` 均夹到 7 天 | 通过 |
| RE14-4 进程重启 | 重启后过期规则在首个请求前不生效 | 运行时快照过滤过期规则，首个请求不命中 | 通过 |
| RE14-5 生命周期事件 | 有 `expired/restored` 事件并记录前后权重 | `restored` 事件含 `previousWeight`/`restoredWeight`/`baselineWeight` | 通过 |
| RE14-6 常量集中 | 24h/7d 常量来自 `open-sse/config` | 仍硬编码在 `autoRuleWriter.js` 与 `errorRouter.js` | **失败** |

证据：

- 基线字段与迁移：[schema.js](../../../src/lib/db/schema.js#L255-L261)、
  [013-optimizer-rule-restore-baseline.js](../../../src/lib/db/migrations/013-optimizer-rule-restore-baseline.js)。
- 到期恢复：[ruleRepository.js](../../../src/lib/optimizer/ruleRepository.js#L201-L235) 写入 `restoredAt`/`restoredWeight` 并记录 `restored` 事件；
  [optimizerRuntime.js](../../../src/sse/services/optimizerRuntime.js#L55-L65) 在刷新时过滤已过期规则。
- 30 天夹取：[autoRuleWriter.js](../../../src/lib/optimizer/autoRuleWriter.js#L27-L54)。
- 遗留：`HOUR_MS`/`DAY_MS`、`7 * DAY_MS` 仍在 [autoRuleWriter.js](../../../src/lib/optimizer/autoRuleWriter.js#L5-L23)，
  `AVOID_DEFAULT_TTL_MS = 24h` 仍在 [errorRouter.js](../../../open-sse/services/errorRouter.js#L72)，未进入 `open-sse/config`。
- 次要观察：`buildAutoRuleInput` 未把 `candidate.weight` 写入规则，`restored` 事件里的 `previousWeight` 会是 `null/0`；
  基线 `baselineWeight` 与恢复值 `restoredWeight` 仍然正确。

### 补充项：分析记录可追溯（4 条，3 通过 1 失败）

| 用例 | 期望 | 实际 | 结果 |
|---|---|---|---|
| A-1 历史 job 全类型记录 | 非错误、重复、命中规则、AI 失败都有结果与原因；重复/命中签名不调 AI | 全部满足；重复与命中签名未调用 AI | 通过 |
| A-2 历史 job 配额超限 | 不调 AI，记录 `skipped_quota` 与原因 | 满足 | 通过 |
| A-3 实时解析重复报错 | 同签名第二次报错也留记录 | 命中 5 分钟缓存后直接返回，没有新记录 | **失败** |
| A-4 实时解析 AI 失败/配额 | 写入 `ai_failed` / `skipped_quota` 与原因 | 满足 | 通过 |

证据：

- 历史 job 的记录构造覆盖完整：[coldStartJob.js](../../../src/lib/optimizer/coldStartJob.js#L270-L333)。
- 实时解析缓存直接返回、跳过 `recordOutcome`：[realtimeRuleParser.js](../../../src/lib/optimizer/realtimeRuleParser.js#L247-L248)。
- 真实服务手动 job 产生的分析记录中 `jobId` 为 `null`，而页面支持按 `jobId` 过滤
  （[RuleEngineClient.js](<../../../src/app/(dashboard)/dashboard/optimizer/rules/RuleEngineClient.js#L201-L207>)），
  导致 job 详情按 jobId 查不到记录；记录本身可按 `entryFingerprint` 查到。

## 4. 关键问题清单（按严重度）

1. **P0 同槽位覆盖不唯一**：`ruleKey` 含 `action`，不同动作会产生两条 active；同 action 覆盖时旧签名条件被静默替换，
   违反 RE13 与 REQ-03 的覆盖唯一性/审计要求。
2. **P1 旧版没有清零**：`minAnalysisIntervalSeconds`、`logWindowLines` 仍在默认值、设置 API 和读取路径，
   违反 RE10/REQ-01。候选审核与未知签名轮询已删除，这部分已通过。
3. **P1 刷新失败被吞**：规则已落库但快照刷新失败仍返回成功，下一请求不会命中，违反 RE12。
4. **P1 TTL 常量未集中**：24h/7d 常量仍散落在 `autoRuleWriter.js` 与 `errorRouter.js`，未进入 `open-sse/config`，
   不满足 REQ-04 的常量集中要求。
5. **P2 实时重复报错无分析记录**：只记录首次解析终态，无法按第二次日志追溯。
6. **P2 分析记录缺 `jobId`**：历史 job 记录全部 `jobId: null`，页面 jobId 过滤与 job 详情联动失效。
7. **P2 avoid 规则自身 weight 未持久化**：`buildAutoRuleInput` 丢弃 `candidate.weight`，`restored` 事件的前置权重为空；
   基线/恢复值本身正确。

## 5. 未覆盖与后续建议

- 未覆盖真实上游错误链路：需要在有可用供应商账号的环境中触发 429/500/quota/queue，观察真实日志与请求级 `RULE_MISS → AI → RULE_HIT`。
- 未覆盖真实 AI 归纳：验收用 mock 模型输出，未验证真实模型 JSON 稳定性、超时与 token 配额。
- 未覆盖 24 小时真实墙钟与 7 天真实到期：分别用 1440 次 fake timer 与注入 `now` 模拟。
- 未做浏览器 DOM 截图：设置页/规则页入口使用源码扫描 + HTTP API 验证；如需视觉证据，可再补 Playwright/DOM 断言。

建议修复顺序：先做 RE13 覆盖唯一性（P0），再清理 RE10 旧字段与 RE12 刷新失败（P1），
最后把 TTL 常量迁入 `open-sse/config` 并补实时重复记录、`jobId`、avoid 权重持久化（P1/P2）。

## 6. 修复后状态（2026-12-18 复测）

> 以下为架构方复测自述，独立复核见 §7。

- 复测提交：`c8a53726`（基线 `ca327b2f` 上按项修复，未 force）
- 复现命令：`cd tests && npx vitest run unit/optimizer-acceptance-v2.test.js unit/optimizer-acceptance-scheduler-v2.test.js --reporter=verbose`
- 复测结果：**25 条用例全部通过（25 passed / 0 failed）**
- 回归：`unit/optimizer-*.test.js` **320 passed / 320**；`npm run check:open-sse` PASS

### 6.1 8 条失败用例与修复提交

| 失败用例 | 修复提交 | 修复内容 |
|---|---|---|
| RE10-1 默认设置与规范化仍含旧字段 | `63cebe31` | 删除 `DEFAULT_AUTO_OPTIMIZER` 中 `minAnalysisIntervalSeconds`、`logWindowLines` |
| RE10-2 设置保存/读取仍回填旧字段 | `63cebe31` | 删除 `normalizeAutoOptimizer` 对两个旧字段的归一化写回，读取路径统一走 normalize |
| RE10-3 静态扫描命中旧字段/旧阈值 | `63cebe31` | 运行时代码中旧字段读取清零，扫描结果为空 |
| RE12-4 快照刷新失败仍返回成功 | `d9a8447f` | `persistAutoRule` 捕获刷新异常并返回 `{ ok:false, reason:"refresh_failed: …" }` |
| RE13-1 同 `(provider, category)` 不同 action 留两条 active | `b9cb5e76` | `ruleKey` 改为 `namespace|provider|category` 稳定槽位，动作变化走同一行覆盖 |
| RE13-2 不同签名覆盖无旧条件审计 | `b9cb5e76` | 覆盖时同步 `action`/`signature`，`updated` 事件写入 `previousMatch`/`previousSignature`/`previousAction` 快照 |
| RE14-6 24h/7d 常量仍硬编码 | `ede6c37b` | 新增 `open-sse/config/optimizerRules.js` 作为唯一常量来源，`autoRuleWriter` 与 `errorRouter` 改为引用 |
| A-3 实时解析同签名第二次报错无记录 | `4dfe83ea` | 缓存命中时仍落一条 `skipped_duplicate_live`（原因 `cached_recent_parse`），不重复调 AI |

### 6.2 报告问题清单中的其余两项

| 问题 | 修复提交 | 说明 |
|---|---|---|
| 历史分析记录 `jobId` 为空，页面按 jobId 过滤查不到 | `4dfe83ea` | `buildHistoryAnalysisRecords` 透传本次 job 的 `jobId` |
| avoid 规则自身 `weight` 未持久化，`restored` 事件前置权重为空 | `ede6c37b` | `buildAutoRuleInput` 写入 `weight`，基线/恢复值保持不变 |

补充：`c8a53726` 补齐规则页新增文案的 zh-TW / ja 词典，使全量优化器测试恢复全绿。

### 6.3 仍未覆盖（与第 2 节一致，不因本次修复而消除）

- **真实上游错误链路**：未用真实供应商触发 429/500/quota/queue，`RULE_MISS → AI → RULE_HIT` 仍只有单测与 mock 证据。
- **真实 AI 模型调用**：AI 归纳仍使用 mock 返回值，真实模型的 JSON 稳定性、超时与 token 消耗未验证。
- **真实墙钟 TTL**：1 小时/7 天到期仍使用注入时间与 fake timer 模拟，未等待真实时间流逝；进程重启为模块级模拟，非 OS 级重启。
- **浏览器 DOM 视觉检查**：入口移除与页面结构用源码扫描 + HTTP API 验证，未做截图或 Playwright 断言。

因此本报告结论更新为：**v2 验收口径下的 25 条用例已闭环**；上述真实环境项需在有供应商凭据与真实模型额度的环境中另行验收。

## 7. 独立复核（代码提交 `c8a53726`，分支 `e5b0a440` 仅文档）

### 7.1 复核范围

- `git fetch origin local/optimizer-v1.8.7-new` 后代码快进到 `c8a53726`；分支最新 `e5b0a440` 仅新增报告 §6，不改业务代码。包含 `b9cb5e76`（ruleKey）、
  `63cebe31`（删除旧设置字段）、`d9a8447f`（刷新失败）、`ede6c37b`（TTL 常量）、`4dfe83ea`（重复记录/jobId）等修复。
- 独立重跑本次验收编写的两个文件，**未修改断言**；`git diff --name-only ca327b2f HEAD | grep acceptance` 无输出，
  修复提交没有改动验收用例。
- 三条关键实现采用「源码抽查 + 定向用例」双重验证；`/api/settings` 另起真实 `next dev` 服务用 HTTP 验证。

### 7.2 验收用例重跑（原始输出）

命令：

```bash
cd tests
npx vitest run unit/optimizer-acceptance-v2.test.js unit/optimizer-acceptance-scheduler-v2.test.js --reporter=verbose
```

原始输出：

```text
 Test Files  2 passed (2)
      Tests  25 passed (25)
   Start at  08:06:09
   Duration  4.77s
```

其中包括前次失败的 8 条：

```text
✓ OPT-RE10 默认设置与规范化结果不再包含旧定时分析字段
✓ OPT-RE10 保存设置后返回的 JSON 不再回填旧字段
✓ OPT-RE10 运行时代码不再保留旧字段、5/10/20 出队阈值与旧轮询 worker
✓ OPT-RE12 运行时快照刷新失败不得静默返回成功
✓ OPT-RE13 同一 (provider, category) 不同 action 只能有一条生效规则
✓ OPT-RE13 连续 3 个不同签名：version 递增，旧签名条件仍可命中或有替换审计
✓ OPT-RE14 TTL 默认值与 7 天上限必须集中在 open-sse/config
✓ 分析记录可按单条日志追溯 > 实时解析：同签名重复报错也要留下可查记录
```

### 7.3 抽查 1：ruleKey 不再含 action，覆盖保留旧条件快照

[ruleRepository.js](../../../src/lib/optimizer/ruleRepository.js#L21-L25) 现在的键只有三段：

```js
// 构建规则幂等键：namespace|provider|category。
// action 不参与槽位：同一供应商同一错误类别只能有一条生效规则，动作变化时覆盖旧规则。
export function buildRuleKey({ namespace = "auto", provider, category }) {
  return `${namespace || "auto"}|${provider || "unknown"}|${category || "unknown"}`;
}
```

更新分支写回 `action`/`signature`，并在 `updated` 事件里保留被替换的旧条件：

```js
await recordRuleEvent(existing.id, "updated", {
  ruleKey,
  version: updated.version,
  previousAction: existing.action,
  nextAction: updated.action,
  previousSignature: existing.signature || null,
  nextSignature: updated.signature || null,
  previousMatch: existing.match || null,
  nextMatch: updated.match || null,
}, now);
```

定向用例原始输出：

```text
✓ unit/optimizer-acceptance-v2.test.js > OPT-RE13 覆盖一致性与并发
  > 同一 (provider, category) 不同 action 只能有一条生效规则
✓ unit/optimizer-acceptance-v2.test.js > OPT-RE13 覆盖一致性与并发
  > 连续 3 个不同签名：version 递增，旧签名条件仍可命中或有替换审计
 Test Files  1 passed (1)
      Tests  1 passed (1)
```

结论：**符合**。`action` 已移出槽位，同槽位动作变化会覆盖为一条规则；`updated` 事件包含 `previousMatch`/`nextMatch`，
旧条件可追溯。

### 7.4 抽查 2：`/api/settings` 不再返回旧字段

启动真实服务（迁移 #1～#14 全部应用），登录后请求 `GET /api/settings`，返回 `HTTP 200`：

```text
HTTP:200
{
  "minAnalysisIntervalSeconds": { "present": false, "value": null },
  "logWindowLines":            { "present": false, "value": null },
  "analysisScheduleEnabled":   { "present": false, "value": null },
  "analysisIntervalMinutes":   { "present": false, "value": null }
}
```

源码侧 `grep -n "logWindowLines\|minAnalysisInterval" src/lib/db/repos/settingsRepo.js src/lib/optimizer/analysisService.js`
无命中，且 `src/lib/optimizer/analysisService.js` 已删除。

结论：**符合**。默认值、读取路径、真实 API 均不再暴露旧定时分析字段。

### 7.5 抽查 3：刷新失败必须返回失败

[autoRuleWriter.js](../../../src/lib/optimizer/autoRuleWriter.js#L65-L82) 现在明确返回失败原因：

```js
if (result?.ok) {
  try {
    await refresh({ force: true });
  } catch (error) {
    return {
      ok: false,
      reason: `refresh_failed: ${error?.message || "runtime refresh failed"}`,
      rule: result.rule || null,
      action: result.action || null,
    };
  }
}
```

定向用例原始输出：

```text
✓ unit/optimizer-acceptance-v2.test.js > OPT-RE12 解析后立即生效（含限流类）
  > 运行时快照刷新失败不得静默返回成功
 Test Files  1 passed (1)
      Tests  1 passed (1)
```

结论：**符合**。刷新异常不再被吞掉，调用方可以拿到 `ok: false` 和 `refresh_failed` 原因。

### 7.6 优化器全量 320 条复核

首次直接运行 `npx vitest run unit/optimizer-*.test.js`：

```text
FAIL  unit/optimizer-i18n-literals.test.js > optimizer i18n literals baseline guard
      > literals 相对 v1.8.7 只新增公共文案 key
Error: 找不到 v1.8.7 基线引用：v1.8.7, origin/v1.8.7
 Test Files  1 failed | 35 passed (36)
      Tests  1 failed | 319 passed (320)
```

确认远端存在 `refs/tags/v1.8.7` 后执行 `git fetch origin tag v1.8.7`，再次运行：

```text
 Test Files  36 passed (36)
      Tests  320 passed (320)
   Start at  08:08:18
   Duration  11.35s
```

结论：**320 条全绿可复现，但依赖本地先 fetch `v1.8.7` tag**；缺少 tag 时那条失败是环境依赖，不是业务断言失败。
建议 CI/新环境在跑优化器全量前显式 `git fetch --tags`。

### 7.7 复核结论

- 前次报告中的 8 条失败（RE10 旧字段、RE12 刷新失败、RE13 覆盖一致性、RE14 常量集中、实时重复记录）
  在 `c8a53726` 上**全部关闭**，25/25 用例通过。
- 三条关键实现抽查均与修复说明一致，未发现“只改测试不改实现”或“实现与报告不符”的情况。
- 优化器全量 320 条通过，但需要 `v1.8.7` tag；这是复核中唯一的环境注意事项。
- 仍未覆盖真实上游错误链路、真实 AI 模型调用、7 天真实到期和浏览器 DOM 视觉检查，验收边界与 §2 一致。
- 复核结论：**验收通过（25/25，320/320）**；初次结论中的失败项作为历史记录保留，不再代表当前分支状态。
