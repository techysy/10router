# 前置过滤池化与轮换调度方案（OPT-003）

> 状态：方案定稿，分阶段落地。第 1 步（trace 扩展）已实施并验证通过；第 2 步画像数据源已拍板（最小解析器已随第 3 步落地）；第 3 步速率余量窗口已实施并验证通过；第 4 步冷却半开探测已实施并验证通过；第 5–6 步待排期。
>
> 本文件取代此前 AI 建议的原始草案（不再维护旧稿，旧稿中的 `src/router/*` 并行模块方案已废弃）。

## 0. 结论摘要

| 项目 | 结论 |
|---|---|
| 池子定位 | **只读视图**，不新建池子存储。限流池 / 无额度池 / 健康度低（暂缓）均从现有冷却、`quotaSignals`、规则动作投影 |
| 资格判定 | **不新增 `getEligibility`**，在 `optimizeCandidates` 现有过滤分支上补 trace 原因，单一判定来源 |
| 限流冷却 | 沿用 `modelRateLimitCooldown.js` 现有供应商级 + 模型级账本，不建第二套剩余时间 |
| 轮换 | 复用 `combo.js` 的 `session-round-robin` / 空闲窗口粘性；新会话轮换、同会话粘性保 prompt cache；**不做每请求强制轮换** |
| 额度分摊 | 权重取 `min(额度剩余比例, 速率余量比例) × 安全系数`，平滑加权只在**同一能力档位内**生效 |
| 画像数据源 | 不维护按供应商的内置数值表；仅用名称关键词（如 `free`）作免费提示，具体限制只在页面手动标记并存宿主设置；默认不设速率上限 |
| 引擎边界 | 不改 `open-sse/` 白名单外文件；必要改动仅限白名单内且最小化 |
| 落地顺序 | ① trace 扩展（已完成）→ ② 限制画像数据源（已拍板，最小解析器已落地）→ ③ 速率余量窗口（已完成）→ ④ 半开探测（已完成）→ ⑤ SWRR 权重 → ⑥ 轮换策略配置开关 |

## 1. 需求背景与目标

目标：在请求发出前排除限流中 / 无额度 / 健康度低 / 速率余量不足的候选；可用候选之间均匀分摊，降低单点 429 概率；额度多的供应商能多承接但不打爆低速率端点；轮换不显著增加 token。

现状问题：
1. 以错误发生后的被动冷却为主，缺少请求前主动排除与分摊。
2. 固定优先级导致头部供应商被打到限流才切换，尾部闲置。
3. 免费供应商没有周期额度、只有频率/并发限制，容易被“额度”语义误判。
4. 冷却到期瞬间可能形成 thundering herd。
5. 路由决策缺少逐候选结构化可解释记录。

## 2. 现有能力对照（池子 = 逻辑视图）

| 池子 / 能力 | 现有实现 | 状态 |
|---|---|---|
| 限流池 | `open-sse/services/modelRateLimitCooldown.js` 供应商级 `expiresAt` + 模型级 `modelUntil`；`optimizerPolicy` 的 `rateLimit` 规则 | 已有，优先级链完善 |
| 无额度池 | `src/sse/services/optimizerRuntime.js` L0 的 `quotaSignals.quotaExhausted` 过滤 + `quotaFallback` 兜底 | 已有雏形；信号无 `resetAt` 字段 |
| 健康度低 / 暂缓 | `applyOptimizerPolicy` 的 `pause_model` / `reorder_model` / `exclude`，结果经 `result.excluded` 传到 `trace.deferred` | 已有，原因未结构化 |
| 候选排序 | `applyOptimizerPolicy`（纯函数）+ `l2Ranking.js`（能力档位优先、含 `quotaRemaining` 加权） | 已有 |
| 轮换 | `combo.js` `getRotatedModels` + `sessionAffinity.js` `session-round-robin` | 已有，按组合策略可选 |
| 决策模型降级 | `src/sse/handlers/comboRouter.js` `cached_decision`（默认）/ `sync_gated` / `health_rank` / `off` | 已有 |
| 可观测 | `open-sse/services/prefilterTrace.js` + `optimizerRuntime` 中 `tracePatch` | 已有基础；存在字段被白名单丢弃的 bug（第 1 步修） |

`quotaSignals` 实际结构：按 provider 为键的 Map，字段为 `quotaExhausted / quotaRemaining / expiryUrgency / quotaCheckedAt / hasCompleteFields`，**没有 `resetAt`**。

## 3. 评审定稿的六条修正原则

1. **不新增 `getEligibility`**：现有 L0 过滤与 `quotaFallback` 兜底已覆盖资格判定，新增并行判定会造成来源漂移；淘汰原因直接写 trace。
2. **半开探测不改读取路径**：`inspectModelRateLimits` 是纯查询，被决策闸门、缓存校验、列表页多处调用；状态迁移必须走显式 `acquireProbe`，只在真正发请求时占用，按 provider 维度、在途即占用。
3. **速率窗口桶粒度由画像层级决定**：RPM/并发通常为供应商/账号级；`provider` 级画像共享供应商桶，不得按 `provider:model` 拆分计数（会让 cap 放大 N 倍），仅 `provider/model` 级覆盖才用模型独立桶；占用原子化，失败回滚；释放点挂在 `combo.js` 成员调用结束的 `finally`。
4. **SWRR 不塞 `applyOptimizerPolicy`**：该函数是纯函数、入参为字符串候选；SWRR 状态放 `comboRotationState` 或宿主运行时模块级，按 `providerId` 键控；且只在同一能力档位内分配，避免越过 L2 档位优先、额度被算两遍。
5. **限制画像数据源必须先定**：`open-sse/providers/registry/*.js` 非白名单、`registry/index.js` 是生成文件；画像只能放宿主设置/DB；`classifyBurst` 需要画像时通过 `ruleEngine` 运行时注入，引擎不读宿主 DB。
6. **默认轮换放最后且走配置层**：不改 `combo.js` 引擎默认值；在组合配置层给新组合提供默认值或 UI 开关，老组合保持原策略；`session-round-robin` 是会话粘性 + 新会话轮换，不是每请求轮换。

## 4. 分阶段落地计划

### 第 1 步（已实施并验证）：trace 扩展，零路由行为变更

范围：修 `prefilterTrace` 白名单静默丢字段 bug；给现有 `skippedForTrace` 补结构化 `reasonCode`；修原因判定优先级；可选 `deferredDetail`。

验证结果：`optimizer-prefilter-trace.test.js` 18 passed；相关联动 4 个测试文件 27 passed；`npm run check:open-sse` PASS；改动文件 `npx eslint` 通过。

- `open-sse/services/prefilterTrace.js`
  - `tracePatch` 中已有的 `quotaExhausted`（数组）、`quotaFallback`（布尔）、`l2`（对象）、`prediction`（对象）目前被 `SCALAR_FIELDS` 白名单静默丢弃，需要落盘；数组做浅拷贝，对象做 `undefined` 判断，`finishTrace` 不加分支（当前收不到 `l2`/`prediction`）。
  - `skipped` 数组浅拷贝已保留每项附加字段，`reasonCode` 无需改数组语义。
  - 支持可选 `deferredDetail` 数组字段（浅拷贝对象项），保持 `deferred` 为字符串数组以兼容 `formatCandidateList`。
- `src/sse/services/optimizerRuntime.js` `applyCooldown`
  - `skippedForTrace` 每项新增 `reasonCode`：先判实际冷却剔除（`prunedProviders.has(provider) || modelCoolingModels.has(model)` → `rate_limited`），再判 `quotaExhaustedProviders.has(provider) && !quotaFallback`（→ `quota_exhausted`），兜底 `unknown`。
  - 变量名必须是局部 `quotaFallback`，不是 `inspection.fallbackAllowed`（后者是全冷却 fail-open 标志）。
  - 中文 `reason` 文案保持不变，保证摘要与既有测试断言不破。
  - 可选：`result.excluded` 原因保留到 `deferredDetail`，`deferred` 原数组不变。
- 测试：`tests/unit/optimizer-prefilter-trace.test.js` 补字段落盘、`reasonCode` 分布、“冷却 + quotaExhausted + quotaFallback”场景优先级断言。

### 第 2 步：限制画像数据源 + 免费/受限标记

已拍板：**不维护按供应商/模型的内置数值表**（免费模型变化快，静态表必然过时）。

- **关键词提示（只读推导，不持久化）**：provider id / model id 命中 `free` 词边界（如 `free`、`:free`、`-free`）→ 运行时标记 `billingMode: "free"`、`source: "keyword"`、`limits: []`。仅用于展示、错误分类倾向与半开探测保守策略（如有），**不自动限速**，避免误判把正常付费模型限流。
- **具体限制只由页面手动标记**：用户在页面配置 `rpm / tpm / concurrency / daily_requests` 等，存宿主设置 `autoOptimizer.limitProfiles`（`state.settings.limitProfiles`），支持 `provider` 级与 `provider/model` 级覆盖，`source: "user"`；未配置 = 不设速率上限。
- 合并优先级：`provider/model` 用户标记 > `provider` 用户标记 > 关键词提示 > 无限制默认。
- schema 方向：`billingMode`（仅展示与默认值）+ `limits[]`，每条为 `{ type: "rate"|"quota", metric: "rpm"|"tpm"|"concurrency"|"daily_requests", value, windowMs? }`；判定只遍历 `limits`，不写 `if (isFree)` 分支。原先把指标字段叫 `scope` 会和冷却里的 provider/model 作用域混淆，统一改叫 `metric`。
- 计数桶粒度由画像所在层级决定：`provider` 级画像的用量按供应商共享（同供应商多模型共用一个桶）；`provider/model` 级覆盖按模型独立。
- 纯频率限制的免费供应商只有 `rate` 没有 `quota`，永远不会进入无额度池；带日额度的免费层由用户手动配置 `quota`，`resetAt` 语义需另行扩 `providerQuotaSignals` 后再启用。
- 错误分类细分（`transient_burst` vs `quota_exhausted`）需要画像时，通过现有 `ruleEngine` 运行时注入，引擎不读宿主 DB。
- 页面标记需要宿主 API 读写 `limitProfiles`；UI 可作为第 2 步的独立小步，不阻塞第 3 步速率窗口（未配置时窗口不生效）。

### 第 3 步（已实施并验证）：速率余量窗口（宿主层新文件）

新增 `src/sse/services/rateHeadroom.js`（宿主层，不触碰引擎），只管理短窗口计数，不写冷却、不写 DB、不持久化。

实施落点：
- `src/sse/services/rateHeadroom.js`：`configure / peek / tryAcquire / release / snapshot / reset`；
- `src/lib/optimizer/limitProfileStore.js`：`limitProfiles` 规范化、模型级 > 供应商级优先级、`free` 关键词提示（不自动限速）、`tpm` 忽略；
- `optimizerRuntime.js`：设置刷新时同步画像解析器；`applyCooldown` 在额度过滤后做 `peek` 排除、全排除时 `rateLimitPolicy.rateHeadroomFallback = true` 并写 `headroomFallback` trace；`skipped[].reasonCode = "rate_headroom_low"`；
- `combo.js`：成员尝试前 `tryAcquire`，失败本地跳过（`recordPrefilter(traceId, { skip: ... })`，不写冷却、不计 attempt），`finally` 里 `release`；全部本地跳过返回 `buildRateHeadroomResponse`（与冷却 429 同结构）；`rateLimitPolicy.rateHeadroomFallback === true` 时跳过准入拦截；
- `modelRateLimitCooldown.js`：新增 `buildRateHeadroomResponse`（429 + Retry-After + `error.code = local_rate_headroom`）；
- `chat.js`：所有 chat 组合/适配器调用传入 `rateHeadroom`，solo 直连路径 `tryAcquire` + `finally release`，不足返回同一格式 429；
- `prefilterTrace.js`：`headroomFallback` 加入落盘白名单并初始化 `false`。

验证结果：新增 `tests/unit/rate-headroom.test.js` 13 passed；`optimizer-prefilter-trace.test.js` 18 passed；联动 `optimizer-runtime-ratelimit-gate` / `combo-first-try-log` / `inline-business-error` / `optimizer-rule-lifecycle` 共 27 passed；`npm run check:open-sse` PASS；改动文件 `npx eslint` 通过。

#### 3.1 接入的前置接口

模块导出（单一进程内单例 + 测试重置）：

```js
// 配置限制来源；resolveLimits(model) 由宿主 limitProfileStore 提供（第 2 步）
configure({ resolveLimits })

// 只读检查：不消耗任何名额。用于 optimizeCandidates 前置排除与 trace 提示
peek(model, nowMs?) -> {
  ok: boolean,
  metric: "rpm"|"concurrency"|null,  // 命中的瓶颈维度
  used: number,
  cap: number,
  retryAfterMs: number|null,         // 计算公式：used>0 时 = 最早时间戳 + windowMs - nowMs；used=0 或无限制返回 null
  bucket: string|null
}

// 原子占用：先检查该模型命中的全部限制，全部通过才一次性提交计数；任一失败不产生副作用
tryAcquire(model, nowMs?) -> {
  ok: boolean,
  token: { id, model, buckets, concurrencyKeys, now } | null,  // 无限制时返回 { ok: true, token: null }
  reason: "rate_headroom_low" | null,
  metric, used, cap, retryAfterMs
}

// 释放：只递减并发计数；rpm 窗口计数不释放（它记录真实发出过的请求）；对同一 token 幂等；release(null) 必须为 no-op
release(token)

// 权重阶段（第 5 步）使用的只读快照；第 3 步先返回基础计数
// headroomRatio：cap 无效（<=0）或该模型无 rpm 限制时返回 null，不得返回 0 或 1，避免第 5 步 min() 误用
snapshot(model, nowMs?) -> { rpm: { used, cap }, concurrency: { used, cap }, headroomRatio: number|null }

// 测试/配置重置
reset()
```

#### 3.2 计数规则与边界

- `rpm`：滑动窗口记录**真实发出的上游尝试**（在 acquisition 成功时写入时间戳）；`release` 不改它。被 prefilter 或本地跳过、未发上游的请求不计数。
- `concurrency`：`tryAcquire` 时 +1，`release` 时 -1；同一 token 重复 `release` 幂等。
- `tpm`：第 3 步不实现，遇到未知 `metric` 直接跳过该条 limit（不阻塞）；即使用户配置了 `tpm` 也不生效，页面标记 UI 要么不开放该项，要么标注“暂不支持”，避免误解。
- 计数桶键：`provider` 级画像 → 规范化供应商 ID（统一走 `normalizeRateLimitProvider`，与 registry provider id 对齐）；`provider/model` 级覆盖 → `provider/model`（模型段规范化）；同一供应商多模型共享 provider 级桶，避免 cap 被放大 N 倍。`openai/gpt-4o` 与 `openai/gpt-4o-mini` 必须落到同一个 provider 桶。
- 原子性：先 `peek` 全部命中限制，全部通过再写 rpm 时间戳与并发计数，避免"rpm 扣了、并发失败"的泄漏。
- 窗口清理：读写时顺带裁剪过期时间戳；桶数量按最近访问淘汰，不无限增长。
- 默认不设上限：`resolveLimits` 返回空数组时 `tryAcquire` 直接 `{ ok: true, token: null }`，`peek` 返回 `{ ok: true }`。

#### 3.3 恰好接在哪里（宿主层两个入口 + combo.js 两处最小挂点 acquire / release）

1. `optimizerRuntime.applyCooldown`：在额度耗尽过滤之后，用 `rateHeadroom.peek(model, nowMs)` 做**只读资格排除**（`!ok` 的模型移出候选并写 `skipped` 的 `reasonCode: "rate_headroom_low"`，中文 reason 形如 `速率余量不足（rpm 20/20，约 12s 后恢复）`）。与 `quotaFallback` 同样保留兜底：若排除后候选为空，则恢复原候选并记 `headroomFallback: true`；此步骤只读不计数。
2. `src/sse/handlers/chat.js`：把 `rateHeadroom` 运行时作为新可选字段传入 `handleComboChat`（与 `ruleEngine` 同一注入模式），solo 路径直接调用前也走一次 `tryAcquire` + `finally release`（无候选可退时，本地 429 + `Retry-After`，不写上游冷却）。
3. `open-sse/services/combo.js`：在现有循环 try/finally 内做最小挂点：
   - 决定是否跳过 acquire 入口的开关在 `modelRateLimitPolicy.rateHeadroomFallback === true`（由宿主在 peek 全排除兜底时设置）：该次请求跳过 `tryAcquire` 拦截，确保真实 fail-open；`peek` 阶段被恢复的候选同样不写入 `skipped`，只记 `headroomFallback: true`。
   - 否则在 `log.info("Trying model ...")` 之前、`handleSingleModel` 之前执行 `const admission = rateHeadroom?.tryAcquire?.(modelStr)`；失败时用 `recordPrefilter(traceId, { skip: { model: modelStr, reason: "速率余量不足（…）", reasonCode: "rate_headroom_low" } })` 记录后 `continue`。
   - 该 `continue` 发生在 `handleSingleModel` 与 `{ attempt: ... }` 记录之前，因此**不写冷却、不计 transport failure、不计 attempt、不计 `attemptedFailures`**。
   - `finally` 中 `if (admission?.token) rateHeadroom?.release?.(admission.token)`，确保成功、失败、`continue`、抛异常都释放并发；`admission?.token` 为 null 时（无限制）不调用 `release`。
   - 若并发竞争导致 `peek` 通过但 `tryAcquire` 失败，按本地跳过处理继续下一个候选；不触发第二层 fail-open。若全部候选都在循环中被本地跳过、没有任何上游尝试，返回本地 429（`Retry-After` 取各候选最小 `retryAfterMs`，错误码 `local_rate_headroom`），不写冷却。

##### 3.3.1 兜底与挂点约定（定稿）

- **fail-open 只做一次**：仅在 `peek` 阶段把全部候选排除时触发，恢复原候选并置 `modelRateLimitPolicy.rateHeadroomFallback = true`；combo.js 看到该标志就跳过 `tryAcquire` 拦截。`tryAcquire` 在正常调度中的失败不触发兜底。
- **trace API 形态**：combo.js 顶部 `import { record as recordPrefilter } from "./prefilterTrace.js"`（现有写法），因此挂点用 `recordPrefilter(traceId, { skip: { model, reason, reasonCode } })` 追加单条，或 `recordPrefilter(traceId, { skipped: [{ model, reason, reasonCode }] })` 批量覆盖；两者底层浅拷贝都会保留 `reasonCode`。不要另造新函数名或改成不存在的 `recordTrace`。
- **新增 trace 字段**：`headroomFallback` 属于新增字段，第 3 步要同步加入 `prefilterTrace.js` 的落盘白名单（或按布尔字段显式处理），并补落盘单测，避免再次静默丢失。
- **挂点伪代码**：

```js
// 在现有循环中、handleSingleModel 之前
const bypassHeadroom = modelRateLimitPolicy?.rateHeadroomFallback === true;
let admission = null;
if (!bypassHeadroom && rateHeadroom) {
  admission = rateHeadroom.tryAcquire(modelStr);
  if (!admission?.ok) {
    recordPrefilter(traceId, { skip: { model: modelStr, reason: "速率余量不足（" + admission?.metric + " " + admission?.used + "/" + admission?.cap + "）", reasonCode: "rate_headroom_low" } });
    log.info("COMBO", `Skip ${modelStr}: rate headroom low (${admission?.metric} ${admission?.used}/${admission?.cap})`);
    continue;
  }
}
try {
  const result = await handleSingleModel(body, modelStr, { ... });
  // ... 现有逻辑不变
} finally {
  if (admission?.token) rateHeadroom.release(admission.token);
  // 现有 probeGate.release 等清理保持不变
}
```

#### 3.4 与第 5 步的边界

- 第 3 步只做排除与尝试前准入，不参与权重与排序；`snapshot().headroomRatio` 先占位，第 5 步 SWRR 再消费。
- 速率窗口不修改 `modelRateLimitCooldown`，不把本地跳过写成 429 冷却；上游真的返回 429 仍由现有冷却账本处理。

#### 3.5 设计前置测试

- `tryAcquire` 原子性：rpm 通过但 concurrency 已满时，rpm 时间戳不增加；无限制时 `{ ok: true, token: null }`，`release(null)` 为 no-op。
- `peek` 的 `retryAfterMs` 公式：`used > 0` 时为 `最早时间戳 + windowMs - nowMs`；`used = 0` 或无限制时为 `null`。
- 桶粒度：provider 级画像下 `p/a` 与 `p/b`（以及 `p/a-mini`）共享同一 rpm 桶；模型级覆盖各自独立；别名供应商归一到同一桶。
- `snapshot().headroomRatio`：cap <= 0 或无 rpm 限制时为 `null`，不是 0 或 1。
- 只读 `peek` 不增加计数；`release` 幂等且只减并发；异常路径释放并发。
- `combo.js` 本地跳过不写冷却、不触发 transport breaker、trace 有 `rate_headroom_low`，且不产生 attempt / `attemptedFailures` 记录。
- 全部候选被速率排除时按兜底恢复并记 `headroomFallback: true`，combo.js 因 `rateHeadroomFallback` 跳过 `tryAcquire` 拦截；补一条“peek 全排除 + 兜底恢复后 acquire 不拦截”的测试。
- 全部候选在循环中 `peek` 通过但 `tryAcquire` 竞态失败时，返回本地 429（`local_rate_headroom`），不写冷却。
- `headroomFallback` 字段能在 `prefilterTrace` 落盘，不被白名单静默丢弃。

### 第 4 步（已实施并验证）：冷却半开探测

实施落点：
- `modelRateLimitCooldown.js`：新增导出 `getCooldownState / acquireProbe / onProbeSuccess / onProbeFailure / releaseProbeLease`；provider 级冷却写入置 `cooldownStatus: "open"` 并清空旧租约；模型级写入保留既有 provider 级半开状态与租约；`recordModelRateLimitSuccess` 在冷却已过期时关闭半开（仍在冷却窗口内保持 open）。
- 状态口径：`expiresAt > now` → `open`；`cooldownStatus === "open"` 且已到期 → `half_open`；其余 → `closed`（含旧版无状态字段记录，读取路径保持只读）。
- 探测租约：`acquireProbe` 仅在 half_open 且无未过期租约时放行一个请求，写 `probeLeaseId / probeLeaseUntil（默认 30s）/ probes`；租约过期可被新探测覆盖，旧 `leaseId` 回调因不匹配被忽略；`onProbeFailure` 将 `cooldownMs` 翻倍（上限 24h）并清空租约重新 `open`；`releaseProbeLease` 只释放自己的租约。
- `combo.js`：成员通过余量准入后调用 `acquireProbe(modelStr)`；`open` 按冷却跳过，`half_open` 且未获授权则本地跳过并记 `skipped[].reasonCode = "half_open_busy"`（不写冷却、不计 attempt）；获授权后结果返回时 429/传输故障走 `onProbeFailure`，其余 HTTP 应答走 `onProbeSuccess`，catch 走 `onProbeFailure`，finally 兜底 `releaseProbeLease`；全部成员因半开占用被跳过时返回统一 429（Retry-After 取最早租约到期）。
- `chat.js` solo 路径：调用前 `acquireProbe`，`open` 或 `half_open` 未获授权直接返回统一 429；获授权后按响应状态结算成功/失败，finally 释放租约。
- `cooldownPersistence.js`：仅对四类持久化类别中「已到期但 `cooldownStatus: "open"` 且租约在途」的半开记录写快照（过期且无租约的半开仍不入快照，保持既有语义）；快照携带 `cooldownStatus / probeLeaseId / probeLeaseUntil / cooldownMs / probes / probeFailures`；恢复时过期的租约自动清空，半开状态保留。
- 决策缓存校验保持只检查冷却/额度/规则等排除类状态，未加入 `rate_headroom`。

验证结果：新增 `tests/unit/cooldown-half-open.test.js` 12 passed；`cooldown-restart` / `rate-headroom` / `optimizer-prefilter-trace` 共 34 passed；联动 `optimizer-rate-limit-cooldown` / `model-scope-cooldown` / `provider-cooldown-from-account-lock` / `combo-member-switch` / `combo-router` / `optimizer-runtime-ratelimit-gate` / `optimizer-rule-backoff-attempt` / `first-byte-budget` / `optimizer-cooldown-backoff-window` / `optimizer-review-cooldown-restore` 共 124 passed；`npm run check:open-sse` PASS；改动文件 `npx eslint` 通过。

以下为原始设计要点（保留供评审追溯）：

- 在 `modelRateLimitCooldown.js` 增加显式 `acquireProbe(provider, now)`，按 provider 维度（不是 `provider:model`），在途即占用。
- **探测名额带租约**：占用时写入 `probeLeaseUntil = now + leaseMs`（默认 30 秒），到期自动释放；成功/失败回调里立即释放 lease，避免超时、连接挂起或回调缺失把 provider 永久锁死。
- 读取路径保持只读；成功/失败回调挂在 `combo.js` 现有成功/失败分支。
- 成功只更新 `status/expiresAt/probes` 等必要字段，保留 `total / lastRateLimitAt / modelUntil` 等历史。
- 新字段（含 `probeLeaseUntil`）同步到 `src/sse/services/cooldownPersistence.js`，重启后半开状态不丢；重启后已过期的 lease 自动失效。
- 决策缓存校验（`comboRouter.js` `readCachedDecision`）只检查**排除类状态**：冷却、`quotaExhausted`、规则 `pause/exclude`；**不把 `rate_headroom` 放进缓存校验**（实时余量波动大、会让缓存命中率被持续打低）。`rate_headroom` 只在 combo.js 实际调度时由 `tryAcquire` 拦截；若确实要防“缓存选中成员已在 peek 阶段被排除”，只看该成员是否被 `peek` 判为排除，不看余量比例。

### 第 5 步：SWRR 权限重分配

- 状态放 `comboRotationState` 或宿主运行时模块级，按 `providerId` 键控，不存数组下标。
- 权重：`min(quotaRemaining, rateHeadroomRatio)`，缺维度跳过；免费供应商 `quotaRemaining` 缺失时只看速率余量。
- 只在同一能力档位内做平滑分配（或把权重乘进 L2 分数），不越过 L2 档位优先，不重复计算额度。
- 权重刷新最小间隔 5 秒；`total` 与 `cur` 使用同一轮权重口径。

### 第 6 步：轮换策略配置开关

- 不改引擎默认值；配置层为新建组合提供 `session-round-robin` 默认值或 UI 开关，老组合保持原策略。
- `session-round-robin` 语义：同会话粘住上次成功成员，新会话按环形游标轮换，支持空闲 TTL 与工具调用续绑。
- 严格每请求轮换如需支持，作为显式另选项并注明会破坏跨 provider prompt cache。

## 5. 明确不做

- 不新建 `src/router/*` 并行模块、不新建池子存储或第二套冷却剩余时间。
- 不新增 `getEligibility`，不引入 `resetAt` 语义（除非第 2 步扩展 `providerQuotaSignals` 与持久化）。
- 不在读取路径做半开迁移，不按 `provider:model` 给半开探测计数。
- 不把 SWRR 状态塞进纯函数 `applyOptimizerPolicy`。
- 不在第 1 步加全局 `poolVersion`、`billingMode`、`hitLimit` 死字段。
- 不内置静态免费供应商数值表；免费判定只做关键词提示，数值以页面手动标记为准，不做自动限速。
- 不静默改变现有组合的轮换默认策略。

## 6. 验收指标

- 第 1 步：`optimizer-prefilter-trace.test.js` 全绿；中文摘要文案不变；路由结果与改动前一致；`quotaExhausted/quotaFallback/l2/prediction` 不再丢失；`skipped[].reasonCode` 可观察；冷却 + 额度 + `quotaFallback` 场景不再误标。
- 后续步骤共用指标：429 率下降；限流池命中率；轮换均匀度（各 provider 请求占比方差）；prompt cache 命中率；决策模型调用次数；P95 延迟；候选为空降级次数；免费供应商误入无额度池次数为 0。
- 验收口径注明：速率窗口计数为进程内状态，**多实例部署下实际总 QPS 可能超过配置 rpm**；`tpm` 未实现，配置了也不生效。

## 7. 风险与边界

- 总容量不足：轮换只能分摊，不能扩容，需要准入或降级兜底。
- trace 体积：`l2` / `prediction` 对象增加内存与日志成本，先确认成本，必要时摘要化。
- 默认轮换影响 prompt cache：必须粘性优先，仅进池/失败才切换。
- 多实例/重启：半开状态和冷却字段必须同步持久化；速率窗口计数为进程内状态，重启归零，不做跨实例共享。
- 画像数据源已拍板为“关键词提示 + 页面手动标记”，未配置时所有限流/权重能力不生效；页面标记 UI/API 未完成前，第 3 步只能通过设置 JSON 生效。
- 第 3 步 `peek` 与 `tryAcquire` 之间存在并发竞态，最终以 `tryAcquire` 为准，竞态失败按本地跳过处理，不写冷却。

## 8. 评审记录

- 2026-12-20：确认不新增 `getEligibility`、不改读取路径做半开迁移、速率桶粒度随画像层级、SWRR 不塞 `applyOptimizerPolicy`、画像数据源走关键词 + 手动标记、默认轮换放最后。
- 2026-12-20：第 1 步 trace 扩展实施并验证通过。
- 2026-12-20：第 3 步速率窗口前置接口（`configure / peek / tryAcquire / release / snapshot / reset`）及候选全被排除时 fail-open 兜底方案确认，待评审后实施。
- 2026-12-20：评审补充定稿：① fail-open 只在 peek 全排除时触发一次，通过 `rateLimitPolicy.rateHeadroomFallback` 让 combo.js 跳过 `tryAcquire` 拦截，acquire 竞态失败不触发第二层兜底、全部本地跳过时返回本地 429；② combo.js 挂点沿用现有 `recordPrefilter = record` 别名与 `{ skip: {...} }` 单条追加形态；③ 决策缓存校验只查排除类状态，不查 rate_headroom；④ 半开探测名额加 `probeLeaseUntil` 租约超时回收；`headroomFallback` 作为新 trace 字段需加入落盘白名单。
- 2026-12-20：实施前确认 5 点：`prefilterTrace.record()` 已支持 `skip` 单数形态（combo.js 现有用法）；`rateHeadroomFallback` 随 `optimized.rateLimitPolicy` 传入所有 chat 组合/适配器调用；provider 规范化复用既有 `normalizeRateLimitProvider`；探测 lease 在实现第 4 步时带 token/leaseId 只释放自己那份（避免过期后被新探测占用时误清新状态）；本地 429 与冷却 429 共用同结构响应头与错误体（`local_rate_headroom`）。
- 2026-12-20：第 3 步速率余量窗口实施完成并通过单测、open-sse 边界与 eslint 检查。
- 2026-12-20：第 4 步冷却半开探测实施完成。实现中确认：租约回调必须携带并校验 `leaseId`，租约过期被新探测占用后旧回调全部忽略；半开期间并发请求在 combo/solo 均按本地跳过返回统一 429，不写冷却、不计 attempt；持久化只纳入带未过期租约的半开记录，以保持既有「过期窗口不入快照」测试语义；探测失败退避为原 `cooldownMs` 翻倍、上限 24h。
