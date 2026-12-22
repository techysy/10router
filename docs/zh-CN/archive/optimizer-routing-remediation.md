# 优化器 / 组合路由评审问题修复方案（分期）

> 配套评审：`docs/zh-CN/optimizer-routing-review.md`（19 条：R-01 ~ R-19）。
> 该评审文档随评审产物单独交付；若本地缺失，R-01 ~ R-06 在本文各章、R-07 ~ R-19 在下文
> 「P2」表中已逐条列出（含文件:行号），本文可独立阅读。
> 本文只给**可执行的改法**，不包含任何代码改动；所有行号基于
> `origin/local/optimizer-v1.8.7` = `6e4e7118`（评审时的 `e66338cc` 已被该分支后续合并推进，
> 若行号对不上，用 `git show origin/local/optimizer-v1.8.7:<path>` 复核，函数名/常量名不变）。
>
> 阅读约定：
> - **最小改法** = 能修掉根因、又不改对外行为契约的最小改动；不改 `open-sse/` 白名单外文件（见根 `AGENTS.md`）。
> - **回退**默认指「单条 revert 该 commit 即恢复原行为」，因为每条都独立成 commit。
> - 行号格式 `path:line`，范围用 `path:l1-l2`。

---

## 0. 总览：19 条 → 5 个批次

| 批次 | 内容 | 目标 | 是否阻塞发版 |
| --- | --- | --- | --- |
| P0-1 | R-01 | 停止「一个账号 429 → 整个供应商 24h 被踢出组合」 | 是 |
| P1-1 | R-02 | 让「全冷却快速失败」与「成员级并发复查」真正可达，并给出 UI | 是 |
| P1-2 | R-03 / R-04 | 决策失败也要记账；删掉从未被读取的 `optimizerRisks` | 否 |
| P1-3 | R-05 | 冷却剔除不再隐式吞掉 fallback（改为显式、可开关） | 否 |
| P1-4 | R-06 | probe 预算超时不再被记成 transport 故障 | 否 |
| P2 | R-07 ~ R-19 | 先修 R-08、R-16，其余进 backlog | 否 |

批次之间无依赖，可并行开分支；同一文件（`src/sse/handlers/chat.js` 命中 R-01/R-02/R-04/R-09）建议按批次顺序合并，减少冲突。

---

## R-01（P0）账号级 429 被升级成供应商级最长 24h 的硬剔除

> **状态：已修**，commit `006dedf`（分支 `trae/r01-r02-fix`，基线 `0a70aeb1`）。
> 落地方式与本节的差异：第 1 条的准入条件**没有**采用「可用账号数 ≤1」，按用户决定改为
> 「单账号 model lock 一律不写供应商冷却」；多账号证明用进程内 60s 窗口（新增
> `src/sse/services/accountSignalScope.js`）而不是给引擎 `recordModelRateLimit` 加
> `sourceScope`（`open-sse/` 不动）。第 2 条改为在 `auth.js` 的调用侧把 `resetsAtMs`
> 与 `respectRetryAfter` 关掉、`maxSeconds` 夹到 1800，因此 `source` 落 `account_lock`
> 且 quota 的 24h 不会透传。第 3 条见 `optimizerRuntime.js` 的 `siblingProviders`。
> 测试：`tests/unit/optimizer-provider-signal-scope.test.js`（3 例）+
> `tests/unit/provider-cooldown-from-account-lock.test.js`（13 例）。

### 根因

`markAccountUnavailable()` 在**判断 shouldFallback 之前**无条件把自己看到的限流信号写进「供应商冷却表」：

- `src/sse/services/auth.js:949` 每次失败都调用 `recordProviderCooldown(...)`，注释（`auth.js:946-948`）明确「账号锁只挡这条连接，前置过滤需要整个供应商已限流的信号」——但这里没有区分「这个账号被限流」和「这个供应商被限流」。
- `src/sse/services/auth.js:1027-1055`：
  - `1033` 行：`status === 429` 就直接记账（不要求同供应商多账号同时 429）；
  - `1052` 行：`fallbackMs` 取账号锁时长 `cooldownMs`，而账号锁在 quota 窗口场景下可以到 `MAX_QUOTA_COOLDOWN_MS`（`auth.js:939-941`）；
  - `1040` 行：key 是 `${providerId}/${model || "*"}`，但 `normalizeRateLimitProvider()`（`open-sse/services/modelRateLimitCooldown.js:32-41`）只取 provider，于是写进去的是**供应商级**记录。
- `open-sse/services/modelRateLimitCooldown.js:226` 把时长夹到 `maxSeconds`（默认 86400s，`modelRateLimitCooldown.js:18`、`src/lib/db/repos/settingsRepo.js:31`）。
- 读取侧按供应商整组剔除：`src/sse/services/optimizerRuntime.js:141-145`（`coolingProviders` 过滤 `primary`）+ `:190`（`models: inspection.effectiveModels`，见 R-05）。
- 恢复只靠一条真实 2xx：`open-sse/services/combo.js:552` → `recordModelRateLimitSuccess()`（`modelRateLimitCooldown.js:258-287`）。被剔除的成员根本不会被尝试，因此**没有 2xx 可等**，只能等窗口自然到期。

一条链路串起来就是：单账号 429 → 账号锁（可为小时级）→ 供应商级记录（最长 24h）→ 组合里该供应商所有模型被删出候选 → 期间不会请求 → 不会成功 → 不会清零。

### 最小改法

1. **把「账号级」和「供应商级」拆成两个信号，只让后者整组跳过。**
   在 `auth.js:1027` 的 `recordProviderCooldown` 增加准入条件：
   - 只有满足下列之一才写供应商表：
     a. 该 provider 当前**可用账号数 ≤ 1**（无 sibling 可切，此时「账号级=供应商级」成立）；
     b. 同一 provider 在 `settings.autoOptimizer.rateLimitProviderSignalWindowMs`（新增，默认 60s）内**已有另一个 connectionId** 写入过同信号（用现有 `recordModelRateLimit` 的 `consecutive`/`dedupe` 语义或新增一个 `signals` 计数）。
   - 实现上不必新开模块：给 `recordModelRateLimit()` 的 `details` 增加 `sourceScope: "account" | "provider"`，在 `modelRateLimitCooldown.js:203-205` 的 `consecutive` 计算里区分——`account` 只累加 `total`、不提升 `consecutive`、不延长 `expiresAt`（即只记录不拦截）。
2. **账号锁时长不要直接当供应商冷却时长。**
   `auth.js:1052` 的 `fallbackMs` 改为 `Math.min(cooldownMs, providerSignalFloorMs)`，`providerSignalFloorMs` 取 `rateLimitBaseSeconds * 1000`（默认 60s，`settingsRepo.js:30`）。quota 窗口那种小时级 reset 仍然保留在 `explicitUntilMs`（`auth.js:1050`）里，但它属于「上游明确告知」，可以保留——关键是不让「账号锁的保守上限」冒充「上游明确 reset」。
3. **给供应商级记录一个短路恢复条件。**
   在 `optimizerRuntime.js:135-145` 过滤前，若该 provider 仍有**非冷却账号**，则不做整组剔除（只把模型后置）。这需要 `auth.js` 暴露一个轻量只读函数（如 `hasUsableSibling(provider, excludedConnectionId)`），不复用 `getProviderCredentials()`（避免副作用与 SQLite 读放大）。

三处改动互相独立，**第 1+2 条就能止住 P0**；第 3 条是加固，可放在同一 PR 的后半段。

### 涉及文件:行号

- `src/sse/services/auth.js:946-955`（记录入口）、`:1027-1055`（记账实现）、`:939-941`（账号锁上限）
- `open-sse/services/modelRateLimitCooldown.js:177-255`（`recordModelRateLimit`）、`:203-205`（`consecutive`）、`:220-226`（时长与封顶）
- `src/sse/services/optimizerRuntime.js:135-148`（剔除逻辑）
- `src/lib/db/repos/settingsRepo.js:27-34`（新增默认值）

### 需要补的测试

1. `tests/unit/provider-cooldown-from-account-lock.test.js`（现有，新增用例）：
   - 单账号 provider 429 → 供应商记录**不**产生（或 `sourceScope:"account"` 不参与过滤）；
   - 双账号 provider 只有 A 429 → 记录存在但 `inspectModelRateLimits` 仍返回 B 的模型可用；
   - A、B 在窗口内都 429 → 才整组剔除。
2. `tests/unit/optimizer-rate-limit-cooldown.test.js`：`consecutive` 在 `sourceScope:"account"` 下不变、`expiresAt` 不被拉长。
3. 新增 `tests/unit/optimizer-provider-signal-scope.test.js`：用固定时钟断言语义（避免依赖真实 `Date.now()`）。

### 风险与回退

- 风险：真正「供应商整体限流」时不再整组跳过 → 会多打几次上游。缓解：条件 1b 保证「连续多账号同信号」仍然整组跳过；并把新增窗口设为可配。
- 风险：`settingsRepo` 新增键会被 `settingsRepo.js:249` 的布尔归一化循环遗漏 → 记得同时把新键加进该数组（否则存成字符串 `"false"` 仍为真）。
- 回退：`git revert <R-01 commit>`；若只想关掉行为，把 `rateLimitCooldownEnabled` 置 false（`optimizerRuntime.js:94`）即可恢复「只记录不过滤」。

---

## R-02（P1）默认配置让「全冷却快速失败」和「成员级并发复查」永远走不到

> **状态：已修**，commit `387611f`。口径定为 **fail-open=true**。
> 落地方式与本节的差异：`open-sse/services/modelRateLimitCooldown.js:20` 的引擎常量
> **仍是 `false`**（本次约定不改 `open-sse`）；改为在 `settingsRepo` 抽出
> `ALL_COOLING_FALLBACK_DEFAULT=true`，`optimizerRuntime` / `auth` 显式按 `!== false`
> 传值，生产路径永不落到引擎兜底。彻底删除该常量分叉仍需要一次白名单内改动（待办）。
> 第 2 条「把全冷却与成员是否被剔除解耦」未做：它必须改 `combo.js:516`，而默认
> fail-open 下成员级复查本来就不会跳过，属 R-14/R-05 的同批工作。
> 第 3 条已落地：`OptimizerClient.js` 新增「实时限流冷却」卡片，三个开关读写现有
> settings API，键名与路由未改。测试：`optimizer-routing-fallback.test.js`（8 例，改用
> 真实 `mergeWithDefaults` 产物，覆盖 true / false / 缺键）+
> `optimizer-settings.test.js`（9 例）。

### 根因

同一语义在两个地方有相反默认值：

- `src/lib/db/repos/settingsRepo.js:34`：`rateLimitAllowAllCoolingFallback: true`（注释说「默认 fail-open」）；
- `open-sse/services/modelRateLimitCooldown.js:20`：`allowAllCoolingFallback: false`（注释说「全部冷却时也不请求上游」）。

`optimizerRuntime.js:111` 把设置值原样透传进策略，于是运行时实际是 `true`：

- `chat.js:179-183`、`:293-297`、`:362-366` 三处 `if (optimized.rateLimitAllCooling)` 永不成立（`optimizerRuntime.js:196` 的 `rateLimitAllCooling = allCooling && !fallbackAllowed` 恒 false）；
- `combo.js:515-523` 的成员级复查条件是 `!current.available.length && !current.fallbackAllowed`，而 `inspectModelRateLimits` 在 `fallbackAllowed=true` 时把 `effectiveModels` 恢复成全部候选（`modelRateLimitCooldown.js:334-338`），`available` 仍为空但 `fallbackAllowed` 为真 → 跳过分支不执行，**并发 429 的即时复查失效**；
- 面板没有任何地方能改这些键：全仓只有 `src/app/api/optimizer/issues/route.js:79` 读了 `rateLimitBaseSeconds`，`rateLimitCooldownEnabled` / `rateLimitAllowAllCoolingFallback` 无 UI。

即：代码里写了三条冷却保护，默认配置下一条都不生效，而文档/注释宣称它们生效。

### 最小改法

1. **先统一默认值，二选一并写进文档。** 推荐保留 `settingsRepo.js:34` 的 `true`（fail-open 更安全，符合仓库其他模块的 fail-open 基调），把 `modelRateLimitCooldown.js:20` 改为 `true`，并修正 `modelRateLimitCooldown.js:13` 的注释。若产品要「全冷却直接 429」，则反过来改 `settingsRepo.js:34` 为 `false`，并在 §发布说明里提示行为变化。
2. **把「全冷却」与「成员是否被剔除」解耦，让 `combo.js:515-523` 独立成立。**
   在 `combo.js:516` 只判 `current.cooling.length > 0 && !current.available.length`，`fallbackAllowed` 单独决定「是否把该成员放回队尾重试」，不要用一个字段同时承担两件事。
3. **补 UI（最小形态）。** 在优化器设置页加一个「实时限流冷却」分组，暴露三个开关：`rateLimitCooldownEnabled`、`rateLimitRespectRetryAfter`、`rateLimitAllowAllCoolingFallback`，读写在现有的 optimizer settings API（`settingsRepo.js:249` 已支持这三个键的布尔归一化）。文案必须写清 `true` = 全冷却时仍然请求上游。

### 涉及文件:行号

- `src/lib/db/repos/settingsRepo.js:27-34`、`:249`
- `open-sse/services/modelRateLimitCooldown.js:13-21`、`:334-338`
- `src/sse/services/optimizerRuntime.js:103-112`、`:196`
- `src/sse/handlers/chat.js:179-183`
- `open-sse/services/combo.js:505-524`
- 面板：优化器设置组件（现有 optimizer settings 表单）+ `src/app/api/optimizer/...`

### 需要补的测试

1. `tests/unit/optimizer-routing-fallback.test.js:52` 已断言默认 `true` —— 在改 `modelRateLimitCooldown.js:20` 时该用例必须保持绿（它断言的是 settings 默认）。新增断言：`DEFAULT_MODEL_RATE_LIMIT_POLICY.allowAllCoolingFallback` 与 `DEFAULT_AUTO_OPTIMIZER.rateLimitAllowAllCoolingFallback` **相等**（一条用例锁死两者不许再分叉）。
2. `tests/unit/combo-rate-limit-cooldown.test.js`：`available=[]`、`fallbackAllowed=true` 时，成员级复查仍要 `continue`（跳过）——这是 R-02 的核心行为断言。
3. `tests/unit/optimizer-settings.test.js`：三个新 UI 键的归一化（`"false"` 字符串 → false）。

### 风险与回退

- 风险：把默认改成 `false` 会让「全冷却」直接 429，属于可用性变化，必须走发布说明；推荐改 `true`（文档向）风险更低。
- 风险：`combo.js` 的复查条件放宽后，全冷却场景下每个成员都会被跳过一次（多几次内存判断，无上游调用），开销可忽略。
- 回退：`git revert`；或面板把 `rateLimitCooldownEnabled` 关掉（`optimizerRuntime.js:99-101` 直接透传，不改候选）。

---

## R-03（P1）决策失败不记账，8s 超时也不 abort

### 根因

- 超时是「抛弃结果」而不是「取消请求」：`src/sse/handlers/comboRouter.js:80-96`，`withDecisionTimeout()` 用 `Promise.race([promise, budget])`，`budget` 只 `resolve(null)`，原始 `decisionOnce()` 继续跑，没有任何引用。
- 决策调用本身没有可传入的 signal：`open-sse/handlers/systemoneCore.js:26-33` 的参数表里没有 `signal`，内部固定用 `AbortSignal.timeout(FETCH_CONNECT_TIMEOUT_MS)`（`systemoneCore.js:86`）。而 `open-sse/` 现已受白名单约束（见根 `AGENTS.md`），**不能**为了这个改 `systemoneCore.js`。
- 记账只在成功路径：`comboRouter.js:147-160` 的 `saveRequestUsage` 在 `result.success` 之后；失败在 `:137-140` 直接 `return null`，超时则连 `result` 都没有。于是：迟到成功的决策**花了 token 但账本没有记录**；失败的决策连失败计数都没有。
- 下游影响：面板「+1 call/请求」的成本估算（`comboRouter.js:144-146` 注释自己说的设计点）只统计按时返回的成功决策，数值系统性偏低；同时被抛弃的请求在 8s 后仍在占用上游连接与账号并发额度。

### 最小改法

1. **把记账从「race 的结果」搬到「决策 Promise 自身」。**
   在 `decisionOnce()` 内部，`handleSystemoneCore(...)` 一返回就先记账（成功/失败都记），再返回 `guarded`。这样 `withDecisionTimeout()` 无论是否放弃等待，账本都只会被写一次。
   - 失败分支：`saveRequestUsage({ status: "error", tokens: result.usage ?? null, provider, model, connectionId, apiKey, endpoint })`。
   - 超时分支：在 `decisionOnce()` 的 `finally` 里补一条 `status: "timeout"`（用 `Date.now() - t0 > DECISION_TIMEOUT_MS` 判定），不要伪造 token 数。
2. **让超时可见。** `runRouterDecision()` 的 `budget` 到点后 `log.warn("COMBO", "router: decision budget exceeded, orphaned")`，并把它记进 prefilter trace（`open-sse/services/prefilterTrace.js` 的 `record()` 已有 `skip`/`attempt` 两种追加语义，可复用 `attempt: { model: routerModel, status: 0 }`）。这样日志里能区分「降级」和「超时」。
3. **不要为此改 open-sse。** 若确实需要取消，只能走白名单外的书面方案（根 `AGENTS.md` 的流程），单独一期做；本期靠「缩短 `COMBO_ROUTER_DECISION_TIMEOUT_MS` + 记账」止血。

### 涉及文件:行号

- `src/sse/handlers/comboRouter.js:80-96`（超时）、`:127-167`（决策与记账）
- `open-sse/handlers/systemoneCore.js:26-33`、`:86`（只读确认：无 signal 入参）
- `open-sse/services/prefilterTrace.js:86-101`（`record` 复用）

### 需要补的测试

1. `tests/unit/combo-router.test.js`：新增
   - 「决策成功但超过预算」→ `saveRequestUsage` 恰好被调用一次，且返回值降级为 fallback；
   - 「决策 4xx/5xx」→ `saveRequestUsage` 以 `status:"error"` 调用一次，`runRouterDecision` 返回 null；
   - 「决策抛错」→ 同上，且不向调用方抛。
2. 假时钟：用 `vi.useFakeTimers()` 把 8000ms 拨过去，断言账本仍写入（防止把记账又挂回 race 分支）。

### 风险与回退

- 风险：`saveRequestUsage` 变成在 `decisionOnce` 内 await → 决策路径多一次 DB 写入延迟。用现有 `.catch(() => {})` 的 fire-and-forget 形式（`comboRouter.js:159` 已是如此）即可，**不要** await。
- 风险：超时后两个 writer 写同一次调用（若实现不小心）→ 用 `let accounted = false` 守卫。
- 回退：单 commit revert，行为等价于今天（不记账、不告警）。

---

## R-04（P1，纯清理）`optimizerRisks` 是从未被读取的死参数

### 根因

- `src/sse/handlers/chat.js:175` 构造 `Map<model, {paused, excludedByRule, reasons}>`；
- `chat.js:225` 作为 `optimizerRisks` 传给 `runRouterDecision()`；
- `comboRouter.js:98` 解构它，`:118` 作为**第 4 个实参**传给 `buildRouterDecisionPayload`；
- 而函数签名只有三个形参：`open-sse/services/combo/router.js:77` `buildRouterDecisionPayload(body, candidates, modelInfoResolver = null)`。

后果：每个组合请求都白造一个 Map；同时 `router.js:86-104` 的成员卡只依赖 `modelInfoResolver`，所以「被暂停/排除的成员」在决策卡上**没有任何标记**，决策模型可能挑一个刚被优化器后置的成员（`chat.js:233` 之后又把它提到第一位）。这不是纯清理——它漏掉了一个真实的排除信号。

### 最小改法（二选一，推荐 A）

**A. 真正用上它（推荐）**：给 `router.js:77` 增加第 4 形参 `risks`，在 `:99-101` 的 `mark` 拼接里追加：若 `risks?.get(m)?.paused || excludedByRule`，输出 ` [currently deprioritized]`，并把它写进 `:115-117` 的选型规则句（「优先选未被标记后置的成员」）。注意这是**白名单内文件**（`optimizerPolicy` 系列之外的 `combo/router.js` 不在白名单里！）——`open-sse/services/combo/router.js` **不在** 5 文件白名单内，按新约束必须先出书面方案、说明为何不能在 `src/sse` 侧做。因此实际落法是 B，或走白名单审批。

**B. 删掉（零风险，本期做这个）**：删除 `chat.js:175` 的 Map 构造、`chat.js:225` 的传参、`comboRouter.js:98` 的 `optimizerRisks` 解构与 `:118` 的第 4 实参。行为完全不变，且消除「以为有风险标记其实没有」的误导。

### 涉及文件:行号

- `src/sse/handlers/chat.js:175`、`:221-228`
- `src/sse/handlers/comboRouter.js:98`、`:118`
- `open-sse/services/combo/router.js:77`（签名）

### 需要补的测试

1. `tests/unit/combo-router.test.js`：加一条「`runRouterDecision` 不再向 payload 传第 4 参」的断言（可用 `vi.mock` 捕获 `buildRouterDecisionPayload` 的 `mock.calls[0].length`）。
2. 若走 A：断言 `state` 含 `[currently deprioritized]` 且 `guardRouterPick` 对含标记的候选仍正常。注意 A 需要同步把 `open-sse/services/combo/router.js` 加入白名单或按流程审批。

### 风险与回退

- 风险（A）：决策提示词变更会影响选型分布，需要 A/B 观察；B 无风险。
- 回退：单 commit revert；A 与 B 互斥，选 B 则不需要回退设计。

---

## R-05（P1）冷却剔除把 fallback 一起删掉，与 #176「deferred, never dropped」相反

### 根因

- `optimizerRuntime.js:148-157` 把「候选里不在 `effectiveModels` 中」的模型算成 `droppedModels`，`:190` 用 `inspection.effectiveModels` 覆盖 `models`；
- `modelRateLimitCooldown.js:336` `effectiveModels = available.length ? available : ...` —— 只要有可用模型，冷却模型就被**从 `models` 数组里移除**，不再只是后置；
- 对照 #176 的语义（`combo.js:480-497`）：transport 死亡是「后置到队尾，永不删除，最后兜底仍然能跑」，注释写得很明确。两者是同一种「临时不可用」，却一个删一个留。
- 结果：一个组合 A/B/C，A 冷却、B/C 因别的原因全失败时，请求直接 503，而 A 可能早已恢复（冷却窗口保守、上游 reset 也可能提前）。同时 `chat.js:251/275/309/409` 又把 `optimized.excluded` 当作 `optimizerDeferredModels` 传给组合层做「后置」——说明组合层本来就有后置能力，冷却路径却没用它。

### 最小改法

1. **把「后置」与「剔除」显式分开返回。**
   在 `applyCooldown()` 的返回里新增 `rateLimit.coolingModels`（放在 `optimizerRuntime.js:186-198`），`models` 保持今天的 `effectiveModels`（**默认行为不变**），语义从「删了就没了」变成「删了但记录在案」。
2. **给组合层一个显式的最后一搏开关。** 在 `combo.js:702-710`（全跳过快速失败）之前插入：若 `options.rateLimitLastResort === true`（新设置 `rateLimitKeepFallback`，默认 `false`），把 `rateLimit.coolingModels` 以 `optimizerDeferredModels` 同样的方式接到队尾再跑一轮，并在 trace 里标注 `outcome: "last_resort"`。
3. **不要动默认路径。** 默认 `false` 时输出与今天 byte-for-byte 相同，风险可控；想彻底对齐 #176 语义再单独评审。

### 涉及文件:行号

- `src/sse/services/optimizerRuntime.js:141-148`、`:186-198`
- `open-sse/services/modelRateLimitCooldown.js:329-341`
- `open-sse/services/combo.js:702-710`（快速失败分支）、`:89-97`（`deferOptimizerModels` 可复用）
- `src/sse/handlers/chat.js:251`、`:275`、`:309`、`:409`（传参）

### 需要补的测试

1. `tests/unit/optimizer-runtime-ratelimit-gate.test.js`：断言默认 `rateLimit.coolingModels` 有值、`models` 不含它（默认行为冻结）。
2. `tests/unit/combo-rate-limit-cooldown.test.js`：`rateLimitKeepFallback=true` 时，可用成员全失败后仍会尝试冷却成员一次，且 trace `outcome==="last_resort"`。
3. 回归：`rateLimitKeepFallback=false` 时该组合的日志行与今天一致（用 `formatTrace` 快照断言）。

### 风险与回退

- 风险：`last_resort` 打开会向「明确 429」的供应商再发一次请求，可能加剧 abuse 判定。因此默认关闭，并在面板文案写清代价；Google 伪 429（`chat.js:643-665`）应显式排除在 last_resort 之外。
- 回退：默认关闭即无行为变化；需要完全回退时 revert 该 commit。

---

## R-06（P1）probe 预算超时被记成 transport 故障，拖黑健康成员

### 根因

- probe 预算到点用 `AbortController.abort(new Error("fetch connect timeout"))`：`open-sse/executors/base.js:187-190`。**abort reason 是一个普通 `Error`，name 不是 `AbortError`**，于是 `base.js:219` 的 `isConnectTimeout` 判定为 false，`:222` 的「客户端断开」分支也不会命中。
- 异常一路抛到 `open-sse/handlers/chatCore.js:468-498`：`:482` 判 `error.name === "AbortError"` 不成立 → 走 `:497` 返回 502，并带上 `transport: comboProbe && error.name !== "AbortError"` → **true**。
- `combo.js:538-547` 读到 `isTransportFault(result)` 为真 → `recordTransportFailure(comboName, modelStr)` → 该成员被判定 transport 死亡、后置并冷却。
- 但真实原因是「这个成员 prefill 慢，12s 预算（`open-sse/config/runtimeConfig.js:82`、`:94` 的 `COMBO_PROBE_MS_PER_KB`）不够」，不是「连接不上」。慢模型被当成死模型，且 `combo.js:495` 的日志会写 `transport-dead`，误导排障。

### 最小改法（全部在 `open-sse/` **既有白名单外**，需按根 `AGENTS.md` 流程审批；若审批不过，退化方案见 3）

1. **让预算超时自带类型。** `base.js:189` 改成 `connectCtrl.abort(Object.assign(new Error("fetch connect timeout"), { code: "ETIMEDOUT", budgetTimeout: true }))`，并在 `:216-234` 的 catch 里保留该标记（`error.budgetTimeout === true`）。
2. **在 chatCore 区分三种失败。** `chatCore.js:482` 之前加一个分支：`error.budgetTimeout === true` → `createErrorResult(HTTP_STATUS.GATEWAY_TIMEOUT, errMsg, null, null, { transport: false, budgetTimeout: true })`（具体常量按 `runtimeConfig.js` 里已有的 504 常量取名）。这样 `combo.js:539` 的 `!isTransportFault(result)` 会走 `recordTransportSuccess`，不会误记。
3. **退化方案（不改 open-sse，纯 `src/sse`）**：在 `combo.js` 侧判据里排除「502 且 message 匹配 `connect timeout`」，即 `combo.js:539` 的 `!isTransportFault(result)` 改为 `result.transport === true && !/connect timeout/i.test(String(result.error || ""))`。缺点是按文本匹配、脆弱，只作为过渡。

同时把 `COMBO_PROBE_MS_PER_KB`（`runtimeConfig.js:94`，默认 100ms/KB）与 `COMBO_PROBE_TIMEOUT_MS`（默认 12000）的默认值在文档里写清，避免又用「调大预算」当修复。

### 涉及文件:行号

- `open-sse/executors/base.js:187-190`、`:216-234`
- `open-sse/handlers/chatCore.js:439-452`、`:468-498`
- `open-sse/services/combo.js:532-547`
- `open-sse/config/runtimeConfig.js:77-94`（只读参考）

### 需要补的测试

1. `tests/unit/combo-probe-parity.test.js` / `combo-transport-budget.test.js`：新增「预算超时后 `result.transport === false`」与「combo 不记录 transport 失败」两条。
2. `tests/unit/optimizer-routing-fallback.test.js` 无关，不要塞进去。
3. 一条端到端（mock executor 抛 `budgetTimeout` Error）：`handleComboChat` 不应调用 `recordTransportFailure`。

### 风险与回退

- 风险：把超时从「transport」改成「504」会让组合在慢上游上更容易串行试下一个成员（本来也是这个目的），但会让 `comboTransportBreaker` 少记一类真实死亡；用 `budgetTimeout` 单独打日志补偿可观测性。
- 回退：`git revert`；退化方案 3 可独立 revert，不影响 1/2。

---

## P2（R-07 ~ R-19）

### 先修哪两条

| 序 | 条目 | 为什么先修 | 成本 |
| --- | --- | --- | --- |
| 1 | **R-08** 409/502 并发上限在组合层不记冷却（`combo.js:643-646` 注释与实现不一致） | 直接影响并发场景可用性：上游 `991210/991502`（`auth.js:1018-1019` 已定义正则）在账号层记了，组合层注释说记了、代码只判 `429`，于是同一供应商的并发上限不会被组合层累加，成员会在窗口内被反复撞。修法只需把 `:646` 的条件扩成 `result.status === 429 || PROVIDER_COOLDOWN_SIGNAL_PATTERN.test(errorText)`，复用 `auth.js:1018` 的正则。 | 极小（1 行条件 + 用例） |
| 2 | **R-16** 保存组合不清除该组合成员的供应商冷却（`src/app/api/combos/[id]/route.js:49-53` 只 `resetComboRotation`） | 用户改组合（替换成员、调整顺序、删掉限流供应商）后，旧冷却仍生效，表现为「改了配置还是不生效」。修法：在 PUT/DELETE 里对旧成员的 provider 调 `clearProviderRateLimit(provider)`（`modelRateLimitCooldown.js:360-371`），并记一行日志。 | 小（2 处调用 + 用例） |

剩下 11 条按「可观测性 → 死代码 → 结构重复」排进 backlog：

| 编号 | 问题 | 位置 | 处置 |
| --- | --- | --- | --- |
| R-07 | fusion 路径不 `finishTrace`，trace 一直 `open` 到 10min TTL，`getRecentTraces` 显示「未完成」 | `chat.js:185-204`、`:368-386`；`prefilterTrace.js:12-13` | backlog（补一次 `finishTrace(..., {outcome:"fusion_served"})`） |
| R-09 | `chat.js` 三份同构「optimizeCandidates + 全冷却快速失败」块 | `chat.js:162-183`、`:286-297`、`:353-366` | backlog（抽 `applyCandidatesPolicy()`；先冻结行为再用快照测试保护） |
| R-10 | `snapshot.traffic` 恒为 `{}`，`trafficMap`/`healthPenalty` 永不生效 | `optimizerRuntime.js:66`、`:269`；`optimizerPolicy.js:235-237` | backlog（要么接 `usageDb` 填数据，要么删掉评分项，二选一，不要留半截） |
| R-11 | `earliestRateLimitRetryAt` 无生产消费方 | `optimizerRuntime.js:197`（仅 `tests/unit/optimizer-runtime-restart.test.js:87` 读） | backlog（删，或接到 `unavailableResponse` 的 Retry-After） |
| R-12 | `applyOptimizerPolicy` 返回 `fallback` 与 `models` 恒同值 | `optimizerPolicy.js:253`、`:284`、`:398` | backlog（删 `fallback`，同步改 `tests/unit/optimizer-routing.test.js:44`、`optimizer-actions.test.js:97`） |
| R-13 | 「后置」有两套实现：`deferOptimizerModels` 与 `reorderByCapabilities(deferred)` | `combo.js:89-97`、`:116-123`、`:464` | backlog（合并为一处，注意 `combo.js:470-472` 调用点顺序） |
| R-14 | 组合循环里每个成员都跑一次 `inspectModelRateLimits([modelStr])`（内部重新 parseModel） | `combo.js:515-523` | backlog（一次算全量，循环内查表；与 R-02 同 PR 做最省事） |
| R-15 | `buildRateLimitCoolingResponse` 恒返回 429，即使触发信号是 409/502 | `modelRateLimitCooldown.js:374-404`（`:386`、`:398`） | backlog（`status` 由最早冷却记录的 `lastStatus` 决定） |
| R-17 | 供应商冷却只匹配 `errorText`，不解析错误 body，body 里的 `991210` 漏记 | `auth.js:1032` | backlog（需先确认 `result.error` 是否已含 body，属「需要验证」） |
| R-18 | `MAX_PREFILTER_TRACES=50` 环形缓冲，高并发下正在跑的 trace 可能被挤出，摘要显示「未完成」 | `prefilterTrace.js:10`、`:72-75` | backlog（未结束的 trace 不参与淘汰，或提到 200） |
| R-19 | `normalizeRateLimitProvider()` 对无斜杠串走供应商别名解析，`clearProviderRateLimit("gpt-4o")` 会把模型名当供应商键、删不到真记录 | `modelRateLimitCooldown.js:32-41`、`:360-371` | backlog（清除接口要求传入带 `/` 的完整 id 或 provider，并在面板侧校验） |

---

## 分期执行表（建议排期顺序）

| 阶段 | commit 主题 | 覆盖 | 验收 |
| --- | --- | --- | --- |
| 1 | `fix(optimizer): 账号级429不再升级为供应商级剔除` | R-01 | **已完成**（`006dedf`）：新增 3 组用例绿；`npm run check:open-sse` PASS |
| 2 | `fix(optimizer): 统一冷却默认值并暴露开关` | R-02（含 R-14 顺带） | **已完成**（`387611f`）：默认值一致性用例绿；面板可读可写（R-14 未含） |
| 3 | `fix(combo): 决策失败/超时也记账` | R-03 | 假时钟用例绿；账本 +1 不重复 |
| 4 | `chore(optimizer): 删除未使用的 optimizerRisks` | R-04（方案 B） | 无行为变化；payload 参数数断言绿 |
| 5 | `feat(combo): 冷却成员显式记录并可选择性兜底` | R-05 | 默认路径快照不变 |
| 6 | `fix(combo): probe 预算超时不算 transport 故障` | R-06（如需改 open-sse，先走白名单书面方案） | 预算超时用例绿 |
| 7 | `fix(combo): 409/502 并发信号入冷却 + 保存组合清除冷却` | R-08、R-16 | 两条用例绿 |

每阶段独立可 revert；阶段 1/2 建议同一发布窗口，避免「默认值改了但 UI 还没有」的中间态。
