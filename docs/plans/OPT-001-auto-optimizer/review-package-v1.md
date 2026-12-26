# OPT-001 自动规则优化器 · 独立评审包 v1

> 目的：让没有参与开发的评审者只读这一份文件，就能看懂「要解决什么问题、现在怎么实现、代码在哪、验收做到什么程度、还有哪些坑」。
>
> 代码基线：分支 `local/optimizer-v1.8.7-new`，抓取时 HEAD 为 `65aa6483`（`feat: update workspace`）。本文所有结论均来自该提交下的真实文件，行号对应该提交；若后续提交改动了相关文件，行号需重新核对。
>
> 阅读提示：本文区分三类信息——**现行口径**（`requirements-v2.md` 定义）、**代码事实**（直接引用源码）、**未决项**（明确标注 pending，不当作已完成）。凡本文与 `requirements-v2.md` 冲突，以需求文档为准。

---

## 1. 背景与目标

### 1.1 要解决的问题

10Router 是一个本地运行的 AI 路由网关，一次用户请求会在多个上游供应商、多个模型之间做故障降级。上游的错误并不是同一种：

- 短时限流（429 + `Retry-After`）；
- 配额/余额耗尽（需要等到 `reset_at`）；
- 排队限流（409/429 + `queue throttle`）；
- 鉴权失败、传输超时、上游 5xx；
- 上下文超长、内容安全拦截这类**不该降权**的客户端问题。

旧实现的问题不是「没有规则」，而是**规则的产生与生效都滞后于故障**。

### 1.2 旧做法错在哪

| 旧做法 | 问题 |
|---|---|
| 定时日志分析（按分钟/小时扫日志 → 调 AI → 写规则） | 故障发生到规则生效要等一个调度周期；规则永远在追历史 |
| 未知签名 5/10/20 出队阈值 + 定时轮询 | 错误风暴时排队、延迟不可控；阈值本身就是魔法数字 |
| 候选规则人工确认/驳回 | 需要人值守，故障期间没人点按钮就不生效 |
| 限流类「只写内存冷却、不生成规则」 | 进程重启后冷却丢失；且与「所有错误统一动态更新」的口径冲突 |
| `avoid`/降权没有 TTL 上限 | 一次误判可能把供应商永久挂起，需要人工恢复 |
| 槽位键包含 `action` | 同一供应商同一错误类别，动作一变就变成两条 active 规则 |

这些结论对应需求文档的「旧版清零」条目：`docs/plans/OPT-001-auto-optimizer/requirements-v2.md:11-16`（REQ-01～REQ-04 总表）、`requirements-v2.md:122-131`（旧条目处置表）。

### 1.3 现在的目标

一句话：**错误第一次出现时用模板/AI 解析成结构化规则，写入即生效；规则有寿命上限，到期按写入前基线自动恢复。**

四条硬要求（原文见 `requirements-v2.md:11-16`）：

1. **REQ-01 旧版清零**：不保留兼容、不做迁移、不双读双写。
2. **REQ-02 定时日志分析彻底移除**：历史日志只允许用户手动触发一次 job。
3. **REQ-03 规则动态更新并立即生效**：解析成功写入后，下一次同签名请求必须直接命中，不等调度。
4. **REQ-04 `avoid`/降权 TTL 上限与到期恢复**：默认 24h、硬上限 7d，到期按基线恢复。

### 1.4 设计取舍（为什么是现在这套）

- **模板优先、AI 兜底**：常见错误（429/配额/5xx）由人工预置模板直接命中，不花 token；只有模板未命中才调模型。见 `src/lib/optimizer/ruleTemplates.js:5-24`、`src/lib/optimizer/realtimeRuleParser.js:148-176`。
- **只在失败分支介入**：规则引擎挂在组合路由的「某个成员请求失败」分支上，不改变正常请求的成功路径；任何异常 fail-open。见 `open-sse/services/combo.js:669-686`、`open-sse/services/errorRouter.js:169-180`。
- **结构化匹配，禁止裸正则**：规则只允许 `status/bodyContains/bodyNotContains/headerContains` 四类条件，AI 输出还要过校验。见 `open-sse/services/ruleMatcher.js:1-2`、`src/lib/optimizer/ruleInduction.js:15-20`。
- **热路径读内存快照**：请求路径不查库，规则写入后强制刷新内存快照。见 `src/sse/services/optimizerRuntime.js:387-407`。
- **TTL 是绝对时间**：停机不延长寿命，启动时先做过期恢复。见 `src/sse/services/optimizerRuntime.js:54-66`、`src/sse/services/optimizerScheduler.js:50-64`。

---

## 2. 现行需求口径

### 2.1 权威文档

`requirements-v2.md:1-7` 明确：本文是**现行唯一权威**，取代 v1.2、v1.3、v1.4 以及此前两份评审文档的需求判断与验收口径；旧版从未投产，因此不做数据迁移、兼容映射、双读/双写或回退分支。

### 2.2 REQ-01～REQ-04 核心条目

| 编号 | 必须 | 禁止 | 出处 |
|---|---|---|---|
| REQ-01 旧版清零 | 运行时只用 v2 字段/表/语义；旧配置字段（`analysisScheduleEnabled`、`analysisIntervalMinutes`、`minAnalysisIntervalSeconds`、`logWindowLines`）从设置结构/API/UI 移除；旧 5/10/20 阈值、未知签名轮询、候选审核不再是生产路径 | 旧字段 `normalize` 映射、默认值回填、双写、读取兼容；旧数据迁移 | `requirements-v2.md:20-33` |
| REQ-02 定时分析移除 | 历史分析只有 `POST /api/optimizer/rules/jobs` 一个入口；调度器只保留快照刷新、TTL 归档、衰减、到期恢复、命中刷盘 | 调度器读日志/调 AI/建 job；启动或首次 tick 自动分析 | `requirements-v2.md:35-48` |
| REQ-03 立即生效 | 未命中（或规则读取/匹配异常）立即异步交 AI；写入成功时下一次同签名必须命中；限流类同样写规则/冷却并立即进入请求路径；同 `(provider, category)` 覆盖语义唯一；写入/刷新失败必须返回明确原因 | 规则落库但请求仍用旧快照；同槽位两条 active；限流类被排除在动态更新外 | `requirements-v2.md:50-64` |
| REQ-04 TTL 与恢复 | `avoid`/降权必须带 `ttlMs`/`maxTtlMs`，默认 24h、硬上限 7d，常量集中在 `open-sse/config`；创建时保存写入前基线；到期按基线恢复，无前置规则则归档退出；命中可续期但不得突破 `maxTtlMs`；调度周期与进程启动都执行恢复；写 `restored/expired` 事件 | 永久 avoid、TTL=0 永久、只归档不恢复、到期仍被匹配、靠续期无限延长 | `requirements-v2.md:66-81` |

### 2.3 关于 REQ-05（口径已修正：允许组合）

2026-12-18 用户修正口径：AI 分析模型**允许选择组合**。理由是单模型更容易不可达，组合的价值是兜底。设计来源：`docs/plans/OPT-001-auto-optimizer/analysis-model-combo-supported-v1.0.md:1-7`（「需求依据」一行明确「允许选择组合」）。旧的单选化稿已整份作废：`analysis-model-single-select-v1.0.md:3-7`（「已作废（2026-12-18 方向修正）」）。

但有两件事实需要同时说清：

- `requirements-v2.md` 目前仍只定义到 REQ-04（末尾是「明确不在本轮范围」，`requirements-v2.md:140-143`），REQ-05 尚未写入。所以这是**已拍板的设计结论**，还不是已登记的需求编号。
- 组合设计本身标注「状态：设计提案，待实现」（`analysis-model-combo-supported-v1.0.md:3`）；当前代码仍把模型名原样发给本机入口（`src/lib/optimizer/analysisModelClient.js:69-74`），`aiTarget`/`attemptsJson` 尚未进入 schema（`src/lib/db/schema.js:387-420`）。

具体做法与实现状态见 7.1。

### 2.4 哪些旧文档已作废

| 文档 | 处置 | 证据 |
|---|---|---|
| `rule-engine-v1.3.md` | **作废**，仅历史参考；「定时分析/候选审核/限流不生成持久规则/保留兼容迁移」全部失效 | 文件头 `rule-engine-v1.3.md:3-7` |
| `realtime-pipeline-v1.4.md` | **被 v2 取代**，仅保留为 v1.4 实现记录；「不做 AI 协议重写/不改槽位键/保留定时分析/限流只写冷却」作废 | 文件头 `realtime-pipeline-v1.4.md:3-6` |
| `review-v1.4-product.md` | **追溯用**，评审依据是已废弃的 OPT-RE01～RE09 | `review-v1.4-product.md:3-5` |
| `review-v1.4-requirements.md` | **追溯用**，其建议的 OPT-RE10～RE14 编号已被 v2 重新定义 | `review-v1.4-requirements.md:3-5` |
| `docs/验收清单.md` §7（OPT-RE01～RE09） | **全部标为已废弃**，每行状态列写「已废弃（见 §8）」 | `docs/验收清单.md:408-422` |
| `realtime-pipeline-v1.5.md` | **未作废**，它是 v2 的执行计划（只拆阶段，不改需求） | `realtime-pipeline-v1.5.md:3-8` |
| `plan.md` | 保留，头部已改为 v2 口径并指向 v1.5 | `plan.md:5-8` |
| `analysis-model-single-select-v1.0.md` | **作废**（方向修正：允许组合），其中的「禁止组合」约束全部不适用 | 文件头 `analysis-model-single-select-v1.0.md:3-7` |
| `analysis-model-combo-supported-v1.0.md` | **现行设计**（允许组合，待实现），见 7.1 | 文件头 `analysis-model-combo-supported-v1.0.md:1-7` |

---

## 3. 整体链路

### 3.1 实时链路（请求进来 → 规则生效）

```text
客户端 /v1/chat/completions
        │
        ▼
src/sse/handlers/chat.js
  optimizeCandidates(candidates, context)         ← 读内存快照，注入 ruleEngine 运行时
        │  返回 { models, primary, ruleEngine }
        ▼
open-sse/services/combo.js  handleComboChat()
  按顺序尝试候选模型
        │
        ├── 成功 → 正常返回（规则引擎不参与）
        │
        └── 失败（4xx/5xx/网络）
                │
                ▼
        evaluateRoutingError(input, ruleEngine)   ← 引擎层同步、fail-open
                │
                ├── 命中规则（cooldown/avoid/exclude/pause）
                │       → 计算冷却时长 → recordRuleCooldown() 写供应商级冷却
                │       → ruleBlocks=true → 跳过同供应商后续候选
                │       → onResult 回调宿主（异步持久化/日志）
                │
                └── 未命中
                        → onResult({ result: { matched:false } })
                        → 宿主 handleRuleEngineOutcome()
                        → 未知签名入队 + RULE_MISS 日志
                        → 异步 import triggerRealtimeParse()（不 await）
                                │
                                ▼
                        realtimeRuleParser.triggerRealtimeParse()
                          签名归一化 → 结果缓存命中? → 同签名单飞? → 真正解析
                                │
                                ▼
                        runParse()
                          ├── 模板命中 → persistAutoRule()
                          └── 模板未命中 → 配额检查 → callAnalysisModel()
                                            → validateInductionOutput()
                                            → persistAutoRule()
                                │
                                ▼
                        autoRuleWriter.persistAutoRule()
                          upsertRule()（同 ruleKey 覆盖 / version+1）
                          → 写入成功 → refreshOptimizerRuntime({ force:true })
                          → 写入失败/刷新失败 → 返回 ok:false + reason
                                │
                                ▼
                        下一次同签名请求：ruleEngine 运行时已带新规则 → RULE_HIT
```

代码锚点：

- 请求入口注入运行时：`src/sse/handlers/chat.js:166-206`、`src/sse/services/optimizerRuntime.js:419`；
- 失败分支同步评估：`open-sse/services/combo.js:669-686`；
- 未命中异步触发：`src/lib/optimizer/ruleEngine.js:156-183`；
- 解析与写规则：`src/lib/optimizer/realtimeRuleParser.js:239-298`、`src/lib/optimizer/autoRuleWriter.js:66-84`；
- 写入后强制刷新：`src/lib/optimizer/autoRuleWriter.js:73-80`、`src/sse/services/optimizerRuntime.js:69-107`。

### 3.2 手动历史分析四段流水线

入口只有一个：`POST /api/optimizer/rules/jobs`（`src/app/api/optimizer/rules/jobs/route.js:37-79`），后台执行并把 `jobId` 立即返回（202）。

```text
① 筛错    events.filter(isErrorEvent)              status===0 或 >=400
              │
② 聚合去重 aggregateColdStartSignatures()          provider/status/文本文本归一化
              │  产出 normalizedEvents + groups（每组 count/samples/dayCounts）
              │
③ 查规则   listActiveErrorRules() + resolveBestRule()  已命中的签名不再分析
              │  matchedRules: signature → ruleId
              │
④ 模板优先  matchTemplate()
              ├── 命中：写规则（限流类写 cooldown + 慢性校准）
              └── 未命中且 enableAi：induceCandidate() → 配额 → AI → 校验 → 写规则
              │
              ▼
        逐条日志落 optimizerAnalysisRecords（每条都能看到是否分析/结果/原因）
        → 更新 job stats → status=completed
```

代码锚点：`src/lib/optimizer/coldStartJob.js:334-353`（①～③）、`:391-394`（④的待处理组）、`:396-456`（模板分支）、`:457-476`（AI 分支）、`:531-540`（记录与收尾）。

---

## 4. 数据模型

### 4.1 规则主表 `optimizerActions`

规则不是单独一张新表，而是复用 `optimizerActions`，用 `matchType='error_signature'` 区分旧的动作语义（`candidate`）。声明式结构见 `src/lib/db/schema.js:197-278`。关键字段：

| 字段 | 含义 | 代码位置 |
|---|---|---|
| `id` | 规则主键（UUID） | `schema.js:199` |
| `idempotencyKey` | 唯一键，写入时由 `ruleKey#id` 派生 | `schema.js:201`、`ruleRepository.js:179` |
| `matchType` | `'error_signature'` 才是规则引擎语义 | `schema.js:218-219` |
| `ruleKey` | **槽位键**：`namespace|provider|category` | `schema.js:220-221`、`ruleRepository.js:21-26` |
| `provider` / `category` | 规范化供应商 ID / 错误类别 | `schema.js:222-225` |
| `action` | `cooldown/avoid/prefer/exclude/excludeAll/observe/pause` | `schema.js:226-227` |
| `weight` | avoid/prefer 的权重 | `schema.js:228-229` |
| `signature` | 触发该槽位的最新错误签名 | `schema.js:230-231` |
| `matchJson` | 结构化匹配条件 `{status,bodyContains,bodyNotContains,headerContains}` | `schema.js:232-233` |
| `extractJson` | 参数提取配置 `{retryAfterFrom,path,resetAtPath}` | `schema.js:236-237` |
| `decayJson` | 衰减配置 `{intervalMs,factor,maxSteps}` | `schema.js:238-239` |
| `ttlMs` / `maxTtlMs` | 生效窗口 / 命中续期的绝对上限 | `schema.js:242-244` |
| `activatedAt` | 本次激活时间，TTL 从此起算 | `schema.js:245-246` |
| `hitCount` / `lastHitAt` / `falsePositiveCount` | 命中统计（内存累计，批量刷盘） | `schema.js:247-249` |
| `source` / `namespace` / `confidence` | 来源、命名空间隔离（user/auto/migrated）、置信度 | `schema.js:250-253` |
| `archivedAt` / `archiveReason` | 归档时间与原因 | `schema.js:254-255` |
| `baselineWeight` / `baselineStatus` | **写入前基线**，到期按此恢复 | `schema.js:257-259` |
| `restoredAt` / `restoredWeight` | 实际恢复结果（审计） | `schema.js:260-261` |
| `version` / `currentStep` / `lastDecayAt` | 乐观锁版本、衰减步进、上次衰减时间 | `schema.js:263-265` |

### 4.2 其他相关表

| 表 | 用途 | 位置 |
|---|---|---|
| `optimizerRuleEvents` | 规则生命周期审计：`created/updated/restored/archived/decayed/approved` | `schema.js:359-371` |
| `optimizerErrorEvents` | 每次错误事件的 traceId 时间线（命中规则、决策 JSON） | `schema.js:337-358` |
| `optimizerAnalysisRecords` | 逐条日志/签名的分析终态、原因、AI token 用量 | `schema.js:387-420` |
| `optimizerAnalysisJobs` | 手动历史分析任务（params/stats/status） | `schema.js:372-386` |
| `optimizerUnknownSignatures` | 未命中签名队列（统计、样本、`aiAttemptCount`） | 仓储 `src/lib/db/repos/unknownSignaturesRepo.js:33-64` |
| `optimizerCooldownConfig` | `provider + category` 级冷却参数覆盖 | `src/lib/optimizer/cooldownPolicy.js:44-59` |
| `settings`（单行 JSON） | `autoOptimizer.analysisModel`、`fallbackOrder` 等配置 | `schema.js:28-33` |

### 4.3 迁移 012 的作用

`src/lib/db/migrations/012-optimizer-analysis-records.js:1-46`：

- 只做 **additive 建表**：新建 `optimizerAnalysisRecords`，不改任何既有表（`:1-2`、`:9-45`）；
- 目的：把「每一条日志/每一个签名为什么被分析、结果是什么、为什么没分析、用了多少 token」落成可查询记录，而不是只留在日志文本里；
- 建了 5 个索引，对应页面的 5 种查法：
  - `(source, createdAt DESC)` — 按来源看实时/历史（`:36`）；
  - `(signature, createdAt DESC)` — 同一签名的时间线（`:38`）；
  - `(jobId, result)` — job 详情按结果聚合（`:40`）；
  - `(traceId)` — 按请求串联（`:42`）；
  - `(entryFingerprint)` — 定位单条日志（`:44`）。
- 与声明式 schema 重复但幂等（schema 也有同名表和索引：`schema.js:387-420`），新库建表、旧库补表两条路径都能得到一致结构。

周边迁移（说明 012 的位置，不是本文重点）：

- `010-optimizer.js` 建 `optimizerActions/Runs/Assessments`；
- `011-optimizer-rules.js` 给 `optimizerActions` 补规则列并收敛旧状态；
- `012` 建分析记录表；
- `013-optimizer-rule-restore-baseline.js:9-26` 补 `baselineWeight/baselineStatus/restoredAt/restoredWeight` 四列；
- `014-drop-optimizer-rule-candidates.js:9-11` 删除旧候选表（旧版未投产，直接 DROP）。

### 4.4 槽位唯一性怎么保证

四层保证，缺一层都会出现「同槽位两条 active」：

1. **键本身不含 `action`**：`buildRuleKey` 只拼 `namespace|provider|category`，动作变化不会生成新键（`src/lib/optimizer/ruleRepository.js:21-26`）。
2. **数据库部分唯一索引**：`status IN ('active','decaying','pending_review')` 且 `ruleKey IS NOT NULL` 时唯一（`src/lib/db/schema.js:272-273`）。归档行不占键，才能做「归档冷却期」查询。
3. **写入走 upsert 更新分支**：先 `getRuleByKey` 找活跃同键规则，存在则 UPDATE + `version=version+1`（`ruleRepository.js:110-157`）。
4. **同键 7 天归档冷却**：新建前检查近期归档记录，避免同一错误反复重生（`ruleRepository.js:8`、`:74-94`、`:159-162`）。注意该冷却对 TTL 到期归档同样生效，副作用见 7.2 第 2 条。

额外两条保护：自动规则不得覆盖用户规则（`ruleRepository.js:113-114`）；调用方传 `version` 时做乐观锁（`:115-116`）。

---

## 5. 关键代码

以下代码均为原文摘录，未改写。

### 5.1 `buildRuleKey` — 决定「一个槽位」是什么

解决什么：让「同一供应商 + 同一错误类别」永远只有一个槽位，动作升级（observe → cooldown → avoid）只覆盖不新增。

```js
// src/lib/optimizer/ruleRepository.js:21-26
// 构建规则幂等键：namespace|provider|category。
// action 不参与槽位：同一供应商同一错误类别只能有一条生效规则，动作变化时覆盖旧规则。
export function buildRuleKey({ namespace = "auto", provider, category }) {
  // 拼接三段键，空值按 unknown 占位。
  return `${namespace || "auto"}|${provider || "unknown"}|${category || "unknown"}`;
}
```

### 5.2 覆盖写入与 `updated` 事件 — 覆盖必须可追溯

解决什么：新规则覆盖旧规则时，不能静默丢掉旧签名/旧条件，否则「旧签名还能不能命中」无法审计。

```js
// src/lib/optimizer/ruleRepository.js:117-157（节选）
    // 更新字段：空值保持原值，version 自增。
    const next = {
      matchJson: input.matchJson !== undefined ? stringifyJson(input.matchJson) : existing.matchJson,
      extractJson: input.extractJson !== undefined ? stringifyJson(input.extractJson) : existing.extractJson,
      decayJson: input.decayJson !== undefined ? stringifyJson(input.decayJson) : existing.decayJson,
      evidenceJson: input.evidenceJson !== undefined ? stringifyJson(input.evidenceJson) : existing.evidenceJson,
      // 同一槽位动作变化时随之覆盖，避免旧动作继续生效。
      action: input.action || existing.action,
      // 签名跟随最新一次错误，便于追溯当前槽位由哪个签名驱动。
      signature: input.signature !== undefined ? input.signature : existing.signature,
      weight: input.weight !== undefined ? Number(input.weight) : existing.weight,
      ttlMs: input.ttlMs !== undefined ? Number(input.ttlMs) : existing.ttlMs,
      maxTtlMs: input.maxTtlMs !== undefined ? Number(input.maxTtlMs) : existing.maxTtlMs,
      confidence: input.confidence !== undefined ? Number(input.confidence) : existing.confidence,
      status: input.status || existing.status,
      source: input.source || existing.source,
      // 新信号覆盖时重新起算 TTL；未提供时保留原激活时间。
      activatedAt: input.activatedAt || existing.activatedAt || now,
      now,
      id: existing.id,
    };
    // 写回更新。
    db.run(
      `UPDATE optimizerActions SET action = ?, signature = ?, matchJson = ?, extractJson = ?, decayJson = ?, evidenceJson = ?, weight = ?, ttlMs = ?, maxTtlMs = ?, confidence = ?, status = ?, source = ?, activatedAt = ?, version = version + 1, updatedAt = ? WHERE id = ?`,
      [next.action, next.signature, next.matchJson, next.extractJson, next.decayJson, next.evidenceJson, next.weight, next.ttlMs, next.maxTtlMs, next.confidence, next.status, next.source, next.activatedAt, next.now, next.id],
    );
    // 读取更新后的规则。
    const updated = mapRule(db.get(`SELECT * FROM optimizerActions WHERE id = ?`, [existing.id]));
    // 记录更新生命周期事件：保留被替换的旧条件/签名/动作快照，避免静默覆盖。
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

### 5.3 `realtimeRuleParser` — 单飞、缓存、退避、配额

解决什么：错误风暴时，同一签名只允许一次解析；重复错误不重复烧 token；每天有总预算。

先看常量与单飞表（`src/lib/optimizer/realtimeRuleParser.js:13-22`）：

```js
// 成功缓存 5 分钟，失败缓存 10 分钟；同签名重复错误直接复用结果。
const SUCCESS_CACHE_MS = 5 * 60 * 1000;
const FAILURE_CACHE_MS = 10 * 60 * 1000;

// 同签名单飞表：signature → Promise。
const inflight = new Map();
// 结果缓存：signature → { result, expiresAt }。
const cache = new Map();
// 设置短缓存，避免每条错误都读一次数据库。
let settingsCache = { value: null, loadedAt: 0 };
```

主入口（`realtimeRuleParser.js:239-298`）：

```js
// 触发一次实时解析：缓存 → 单飞 → 执行；任何异常都不向调用方抛出。
export async function triggerRealtimeParse(input = {}, deps = {}) {
  // 构造上下文取签名。
  const { normalized } = buildContext(input, Number.isFinite(input.nowMs) ? input.nowMs : Date.now());
  const signature = normalized.signature;
  // 没有签名无法归并，直接返回。
  if (!signature) return { ok: false, skipped: "no_signature", reason: "signature_unavailable" };
  // 缓存命中：仍然为本次日志落一条记录，避免“第二次报错查不到”。
  const cached = cache.get(signature);
  if (cached && cached.expiresAt > Date.now()) {
    const repeat = {
      ...cached.result,
      // 终态标记为重复命中缓存，保留原解析结果供排查。
      result: "skipped_duplicate_live",
      reason: "cached_recent_parse",
      durationMs: 0,
      cachedResult: cached.result?.result || cached.result?.skipped || null,
    };
    // 记录本次重复日志并输出日志。
    await recordOutcome(input, repeat, deps);
    logParseOutcome(repeat);
    return cached.result;
  }
  // 同签名已有解析进行中时复用同一个 Promise，但每个等待者都要留下自己的记录。
  if (inflight.has(signature)) {
    const shared = await inflight.get(signature);
    // 等待者复用首个解析结果，必须标记为重复而不是伪装成自己创建了规则。
    const repeat = {
      ...shared,
      result: "skipped_duplicate_live",
      reason: "inflight_duplicate",
      durationMs: 0,
      cachedResult: shared?.result || shared?.skipped || null,
    };
    // 每条并发日志各落一条记录，满足按单条日志追溯。
    await recordOutcome(input, repeat, deps);
    logParseOutcome(repeat);
    return repeat;
  }
  // 启动解析任务。
  const promise = runParse({ ...input, normalized }, deps)
    .catch((error) => ({ ok: false, skipped: "exception", result: "error", reason: error?.message || "realtime_parse_failed", provider: normalized.providerCanonical, signature, status: normalized.status }))
    .then(async (result) => {
      // 日志输出所有终态。
      logParseOutcome(result);
      // 每条终态落一条分析记录（逐条日志可查）。
      await recordOutcome(input, result, deps);
      // 成功/失败都短期缓存，避免同签名风暴；跳过配额/禁用不缓存，便于配额恢复后重试。
      if (!["quota", "disabled"].includes(result.skipped)) {
        cache.set(signature, { result, expiresAt: Date.now() + (result.ok ? SUCCESS_CACHE_MS : FAILURE_CACHE_MS) });
      }
      return result;
    })
    .finally(() => {
      // 释放单飞锁。
      inflight.delete(signature);
    });
  // 记录进行中的任务。
  inflight.set(signature, promise);
  return promise;
}
```

配额与 AI 调用（`realtimeRuleParser.js:177-205` 节选）：

```js
  // 解析分析模型配置。
  const config = resolveAnalysisModelConfig(settings);
  // 未配置模型时不调 AI，明确记录原因。
  if (!config.model) return { ok: false, skipped: "no_model", result: "skipped_no_model", reason: "analysis_model_not_configured", ...base };
  // 每日配额：超限只记录，不调用 AI。
  const quotaLimit = Number.isFinite(Number(settings.aiDailyLimit)) ? Number(settings.aiDailyLimit) : DEFAULT_AI_DAILY_LIMIT;
  const quota = (deps.consumeQuota || consumeAiDailyQuota)({
    nowMs,
    limit: quotaLimit,
    ...(deps.quotaStore ? { store: deps.quotaStore } : {}),
  });
  if (!quota.allowed) return { ok: false, skipped: "quota", result: "skipped_quota", reason: "daily_ai_quota_exhausted", ...base };
  // 构造提示词（只带签名与样本）。
  const messages = buildInductionPrompt({ signature: normalized.signature, samples });
  // 调用分析模型。
  const startedAt = Date.now();
  let modelResult;
  try {
    modelResult = await (deps.callModel || callAnalysisModel)({ config, messages });
  } catch (error) {
    return { ok: false, skipped: "model_error", result: "ai_failed", reason: error?.message || "model_error", ...base };
  }
  // 模型失败。
  if (!modelResult?.ok) return { ok: false, skipped: "model_error", result: "ai_failed", reason: modelResult?.error || "model_error", aiModel: modelResult?.model || null, durationMs: Date.now() - startedAt, ...base };
```

**关于「退避」的准确说法**：实时链路里没有指数退避或重试队列。实际起退避作用的是**结果缓存**（成功 5 分钟、失败 10 分钟，配额/禁用不缓存，见 `:286-288`）。仓库里确实有一个带 1 小时重试间隔和 3 次上限的防抖函数 `canAttemptAiInduction`（`src/lib/optimizer/aiInductionQuota.js:6-35`），但**实时解析器和冷启动 job 都没有调用它**——全仓只有测试引用（`tests/unit/optimizer-rule-induction.test.js:92-100`）。这一点在第 7 节列为未决项。

### 5.4 `ruleEngine` 未命中触发 — 不阻塞请求

解决什么：请求失败后不能同步等 AI；未命中时只做「入队 + 日志 + 异步触发」，任何异常都不影响主流程。

```js
// src/lib/optimizer/ruleEngine.js:155-184
    // 未命中：写入未知签名队列并采样记录日志。
    if (!result.matched || !result.rule) {
      // 未知签名入队失败不影响主流程。
      await upsertUnknownSignature({
        signature: normalized.signature,
        provider: normalized.providerCanonical,
        statusCode: normalized.status,
        rawLine: input.rawText || input.rawLine,
        now: nowIso,
      }).catch(() => null);
      // 采样输出 RULE_MISS 日志。
      if (shouldSampleRuleMiss(normalized.signature, nowMs)) console.log(formatRuleEngineLine("RULE_MISS", { ...baseLog, category: "unknown" }));
      // 采样输出 ERROR_EVENT 日志。
      if (shouldSampleErrorEvent(normalized.signature, nowMs)) console.log(formatRuleEngineLine("ERROR_EVENT", baseLog));
      // 未命中立即异步触发实时解析：不 await，不阻塞当前请求；同签名单飞由解析器负责。
      import("./realtimeRuleParser.js")
        .then((mod) => mod.triggerRealtimeParse({
          normalized,
          signature: normalized.signature,
          provider: normalized.providerCanonical,
          status: normalized.status,
          rawText: input.rawText || input.rawLine || "",
          samples: [input.rawText || input.rawLine].filter(Boolean),
          traceId: input.traceId,
          requestId: input.requestId,
          model: input.model,
          nowMs,
        }))
        .catch(() => null);
    } else {
```

触发源来自引擎层回调：`src/sse/services/optimizerRuntime.js:400-405` 把 `onResult` 动态导入到 `handleRuleEngineOutcome`，因此 `open-sse/` 不反向依赖 `src/`。

### 5.5 `errorRouter` — 失败兜底与阻断决策

解决什么：引擎层评估错误、算冷却、写供应商冷却；**任何异常都必须 fail-open**，并且异常也要通知宿主去尝试解析（否则「规则读取异常」会变成永远不学习）。

正常路径（`open-sse/services/errorRouter.js:108-168` 节选）：

```js
// 请求路径同步评估一次上游错误：返回匹配结果与冷却决策，并写入供应商级冷却；任何异常 fail-open。
export function evaluateRoutingError(input = {}, runtime = null) {
  try {
    // 未启用规则运行时直接透传。
    if (!runtime || runtime.enabled === false) return null;
    // 当前时间毫秒。
    const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    // 归一化错误签名与关键参数。
    const normalized = normalizeErrorSignature({ ...input, nowMs });
    // 读取规则快照。
    const rules = Array.isArray(runtime.rules) ? runtime.rules : [];
    // 匹配并按冲突优先级取最强规则。
    const { rule, conflicts } = resolveBestRule(rules, { ...normalized, headers: input.headers });
    // 初始化决策与冷却记录。
    let decision = null;
    let cooldown = null;
    // 命中规则时计算动作决策。
    if (rule) {
      // 动作与类别。
      const action = rule.action || rule.type || "observe";
      const category = rule.category || "unknown";
      // 基础决策结构。
      decision = { action, category, ruleId: rule.ruleId ?? rule.id ?? null, reason: "rule_matched", confidence: Number(rule.confidence) || 0 };
      // cooldown 动作按类别封顶与上游信号计算时长。
      if (action === "cooldown") {
        // 读取覆盖或默认冷却配置。
        const config = resolveCooldownConfig(runtime, rule, normalized, category);
        // 计算冷却时长。
        const computed = computeCooldownMs({ category, extracted: normalized.extracted, config, attempt: Number(input.attempt) || 0, nowMs });
        // 写入决策。
        decision.cooldownMs = computed.cooldownMs;
        decision.reason = computed.reason;
      } else if (BLOCKING_ACTIONS.has(action)) {
        // 避让/排除/暂停类：按规则剩余 TTL 驱动供应商级冷却。
        decision.cooldownMs = computeRuleBlockMs(rule, nowMs);
        decision.reason = `${action}_rule`;
      }
      // 有冷却时长且能识别模型时写入供应商级冷却，供后续候选跳过。
      if (decision.cooldownMs > 0 && input.model) {
        cooldown = recordRuleCooldown(input.model, {
          cooldownMs: decision.cooldownMs,
          category,
          status: normalized.status,
          now: nowMs,
          source: "rule_engine",
          ruleId: decision.ruleId,
        });
      }
    }
```

兜底路径（`errorRouter.js:169-180`）：

```js
  } catch (error) {
    // 读取/匹配异常也通知宿主一次未命中，让宿主可以立即异步解析；回调异常同样忽略。
    try {
      if (typeof runtime?.onResult === "function") {
        runtime.onResult({ input, result: { matched: false, rule: null, decision: null, failedOpen: true, error: error?.message || String(error) } });
      }
    } catch {
      // 宿主回调失败不影响 fail-open。
    }
    // fail-open：规则引擎任何异常都不阻塞主路由。
    return null;
  }
```

阻断动作的剩余时长计算（`errorRouter.js:91-106`）——这里同时体现 `maxTtlMs` 是绝对上限：

```js
// 计算 avoid/exclude/pause 类规则的剩余冷却时长：按规则 TTL 计算，缺省 24h，封顶 maxTtl 与 24h。
function computeRuleBlockMs(rule, nowMs) {
  // 规则激活时间。
  const activatedMs = Date.parse(rule?.activatedAt || rule?.createdAt || "");
  // 规则创建时间，用于 maxTtl 绝对上限。
  const createdMs = Date.parse(rule?.createdAt || "");
  // TTL 缺省 24 小时。
  const ttlMs = Number(rule?.ttlMs) > 0 ? Number(rule.ttlMs) : AVOID_DEFAULT_TTL_MS;
  // 有激活时间时按剩余 TTL 计算。
  const remaining = Number.isFinite(activatedMs) ? activatedMs + ttlMs - nowMs : ttlMs;
  // maxTtl 是绝对上限：命中续期不能突破它。
  const maxTtlMs = Number(rule?.maxTtlMs) > 0 ? Number(rule.maxTtlMs) : ttlMs;
  const remainingByMax = Number.isFinite(createdMs) ? createdMs + maxTtlMs - nowMs : remaining;
  // 至少 1 秒，最多 24 小时。
  return Math.min(AVOID_DEFAULT_TTL_MS, Math.max(1000, Math.round(Math.min(remaining, remainingByMax))));
}
```

### 5.6 冷启动四段流水线 — 手动历史分析

解决什么：用户手动触发的一次性历史分析，必须「先筛错、再去重、已命中的不再分析、模板优先、最后才 AI」，并且每条日志都能解释。

四段入口（`src/lib/optimizer/coldStartJob.js:343-353`）：

```js
  try {
    // 获取事件：显式 events 优先（测试/调用方已有数据），否则读日志文件。
    const events = Array.isArray(options.events)
      ? options.events
      : await collectColdStartEvents({ logDir: options.logDir, hours: params.hours, days: params.days, liveLines: options.liveLines, nowIso, maxBytesPerFile: options.maxBytesPerFile });
    // 第一步：只保留错误数据。
    const errorEvents = events.filter(isErrorEvent);
    // 第二步：按签名聚合去重（同时应用供应商/模型范围过滤）。
    const { normalizedEvents, groups } = aggregateColdStartSignatures(errorEvents, { providers: params.providers, models: params.models });
    // 第三步：读取当前活跃规则快照。
    const activeRules = await Promise.resolve((deps.listActiveRules || listActiveErrorRules)()).catch(() => []);
```

第四段循环（`coldStartJob.js:391-400`）：

```js
    // 第四步：只处理没命中已有规则的签名组。
    const pendingGroups = groups.filter((group) => !matchedRules.has(group.signature));
    // 逐个签名组处理。
    for (const group of pendingGroups) {
      // 模板优先匹配。
      const template = matchTemplate({ providerCanonical: group.provider, status: group.status, rawText: group.samples.join("\n"), signature: group.signature });
```

模板未命中后才考虑 AI，且必须显式开关（`coldStartJob.js:457-460`）：

```js
      // 模板未命中：只有显式开启 AI 且还有配额时才分析剩余签名。
      const ai = params.enableAi
        ? await induceCandidate({ group, options: { ...options, analysisModelConfig, dailyAiLimit }, deps, nowMs })
        : { ok: false, reason: "ai_disabled" };
```

收尾：逐条日志落分析记录 + 更新 job（`coldStartJob.js:531-540`）：

```js
    // 逐条日志落分析记录：非错误、超出范围、命中已有规则、重复、代表事件结果都保留。
    const records = buildHistoryAnalysisRecords({ jobId, events, matchedRules, outcomeBySignature, nowIso });
    stats.records = records.length;
    // 记录写入失败不影响 job 完成状态。
    await Promise.resolve((deps.recordAnalysis || insertAnalysisRecords)(records)).catch(() => null);
    // 更新 job 为完成。
    const finishedAt = new Date().toISOString();
    await deps.updateAnalysisJob(jobId, { status: "completed", stats, finishedAt });
```

### 5.7 分析记录写入与查询接口

解决什么：页面要能回答「这条日志为什么没被分析」「这次 job 里哪条签名失败了」「AI 花了多少 token」。

写入（`src/lib/optimizer/analysisRecordRepository.js:54-78`）：

```js
// 批量写入分析记录（单事务，历史任务一次落多条）。
export async function insertAnalysisRecords(records = []) {
  // 空数组直接返回。
  if (!Array.isArray(records) || records.length === 0) return 0;
  // 获取数据库适配器。
  const db = await getAdapter();
  // 预生成 id，保证参数与列一一对应。
  const rows = records.map((record) => toParams(record, randomUUID()));
  // 单事务写入，避免逐条提交放大 SQLite 锁。
  db.transaction(() => {
    for (const params of rows) db.run(INSERT_SQL, params);
  });
  // 返回写入条数。
  return rows.length;
}

// 写入单条分析记录。
export async function insertAnalysisRecord(record = {}) {
  // 先补齐 id，保证调用方能拿到主键。
  const withId = { ...record, id: record.id || randomUUID() };
  // 复用批量写入。
  await insertAnalysisRecords([withId]);
  // 返回补齐 id 后的记录。
  return withId;
}
```

查询（`analysisRecordRepository.js:96-118` 节选）：

```js
// 查询分析记录列表。
export async function listAnalysisRecords(filters = {}) {
  // 获取数据库适配器。
  const db = await getAdapter();
  // 读取分页参数并夹取范围。
  const limit = Math.min(Math.max(Number(filters.limit) || 200, 1), 1000);
  const offset = Math.max(Number(filters.offset) || 0, 0);
  // 构造条件。
  const { clause, params } = buildWhere(filters);
  // 按时间倒序查询。
  const rows = db.all(
    `SELECT * FROM optimizerAnalysisRecords ${clause} ORDER BY createdAt DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
```

HTTP 接口（`src/app/api/optimizer/analysis-records/route.js:9-31`）：

```js
export async function GET(request) {
  try {
    // 解析查询参数。
    const { searchParams } = new URL(request.url);
    // 支持的过滤条件。
    const filters = {
      source: searchParams.get("source") || undefined,
      jobId: searchParams.get("jobId") || undefined,
      traceId: searchParams.get("traceId") || undefined,
      signature: searchParams.get("signature") || undefined,
      result: searchParams.get("result") || undefined,
      entryFingerprint: searchParams.get("entryFingerprint") || undefined,
      limit: searchParams.get("limit") || undefined,
      offset: searchParams.get("offset") || undefined,
    };
    // 并行查询列表、总数与结果聚合。
    const [records, total, summary] = await Promise.all([
      listAnalysisRecords(filters),
      countAnalysisRecords(filters),
      summarizeAnalysisRecords(filters),
    ]);
    // 返回固定结构，空结果也是数组。
    return NextResponse.json({ records, total, summary, filters });
```

实时记录（`source='realtime'`）由 `recordOutcome` 组装，`stage` 按结果推断（`realtimeRuleParser.js:37-84`）；历史记录（`source='history'`）由 `buildHistoryAnalysisRecords` 组装，并透传本次 `jobId`（`coldStartJob.js:276-297`，`:279` 明确注释「任务 id 必须落库」）。

### 5.8 TTL 与启动时过期恢复

解决什么：TTL 必须按绝对时间判断（停机不延长）；进程重启后、首个请求之前，就要把停机期间到期的降权规则归档并按基线恢复。

请求侧过滤（`src/sse/services/optimizerRuntime.js:54-66`、`:86-89`）：

```js
// 判断规则是否已到期：请求侧快照必须排除过期规则，避免重启后到期降权继续生效。
function isExpiredRule(rule, nowMs) {
  // 激活时间与创建时间（绝对时间，停机不会延长 TTL）。
  const activatedMs = Date.parse(rule?.activatedAt || rule?.createdAt || "");
  const createdMs = Date.parse(rule?.createdAt || "");
  // TTL 与 maxTtl（毫秒）。
  const ttlMs = Number(rule?.ttlMs) || 0;
  const maxTtlMs = Number(rule?.maxTtlMs) || 0;
  // 任一绝对窗口到期即视为过期。
  if (ttlMs > 0 && Number.isFinite(activatedMs) && nowMs >= activatedMs + ttlMs) return true;
  if (maxTtlMs > 0 && Number.isFinite(createdMs) && nowMs >= createdMs + maxTtlMs) return true;
  return false;
}
```

```js
    // 读取活跃错误规则与冷却参数覆盖（失败时回退空集合，不阻塞运行时刷新）。
    // 过期规则即使尚未被调度归档，也不得进入请求路径。
    const nowMs = Date.now();
    const errorRules = (await ruleRepo.listActiveErrorRules().catch(() => [])).filter((rule) => !isExpiredRule(rule, nowMs));
```

归档即按基线恢复（`src/lib/optimizer/ruleRepository.js:224-243`）：

```js
  // 恢复目标：优先写入前基线，其次规则自身权重，最后回退 100。
  const restoredWeight = existing.baselineWeight != null
    ? Number(existing.baselineWeight)
    : (existing.weight != null ? Number(existing.weight) : 100);
  // 更新为归档状态并记录恢复结果。
  db.run(
    `UPDATE optimizerActions SET status = 'archived', archiveReason = ?, archivedAt = ?, updatedAt = ?, restoredAt = ?, restoredWeight = ?, version = version + 1 WHERE id = ?`,
    [reason, now, now, now, restoredWeight, ruleId],
  );
  // 读取更新后的规则。
  const updated = mapRule(db.get(`SELECT * FROM optimizerActions WHERE id = ?`, [ruleId]));
  // 记录恢复事件：恢复前后的权重/状态必须可追溯。
  await recordRuleEvent(ruleId, "restored", {
    reason,
    previousWeight: existing.weight != null ? Number(existing.weight) : null,
    restoredWeight,
    previousStatus: existing.status,
    baselineWeight: existing.baselineWeight != null ? Number(existing.baselineWeight) : null,
    baselineStatus: existing.baselineStatus || null,
  }, now);
```

到期扫描同时看两个窗口（`ruleRepository.js:281-296` 节选）：

```js
    // TTL 到期判断。
    const ttlExpired = Number(rule.ttlMs) > 0 && activatedMs > 0 && nowMs >= activatedMs + Number(rule.ttlMs);
    // 最大 TTL 到期判断。
    const maxExpired = Number(rule.maxTtlMs) > 0 && createdMs > 0 && nowMs >= createdMs + Number(rule.maxTtlMs);
    // 未到期跳过。
    if (!ttlExpired && !maxExpired) continue;
    // 归档并记录原因。
    await archiveRule(rule.id, maxExpired ? "max_ttl" : "ttl", now);
```

启动窗口先恢复（`src/sse/services/optimizerScheduler.js:50-64`）：

```js
export function startOptimizerScheduler() {
  // 启动时立即恢复活动动作到内存，不等待第一次调度。
  // 必须在“环境变量关闭定时器”的早退之前执行：否则重启后已有 active 动作
  // 不参与请求前排序，直到有人打开面板或手动跑一次分析。
  refreshOptimizerRuntime({ force: true }).catch(() => {});
  // 启动窗口也要做一次过期处理：停机期间到期的 avoid 必须在首请求前归档并恢复基线，
  // 不能等 15 秒后的首次 tick；完成后再刷新一次快照，确保内存与数据库一致。
  // 重复调用 start 时只跑一次，避免测试/热重载重复写生命周期事件。
  if (!state.startupExpiryDone) {
    state.startupExpiryDone = true;
    processExpiredOptimizerActions()
      .catch(() => {})
      .then(() => refreshOptimizerRuntime({ force: true }))
      .catch(() => {});
  }
```

注意执行顺序：过期恢复在「`AUTO_OPTIMIZER_DISABLE_SCHEDULER` 早退」之前（`:66`），所以即使关闭定时器，启动恢复仍然执行。生命周期变更后也会立即刷新运行时（`src/lib/optimizer/lifecycleScheduler.js:5-32`），保证到期瞬间退出匹配。

---

## 6. 验收

### 6.1 结论

`docs/plans/OPT-001-auto-optimizer/acceptance-report-v2.md:596-603`（§9.5）：

- 两条缺口（并发等待者无记录、重启启动窗口未按基线恢复）已在 `c5cb5153`、`d7db1c82` 关闭；
- 三套验收 **33/33**、优化器全量 **328/328** 独立复现通过；
- 三套验收文件未被修复提交改动；
- 结论：**两条缺口已关闭，验收通过**。

历史结论保留在同一报告的 §1、§6、§7、§8 中，用于追溯「初次验收 17/25 → 复测 25/25 → 边角 6/8 → 修复后 33/33」的过程。

### 6.2 三套用例覆盖点

| 文件 | 行数 | 覆盖 |
|---|---|---|
| `tests/unit/optimizer-acceptance-v2.test.js` | 613 | RE10 旧字段清零（4 条）、RE12 立即生效与刷新失败（5 条）、RE13 覆盖一致性与并发（3 条）、RE14 基线/TTL/重启（6 条）、分析记录可追溯（4 条） |
| `tests/unit/optimizer-acceptance-scheduler-v2.test.js` | 123 | RE11：24 小时 tick 零 AI/零日志/零 job；启动与首次 tick 不分析；调度器不引用分析模块 |
| `tests/unit/optimizer-acceptance-v2-edge.test.js` | 442 | 边角：同槽位 3 签名 version 精确递增、10 并发 1+9 分布、24h 整点边界、30 天夹取到精确 7 天、配额耗尽、三类记录精确断言、重启基线恢复、手工回写旧设置 |

用例分组可见：`optimizer-acceptance-v2.test.js:61/108/254/333/483`、`optimizer-acceptance-scheduler-v2.test.js:42`、`optimizer-acceptance-v2-edge.test.js:60/111/152/230/285/340/411`。

### 6.3 实测数字（来自报告原文）

| 指标 | 数值 | 出处 |
|---|---|---|
| 三套验收 | 33 passed / 33 | `acceptance-report-v2.md:550-553` |
| 优化器全量 | 328 passed / 328（37 文件） | `acceptance-report-v2.md:589-594` |
| 10 并发实时解析 | AI 1 次、写规则 1 次、结果 `rule_created`×1 + `skipped_duplicate_live`×9、记录 10 条 | `acceptance-report-v2.md:568-580` |
| 24h 边界 | 23h59m 仍 active 可命中；24h 整点归档且 `restoredWeight=55`；24h01m 保持归档不重复恢复 | `acceptance-report-v2.md:445` |
| 30 天 TTL | `ttlMs` 与 `maxTtlMs` 都精确夹到 604800000ms | `acceptance-report-v2.md:446` |
| 24 小时 tick | 生命周期调用 >1440 次，分析入口 0 次 | `acceptance-report-v2.md:82` |
| 真实服务 | 迁移 #1～#14 全部执行成功，`GET /api/settings` 不再返回 4 个旧字段 | `acceptance-report-v2.md:39`、`:315-330` |

### 6.4 还没覆盖的部分（报告自述，未消除）

`acceptance-report-v2.md:222-229`：

1. **真实上游错误链路**：没有可用供应商凭据，未真实触发 429/500/quota/queue，`RULE_MISS → AI → RULE_HIT` 只有单测与 mock 证据；
2. **真实 AI 模型调用**：归纳用 mock 返回值，真实模型的 JSON 稳定性、超时、token 消耗未验证；
3. **真实墙钟 TTL**：1 小时/7 天用注入时间与 fake timer 模拟；进程重启是模块级模拟，非 OS 级重启；
4. **浏览器 DOM 视觉检查**：入口与页面结构用源码扫描 + HTTP API 验证，未做截图或 Playwright 断言。

另外注意一处文档不一致：`docs/验收清单.md:436-441` 的 §8 表格「状态」列仍写 `待实现`，与验收报告的「已通过」结论不同步；`:442` 还写「五项全部通过后才可宣称闭环」。评审时应以报告 + 可复现命令为准，但这条不一致本身值得修。

---

## 7. 已知风险与未决项

### 7.1 现行结论：AI 分析模型**允许选择组合**

**结论（2026-12-18 口径修正）**：允许用户选组合。组合只作为配置入口，**不把组合名交给 `/v1/chat/completions`**；保存时把组合展开成一条「具体模型候选链」，运行时逐个具体模型调用。来源：`analysis-model-combo-supported-v1.0.md:11-24`（结论摘要）、`:117-131`（选定方案）。

**做法（设计口径）**：

1. **保存时展开**：按组合成员顺序展开；只保留文本/通用组合；排除当前不可路由、手动禁用、媒体类成员；嵌套组合递归展开、检测循环、最多 2 层；去重后最多 5 个（`analysis-model-combo-supported-v1.0.md:119-124`）。
2. **存储**：`analysisModel.model` = 候选链第 1 个具体模型；`fallbackOrder[]` = 第 2～5 个；`analysisModel.source = { type:"combo", comboName, comboUpdatedAt }`（选单个模型时 `{ type:"model" }`）（`:125-129`）。组合保存时做成员快照，组合后续变更/删除只提示同步，不自动跟随（`:133-142`）。
3. **运行时不发组合名**：永远只把具体模型 ID 发给 `/api/v1/chat/completions`（`:130`）。
4. **预算**：单次 20s、总预算 45s、最多 3 次尝试、每次输出上限 1200 tokens，候选链上限 5（`:214-222`）；有效单次超时 = `min(timeoutMs, totalTimeoutMs - 已用时间)`（`:226`），达到次数/预算/候选耗尽即停（`:227-230`）。
5. **全不可达**：跳过本轮分析，返回 `all_candidates_unreachable` 或 `budget_exhausted`，不调用候选链之外的模型，不写规则（`:245-255`）。
6. **记录**：`aiModel` 记实际成功的具体模型；新增 `aiTarget`（组合名或主模型 ID）与 `attemptsJson`（每次尝试的模型、耗时、用量、错误），需迁移 015（`:261-305`）。页面据此显示「组合：xxx」与逐次尝试明细（`:307-317`）。

**实现状态（必须与结论分开看）**：

- 上述仍是「设计提案，待实现」：`analysis-model-combo-supported-v1.0.md:3`。
- 当前代码只按 `analysisModel.model` + `fallbackOrder` 逐个调用，并把模型名原样发出（`src/lib/optimizer/analysisModelClient.js:46-110`、`:112-126`）；没有组合展开、没有总预算/最多 3 次、没有 `aiTarget`/`attemptsJson`（schema 中也没有这两列：`src/lib/db/schema.js:387-420`）。
- 因此评审口径是：**需求已定（允许组合），实现未落**。现有「填组合名会被组合路由执行」不是该方案，而是要被替换掉的旧路径。
- 旧稿对「组合慢、token 不可预估」的分析仍可作为代价参考，但其「禁止组合」的结论已作废（`analysis-model-single-select-v1.0.md:3-7`）。

### 7.2 其他风险（按影响排序）

1. **同槽位不同签名的并发写入会撞唯一索引。**
   - 槽位键不含 `signature`，不同签名但同 `(provider, category)` 会落到同一个 `ruleKey`；单飞只按 `signature` 去重，挡不住两个不同签名同时 upsert。
   - 唯一索引 `schema.js:273` 会让后写入的 INSERT 抛异常，而 `upsertRule` 的新建分支没有 try/catch（`ruleRepository.js:159-205`）。
   - 现有并发用例是「同 ruleKey 10 并发」，并且用 `.catch()` 吸收异常、只断言「有 ok 或有 reason」（`tests/unit/optimizer-acceptance-v2.test.js:309-330`），因此这条路径从未被断言成「优雅降级」。
   - 影响：极端并发下会得到 `ok:false` 的失败结果，而不是合并写入；未影响「active 只有 1 条」，但会消耗一次解析并进入失败缓存。

2. **归档后的 7 天冷却会阻止同槽位重新学习（有测试锁定，属设计取舍）。**
   - `upsertRule` 新建前会检查同 `ruleKey` 是否在 7 天归档冷却期内，命中直接返回 `ok:false, reason:"archive_cooldown"`（`ruleRepository.js:8`、`:74-94`、`:159-162`）。
   - 冷却判断只看「有没有归档行」，**不区分归档原因**；而 TTL / `max_ttl` 到期归档走的正是同一条 `archiveRule`（`ruleRepository.js:293`）。
   - 已有测试明确断言「`reason:"ttl"` 归档后 3 天禁止重建、8 天后才允许」（`tests/unit/optimizer-rule-repository.test.js:158-177`），说明这是有意行为，不是遗漏。
   - 影响：`short_rate_limit` 规则 TTL 只有 15 分钟（`open-sse/config/optimizerRules.js` 的 `lifetime.short_rate_limit`），到期归档后，同一个 `(provider, short_rate_limit)` 在 7 天内无法再写入规则；`avoid` 24 小时到期后同理。期间限流仍由内存冷却兜底（`recordModelRateLimit`），但「规则」这一层的持续学习实际被冻结，与 REQ-03 的「持续动态更新」存在张力。评审时建议确认这个 7 天是否应该对 `ttl`/`max_ttl` 归档豁免。

3. **「退避」有实现但没接线。**
   - `canAttemptAiInduction`（1 小时最小重试间隔、单签名最多 3 次）只在单测里被调用（`src/lib/optimizer/aiInductionQuota.js:6-35`；引用仅见 `tests/unit/optimizer-rule-induction.test.js:92-100`）。
   - 实时链路实际靠 5/10 分钟结果缓存 + 每日配额；`optimizerUnknownSignatures.aiAttemptCount` 字段被写入但没被读取用于限流。
   - 影响：跨进程重启后缓存清空，同一签名可以立刻再次触发 AI（只受每日配额约束）。

4. **规则快照只参与「失败分支」，不参与前置过滤。**
   - `errorRules` 只在 `buildRuleEngineRuntime` 注入（`src/sse/services/optimizerRuntime.js:396-406`），由 `combo.js` 在成员失败时消费（`open-sse/services/combo.js:669-686`）；
   - 前置候选裁剪用的是内存冷却记录（`inspectModelRateLimits`，`optimizerRuntime.js:286-306`），而冷却是进程内 `Map`（`open-sse/services/modelRateLimitCooldown.js:29`）。
   - 影响：进程重启后，`cooldown` 类规则不会在首个请求前就跳过后选；要等某个请求再次失败命中规则，才会重建供应商冷却。`avoid/exclude` 同理。这与需求里「到期恢复可路由性」的方向相反——**恢复**是即时的，但**新建的阻断**依赖下一次失败。

5. **`pending_review` 规则不进入请求路径。**
   - `listActiveErrorRules` 只取 `active/decaying`（`src/lib/optimizer/ruleRepository.js:449-457`）；
   - `autoRuleWriter` 对 `exclude/excludeAll` 写 `pending_review`（`src/lib/optimizer/autoRuleWriter.js:55`）。
   - 但 AI 归纳只允许 `cooldown/avoid/observe`（`src/lib/optimizer/ruleInduction.js:15-20`），所以自动链路不会产生待审规则；这条只影响手工创建的 exclude 规则——它们是「设计上需要人工审核」，与 REQ-03 的「立即生效」存在语义张力，需要在文档里说清楚适用范围。

6. **进程内状态不跨实例。**
   - 每日 AI 配额（`aiInductionQuota.js:12-13`）、解析缓存/单飞（`realtimeRuleParser.js:18-20`）、命中计数（`ruleRepository.js:459-460`）、供应商冷却（`modelRateLimitCooldown.js:29`）都是进程内存。
   - 多实例部署时配额会被放大、冷却不共享；当前定位是本地单进程网关，可接受，但评审需知情。

7. **注释与实现漂移。**
   - `src/lib/db/schema.js:220` 仍写「新规则使用 `namespace|provider|category|action`」，而 `buildRuleKey` 早已去掉 `action`（`ruleRepository.js:21-26`）。
   - 这类注释会误导后续维护者按「带 action 的键」理解唯一性，建议修复。

8. **验收清单状态未同步。** 见 6.4 末尾：`docs/验收清单.md:436-441` 仍为「待实现」。

---

## 8. 附：文件索引

### 8.1 需求 / 验收 / 设计文档

| 路径 | 角色 |
|---|---|
| `docs/plans/OPT-001-auto-optimizer/requirements-v2.md` | 现行唯一权威需求（REQ-01～REQ-04） |
| `docs/plans/OPT-001-auto-optimizer/acceptance-report-v2.md` | v2 验收报告（含历史与复核 §1～§9） |
| `docs/验收清单.md` | 验收清单；§7 已废弃，§8 为现行 OPT-RE10～RE14 |
| `docs/plans/OPT-001-auto-optimizer/plan.md` | 总开发计划（头部已切 v2） |
| `docs/plans/OPT-001-auto-optimizer/realtime-pipeline-v1.5.md` | v2 执行计划（阶段拆分） |
| `docs/plans/OPT-001-auto-optimizer/realtime-pipeline-v1.4.md` | 已作废，v1.4 实现记录 |
| `docs/plans/OPT-001-auto-optimizer/rule-engine-v1.3.md` | 已作废，历史方案 |
| `docs/plans/OPT-001-auto-optimizer/review-v1.4-product.md` | 已作废口径下的产品评审记录 |
| `docs/plans/OPT-001-auto-optimizer/review-v1.4-requirements.md` | 已作废口径下的需求评审记录 |
| `docs/plans/OPT-001-auto-optimizer/analysis-model-combo-supported-v1.0.md` | **现行设计（待实现）**：AI 分析模型允许组合，展开为候选链执行 |
| `docs/plans/OPT-001-auto-optimizer/analysis-model-single-select-v1.0.md` | **已作废**：单选化/禁止组合旧稿 |

### 8.2 宿主层源码（`src/`）

| 路径 | 作用 |
|---|---|
| `src/lib/optimizer/ruleRepository.js` | 规则 upsert / 归档 / 基线恢复 / 到期扫描 / 衰减 / 命中刷盘 |
| `src/lib/optimizer/autoRuleWriter.js` | 规则入参构造、TTL 夹取、写入后强制刷新 |
| `src/lib/optimizer/realtimeRuleParser.js` | 实时解析：模板优先、单飞、缓存、配额、AI 调用、记录落库 |
| `src/lib/optimizer/ruleEngine.js` | 宿主规则评估、未命中触发、事件持久化 |
| `src/lib/optimizer/ruleTemplates.js` | 9 条预置错误模板（status + 关键词） |
| `src/lib/optimizer/ruleInduction.js` | AI 提示词、JSON 解析、输出校验（禁正则、禁 exclude） |
| `src/lib/optimizer/analysisModelClient.js` | 分析模型调用与 `fallbackOrder` 降级 |
| `src/lib/optimizer/aiInductionQuota.js` | 每日配额、按签名退避/次数（未被实时链路调用） |
| `src/lib/optimizer/coldStartJob.js` | 手动历史分析四段流水线 |
| `src/lib/optimizer/analysisJobRepository.js` | job 防重入、状态与统计 |
| `src/lib/optimizer/analysisRecordRepository.js` | 分析记录写入/查询/聚合 |
| `src/lib/optimizer/lifecycleScheduler.js` | 到期归档、衰减、命中刷盘与刷新 |
| `src/lib/optimizer/expiryService.js` | `processExpiredOptimizerActions` 兼容转发 |
| `src/lib/optimizer/cooldownPolicy.js` | 冷却参数覆盖表读写 + 引擎纯函数 re-export |
| `src/lib/optimizer/ruleCategories.js` | 限流类判定 |
| `src/lib/optimizer/ruleEngineLog.js` | 结构化日志前缀与采样 |
| `src/sse/services/optimizerRuntime.js` | 请求侧内存快照、过期过滤、运行时注入、冷却叠加 |
| `src/sse/services/optimizerScheduler.js` | 60s tick、首次 15s、启动时过期恢复 |
| `src/sse/handlers/chat.js` | 请求入口，注入 `ruleEngine` |
| `src/lib/db/schema.js` | 声明式表结构与索引（含槽位唯一索引） |
| `src/lib/db/repos/settingsRepo.js` | `DEFAULT_AUTO_OPTIMIZER` / `normalizeAutoOptimizer` |
| `src/lib/db/repos/unknownSignaturesRepo.js` | 未知签名队列 upsert |
| `src/lib/db/migrations/010-optimizer.js` | 建 `optimizerActions` 等基础表 |
| `src/lib/db/migrations/011-optimizer-rules.js` | 补规则列、收敛旧状态 |
| `src/lib/db/migrations/012-optimizer-analysis-records.js` | **建分析记录表与 5 个索引** |
| `src/lib/db/migrations/013-optimizer-rule-restore-baseline.js` | 补基线/恢复审计四列 |
| `src/lib/db/migrations/014-drop-optimizer-rule-candidates.js` | 删除旧候选表 |
| `src/app/api/optimizer/rules/jobs/route.js` | 手动历史分析唯一入口（POST/GET） |
| `src/app/api/optimizer/analysis-records/route.js` | 分析记录查询 API |
| `src/app/(dashboard)/dashboard/optimizer/rules/RuleEngineClient.js` | 规则页：job 轮询、记录过滤（含 `jobId`） |

### 8.3 引擎层源码（`open-sse/`，白名单内）

| 路径 | 作用 |
|---|---|
| `open-sse/services/errorSignature.js` | 错误签名归一化与参数提取 |
| `open-sse/services/ruleMatcher.js` | 结构化匹配与冲突优先级 |
| `open-sse/services/errorRouter.js` | 请求路径错误路由、冷却计算、fail-open |
| `open-sse/services/modelRateLimitCooldown.js` | 供应商级冷却记录（进程内存） |
| `open-sse/services/combo.js` | 组合失败分支调用 `evaluateRoutingError` |
| `open-sse/config/optimizerRules.js` | TTL/衰减常量唯一来源（REQ-04 要求） |

### 8.4 测试

| 路径 | 覆盖 |
|---|---|
| `tests/unit/optimizer-acceptance-v2.test.js` | RE10/RE12/RE13/RE14 + 分析记录 |
| `tests/unit/optimizer-acceptance-scheduler-v2.test.js` | RE11 调度器零分析 |
| `tests/unit/optimizer-acceptance-v2-edge.test.js` | 8 条边角（并发、边界、重启、手工旧设置） |
| `tests/unit/optimizer-rule-engine.test.js` | 规则引擎匹配/决策 |
| `tests/unit/optimizer-realtime-parser.test.js` | 实时解析单飞/缓存/配额 |
| `tests/unit/optimizer-rule-repository.test.js` | upsert/归档/事件 |
| `tests/unit/optimizer-error-router.test.js` | 引擎错误路由 |
| `tests/unit/optimizer-rule-induction.test.js` | AI 输出校验、配额/退避纯函数 |

---

### 复现命令

```bash
# 三套验收
cd tests
npx vitest run \
  unit/optimizer-acceptance-v2.test.js \
  unit/optimizer-acceptance-scheduler-v2.test.js \
  unit/optimizer-acceptance-v2-edge.test.js \
  --reporter=verbose

# 优化器全量（需先取 tag，否则 i18n 基线用例会因缺少本地 tag 报环境错误）
git fetch origin tag v1.8.7
npx vitest run unit/optimizer-*.test.js --reporter=dot
```
