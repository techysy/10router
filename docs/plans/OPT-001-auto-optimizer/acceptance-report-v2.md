# OPT-001 智能路由 v2 验收测试报告

- 分支：`local/optimizer-v1.8.7-new`
- 初次验收提交：`6ae1cc5f`（含 `7ae78766` 限流即时生效、`8dd32030` TTL 基线恢复、`1460e6a7` 删除未知签名/候选链路）
- 复核提交：`c8a53726`（含 `b9cb5e76`/`63cebe31`/`d9a8447f`/`ede6c37b`/`4dfe83ea` 修复）
- 两条缺口修复复核：`d7db1c82`（含 `c5cb5153`/`d7db1c82`）
- 验收依据：[requirements-v2.md](./requirements-v2.md)、[docs/验收清单.md](../../验收清单.md) §8（OPT-RE10～RE14）
- 执行日期：2026-12-18
- 执行方式：vitest 验收用例 + 真实 `next dev` 服务 HTTP 验证
- 业务代码改动：无（仅新增验收测试与本报告）

> **复核更新（2026-12-18，代码提交 `c8a53726`，分支 `e5b0a440` 仅文档）**：前次验收的 8 条失败已全部关闭。独立重跑 2 个用例文件 **25/25 通过**；抽查 ruleKey、`/api/settings`、刷新失败三处实现均符合要求；优化器全量 **320/320 通过**（需先 `git fetch origin tag v1.8.7`，否则 i18n 基线用例会因缺少本地 tag 报环境错误）。§1～§5 保留 `6ae1cc5f` 的初次验收记录作为对照，最新复核结论见 **§7**。
>
> **第二批边角复核（2026-12-18）**：另写 8 条独立边角用例，**6 通过 / 2 失败**；失败集中在并发重复记录与重启后基线恢复，见 **§8**。因此当前不能宣称 RE12/RE14 已全部闭环。**该结论已于 `d7db1c82` 复核关闭，见 §9。**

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
- 复核结论：**基础验收通过（25/25，320/320）**；但 §8 第二批边角用例发现 2 个新缺口，整体验收暂不闭环；这两个缺口已在 `d7db1c82` 关闭，见 §9。初次结论中的失败项作为历史记录保留，不再代表当前分支状态。


## 8. 第二批独立边角用例（2026-12-18）

> 2026-12-18 复核更新：F1/F2 已在 `d7db1c82` 修复并独立复跑通过，见 **§9**。本节保留修复前记录。

### 8.1 设计方法与边界

- 只依据 [requirements-v2.md](./requirements-v2.md) 与 [docs/验收清单.md](../../验收清单.md) §8 的条文设计断言，未按实现细节调整预期。
- 新建独立文件 [optimizer-acceptance-v2-edge.test.js](../../../tests/unit/optimizer-acceptance-v2-edge.test.js)，**未修改**前两批用例。
- 重点覆盖上一批 25 条没有覆盖或只做了弱断言的边角：默认 24h 整点、10 并发实时解析的记录、配额耗尽后的确定性规则、手工回写旧设置、重启后基线恢复。
- 业务代码未改动。

### 8.2 执行结果（原始输出）

命令：

```bash
cd tests
npx vitest run unit/optimizer-acceptance-v2-edge.test.js --reporter=verbose
```

原始输出（节选）：

```text
✓ OPT-RE13 边角：同槽位 3 个不同签名 > active 始终 1 条，version 递增；旧条件仍命中或每条覆盖都有旧条件审计
× OPT-RE12/RE13 边角：同签名 10 并发 > 只调 1 次 AI，其余 9 次都落 skipped_duplicate_live 记录
✓ OPT-RE14 边角：默认 24h 与 7 天夹取 > 23h59m 仍生效；24h 整点到期并按基线恢复；24h01m 保持归档
✓ OPT-RE14 边角：默认 24h 与 7 天夹取 > 30 天 TTL 与 maxTtlMs 都被夹到 7 天
✓ OPT-RE12 边角：配额耗尽 > 当天配额用尽后不再调 AI，但 429 确定性规则仍立即生效
✓ 分析记录边角：非错误/重复/已命中规则 > 三类日志都有正确的 result、reason 与 jobId，重复和已命中不调 AI
× OPT-RE14 边角：进程重启后按基线恢复 > 停机期间过期的 avoid 在首请求前归档并恢复写入前权重与状态
✓ OPT-RE10 边角：旧设置手工回写数据库 > 读取路径会丢弃手工写入的旧定时分析字段，但保留合法 v2 字段

 Test Files  1 failed (1)
      Tests  2 failed | 6 passed (8)
```

加入优化器全量后：

```text
 Test Files  1 failed | 36 passed (37)
      Tests  2 failed | 326 passed (328)
```

### 8.3 逐条结果

| # | 边角场景 | 结果 | 关键证据 |
|---|---|---|---|
| 1 | 同 `(provider, category)` 连续 3 个不同签名 | 通过 | active 始终 1 条；version=1/2/3；旧条件未命中时，`updated` 事件能查到每条旧条件摘要 |
| 2 | 同签名 10 次并发实时报错 | **失败** | AI 只调 1 次、规则只写 1 条，但 10 个结果全部是 `rule_created`，分析记录只有 1 条，`skipped_duplicate_live` 为 0 |
| 3 | 默认 24h 的 23h59m / 24h / 24h01m | 通过 | 23h59m 仍 active 且可命中；24h 整点 archived、`restoredWeight=55`；24h01m 保持 archived 且不重复恢复 |
| 4 | 30 天 TTL 与 maxTtlMs | 通过 | 两者都被夹到精确 7 天（604800000ms） |
| 5 | 配额耗尽当天 + 确定性 429 规则 | 通过 | 首次 AI 后配额用尽，第二个未知签名不调 AI；429 模板仍写规则并立即命中 |
| 6 | 非错误/重复/已命中规则的分析记录 | 通过 | 三者 result 分别为 `skipped_not_error`/`skipped_duplicate`/`skipped_existing_rule`，reason 非空，jobId 与本次 job 一致；重复和命中不调 AI |
| 7 | 进程重启后已过期 avoid 的基线恢复 | **失败** | 重启后的启动刷新只在请求路径排除过期规则，数据库仍是 `status=active, restoredWeight=null`；首次 tick 后才归档并恢复 55 |
| 8 | 手工把旧设置写回数据库 | 通过 | 原始行确认写入 600/5000 等旧值；`getSettings()` 返回对象不含四个旧字段，合法 `enabled=true` 保留 |

### 8.4 两个失败项的细节

#### F1（RE12/RE13）同签名并发只返回“成功”，没有 9 条重复记录

实际观察：

```text
callModel 调用次数：1
persistRule 调用次数：1
results：10 × { result: "rule_created", ... }
analysis records：1 × { result: "rule_created", ... }
skipped_duplicate_live：0
```

10 个并发调用被单飞锁合并，等待者直接复用了首个解析的结果，因此既没有 `skipped_duplicate_live` 结果，也没有对应分析记录。
这不影响“只调一次 AI”，但无法按单条并发日志追溯其余 9 次报错，和本批验收要求的“其余落 skipped_duplicate_live 且都有记录”不一致。

#### F2（RE14）重启后首请求前没有按基线恢复

实际观察：

```text
重启后启动刷新：status=active, restoredWeight=null
首请求是否命中：false（运行时按时间排除了过期规则）
首次生命周期 tick 后：status=archived, restoredWeight=55, baselineStatus=active, restored 事件存在
```

即“可路由性”在首请求前已恢复，但数据库里的规则权重/状态和 `restored` 审计要等首次 tick 才恢复。
`startOptimizerScheduler()` 启动时只调用 `refreshOptimizerRuntime`，没有执行 `processExpiredOptimizerActions()`；
首次 tick 延迟 15 秒，因此存在“重启后首请求前未按基线恢复”的窗口，不满足 REQ-04/RE14 的“进程启动时执行、首请求前恢复”。

### 8.5 这批比上一批多覆盖了什么

| 上一批 25 条的覆盖 | 第二批新增覆盖 |
|---|---|
| 3 个不同签名只验证“旧签名命中或有替换审计” | 额外锁定 active=1、version 精确 1/2/3，并要求每条旧 token 都能在事件里追溯 |
| 只测 10 个并发 `upsertRule` 不产生两条 active | 改为 10 个并发实时解析：AI 调用数、规则写入数、每个等待者的结果、9 条 `skipped_duplicate_live` 记录 |
| 用 1 小时 TTL 验证 59/61 分钟 | 用默认 24 小时验证 23h59m、24h 整点、24h01m，覆盖默认值与整点边界 |
| 30 天 TTL 只断言 `<= 7 天` | 断言 `ttlMs` 与 `maxTtlMs` 都精确等于 7 天 |
| 历史 job 配额为 0 时跳过 AI | 先真实消耗当天配额，再验证第二个未知签名跳过；同时验证 429 确定性规则不受配额影响并能命中 |
| 只断言三类记录“存在” | 按 entryFingerprint 精确断言 result/reason/jobId，并验证重复、已命中签名不进入 AI prompt |
| 重启只验证“过期规则不再命中” | 进一步验证 `restoredWeight=55`、`baselineStatus=active`、`restored` 事件，并区分启动刷新与首次 tick |
| 默认值与 API 层验证旧字段不存在 | 直接把旧字段手工写进 SQLite，再验证读取路径会清洗，证明不是“默认值恰好没有” |

### 8.6 结论

- 第二批 8 条边角用例 **6 通过、2 失败**，新增套件当前为红色。
- 两个失败均为可观察行为缺口，不是用例环境问题：
  1. 并发等待者没有 `skipped_duplicate_live` 记录；
  2. 重启启动窗口内没有按基线恢复 TTL 规则。
- 其余 6 条边角通过，说明默认 24h 边界、7 天夹取、配额与确定性规则、历史记录、手工旧设置清洗均符合 v2 口径。
- 在 F1/F2 修复前，OPT-001 v2 整体不能宣称全部闭环；基础 25 条与 320 条回归仍保持通过。


## 9. 两条缺口修复复核（`d7db1c82`）

### 9.1 复核对象与用例文件完整性

- 最新提交：`d7db1c82 fix(optimizer): 启动窗口先恢复过期规则基线`
- 修复提交：`c5cb5153`（并发等待者记录重复解析）、`d7db1c82`（启动时先恢复过期规则基线）
- 校验用例是否被修复提交改动：

```bash
git diff --name-only 840f8c96 HEAD -- tests
```

原始输出：

```text
tests/unit/optimizer-scheduler-timer.test.js
```

`d7db1c82` 确实改了一个既有测试文件，但**不是本次验收的三套文件**。单独限定三套文件的输出为空：

```bash
git diff --name-only 840f8c96 HEAD -- \
  tests/unit/optimizer-acceptance-v2.test.js \
  tests/unit/optimizer-acceptance-scheduler-v2.test.js \
  tests/unit/optimizer-acceptance-v2-edge.test.js
```

```text
(empty)
```

结论：**三套验收用例文件未被修复提交改动**；额外变动的 `optimizer-scheduler-timer.test.js` 属于调度器启动行为的配套测试，不影响本次断言。

### 9.2 三套验收复跑（原始输出）

```bash
cd tests
npx vitest run \
  unit/optimizer-acceptance-v2.test.js \
  unit/optimizer-acceptance-scheduler-v2.test.js \
  unit/optimizer-acceptance-v2-edge.test.js \
  --reporter=verbose
```

```text
 Test Files  3 passed (3)
      Tests  33 passed (33)
```

10 并发与重启两条边角用例均通过：

```text
✓ OPT-RE12/RE13 边角：同签名 10 并发 > 只调 1 次 AI，其余 9 次都落 skipped_duplicate_live 记录
✓ OPT-RE14 边角：进程重启后按基线恢复 > 停机期间过期的 avoid 在首请求前归档并恢复写入前权重与状态
```

### 9.3 10 并发实际记录分布（原始输出）

为避免改动已提交的验收文件，使用一次性检查用例复现同一并发场景，抓取记录后删除，未提交。

原始输出：

```text
EDGE_CONCURRENCY={"callModel":1,"persistRule":1,"resultDistribution":{"rule_created":1,"skipped_duplicate_live":9},"recordCount":10,"recordDistribution":{"rule_created":1,"skipped_duplicate_live":9},"recordReasons":["并发复核","inflight_duplicate","inflight_duplicate","inflight_duplicate","inflight_duplicate","inflight_duplicate","inflight_duplicate","inflight_duplicate","inflight_duplicate","inflight_duplicate"]}
```

核对结果：

- AI 调用：**1 次**
- 规则写入：**1 次**
- 返回结果：`rule_created` × 1，`skipped_duplicate_live` × 9
- 分析记录：**10 条**（`rule_created` × 1，`skipped_duplicate_live` × 9）
- 9 条重复记录的原因均为 `inflight_duplicate`

与验收要求“1 条 `rule_created` + 9 条 `skipped_duplicate_live`”**完全一致**。

### 9.4 优化器全量回归

```bash
cd tests
npx vitest run unit/optimizer-*.test.js --reporter=dot
```

原始输出：

```text
 Test Files  37 passed (37)
      Tests  328 passed (328)
```

### 9.5 复核结论

- `c5cb5153` 已让 10 个并发等待者各自落 `skipped_duplicate_live` 记录，实际分布为 1 + 9，AI 仍只调用 1 次。
- `d7db1c82` 已让重启启动阶段先完成过期规则归档与基线恢复，边角用例通过；首请求前可见 `restoredWeight=55`，不再等首次 tick。
- 三套验收 **33/33**、优化器全量 **328/328** 均独立复现通过。
- 三套验收文件未被修复提交改动；`d7db1c82` 额外改动了 `optimizer-scheduler-timer.test.js`，已在 §9.1 明确记录。
- 复核结论：**两条缺口已关闭，验收通过**。真实上游错误链路、真实 AI 模型、真实 7 天墙钟与浏览器 DOM 视觉检查仍未覆盖，边界与 §2 一致。
