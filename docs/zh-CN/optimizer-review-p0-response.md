# 10Router 智能路由与模型工具评审回应（P0 修复 / P1 对账 / P2 待办）

> 评审输入：外部《评审意见：10Router 智能路由与模型工具》（P0-1..P0-8、P1-1..P1-12、P2-1..P2-22、文档缺口 14 项）。
> 对账基线：`local/optimizer-remove-teleagent-v1.8.8` @ `2933d76726aad57fe6590c6504002328fac63ce8`（2026-12-19 16:25 +0800，当前最新 `local/*`）。
> 修复分支：`fix/optimizer-review-p0`（从上述基线切出，未动 `main`，未创建 `trae/*`，未 merge/cherry-pick 上游）。
> 判定口径：**确认**（代码确实有问题）/ **部分确认**（方向对但描述或范围有偏差）/ **不成立**（当前代码已正确或文档误读）。

## 0. 基线与提交

| 项 | 值 |
|---|---|
| 基线分支 | `local/optimizer-remove-teleagent-v1.8.8` |
| 基线哈希 | `2933d76726aad57fe6590c6504002328fac63ce8` |
| 修复分支 | `fix/optimizer-review-p0` |
| 提交序列 | `e0e9bdbc` P0-1 → `35fcbd76` P0-2 → `f7d0760e` P0-3 → `51b1fcf4` P0-6 → `b04909b0` P0-7 → `89877b1a` P0-8 |

P0-4 与 P0-5 经代码核对**不成立**，未产生代码提交；结论与证据见下表。

## 1. P0 逐条结论

### P0-1 `busynessTooltip` 运算符优先级 — 确认（已修 `e0e9bdbc`）

- 位置：[ModelToolsClient.js](file:///workspace/10router-f67p9nzt/src/app/(dashboard)/dashboard/model-tools/ModelToolsClient.js#L149-L165)
- 原代码：`Math.floor((Number(busyness.coolingUntil) || 0 - Date.now()) / 1000)`。
  `||` 优先级低于 `-`，等价于 `Number(coolingUntil) || (0 - Date.now())`；有效 epoch 毫秒时返回 `coolingUntil` 本身。
- 影响：`remainingSec` 变成巨大 epoch 秒数，`>= 3600` 恒真，tooltip 显示「472222h 22m left」这类荒谬文本。
- 修复：改为 `((Number(busyness.coolingUntil) || 0) - Date.now())`，并命名导出 `busynessTooltip` 供单测。
- 测试：`tests/unit/model-tools-busyness-tooltip.test.js`（`now + 90s` → 断言 `1m 30s left`；到期/缺失 → `0m 0s left`）。

### P0-2 `restoreBlockingRuleCooldowns` 重复调用 + TTL 误用 — 确认（已修 `35fcbd76`）

- 位置：[optimizerRuntime.js](file:///workspace/10router-f67p9nzt/src/sse/services/optimizerRuntime.js#L115-L180)
- 原代码：每次 `refreshOptimizerRuntime` 的 `then` 都调用 `restoreBlockingRuleCooldowns`，且 `ruleBlockRemainingMs` 用 `ttlMs/maxTtlMs` 推算剩余时长。
- 影响：
  1. `restoreProviderCooldown` 取 `max(新窗口, 旧窗口)`，周期刷新会把 `expiresAt` 反复往后推，冷却可能永不结束；
  2. TTL 不是冷却时长：`transport` 规则 TTL 1h / 冷却 300s，`short_rate_limit` TTL 15m / 冷却 15m，`quota_exhausted` TTL 24h / 冷却 24h，恢复后会把短冷却放大。
- 修复：
  - `isStartupRefresh = !state.snapshot.loadedAt`，只在启动后首次刷新恢复一次（`L163/L179`）；
  - 删除 `ruleBlockRemainingMs`，恢复只读规则 `cooldownUntil` 绝对时间（`L121-L139`）；
  - 规则命中产生冷却后由 `handleRuleEngineOutcome` 回写 `cooldownUntil`（[ruleEngine.js](file:///workspace/10router-f67p9nzt/src/lib/optimizer/ruleEngine.js#L245-L248)），仓储新增 `setRuleCooldownUntil`（[ruleRepository.js](file:///workspace/10router-f67p9nzt/src/lib/optimizer/ruleRepository.js#L475-L486)）；
  - 历史规则没有 `cooldownUntil` 时跳过，不用 TTL 兜底；顺带补 `!rule.provider` 保护（评审 P2-16）。
- 测试：[optimizer-review-cooldown-restore.test.js](file:///workspace/10router-f67p9nzt/tests/unit/optimizer-review-cooldown-restore.test.js)
  覆盖「只按 cooldownUntil 恢复 / 无字段跳过 / 已到期跳过 / 周期刷新不重复恢复 / 命中回写」。

### P0-3 `siblingProviders` 对 transport/server_error 也保留候选 — 确认（已修 `f7d0760e`）

- 位置：[optimizerRuntime.js](file:///workspace/10router-f67p9nzt/src/sse/services/optimizerRuntime.js#L317-L322)、[L401](file:///workspace/10router-f67p9nzt/src/sse/services/optimizerRuntime.js#L399-L404)
- 原代码：`siblingProviders = coolingProviders.filter(hasUsableSiblingAccount)`，对账号级 429 与供应商级 transport/server_error 一视同仁。
- 影响：502 / `ECONNRESET` 供应商只要还有第二个账号就继续被请求，故障放大。
- 冷却记录的实际字段：`recordRuleCooldown` / `recordModelRateLimit` 写入 `lastCategory`、`lastScope`（provider|model）与 `source`；`inspectModelRateLimits` 会把这些字段透出到 `inspection.cooling`。
- 修复：新增 `ACCOUNT_SCOPED_COOLDOWN_CATEGORIES`（短限流/额度/账号停用/鉴权/凭据）与 `isAccountScopedCooldown`；只有账号级类别且 `hasUsableSiblingAccount` 为真才保留候选。`transport`、`server_error`、`unknown`、`model_missing` 等一律进 `prunedProviders`。裸 429 无 `category`（`lastCategory` 为空）按账号级处理。
- 测试：[optimizer-sibling-scope.test.js](file:///workspace/10router-f67p9nzt/tests/unit/optimizer-sibling-scope.test.js)
  transport / server_error 整组剔除；`short_rate_limit` 与裸 429 保留兄弟账号。

### P0-4 `listActiveErrorRules` 是否过滤 pending_review — 不成立（无需改代码）

- 位置：[ruleRepository.js](file:///workspace/10router-f67p9nzt/src/lib/optimizer/ruleRepository.js#L464-L471)
- 实际 WHERE：`matchType = 'error_signature' AND status IN ('active','decaying') ORDER BY updatedAt DESC`。
- 结论：`pending_review` 不会进入请求路径；`decaying` 会进入（评审 P1-4 的担心同样不成立）。
- 已有测试：`tests/unit/optimizer-rule-repository.test.js:105-124` 已断言 `exclude` 默认 `pending_review` 且不出现在 `listActiveErrorRules`；`decaying` 仍返回见同文件 `:204-233`。
- 处理：不改语义；本文件把查询条件写清，供后续评审直接核对。

### P0-5 `state.cooldownConfigs` 未赋值 — 不成立（无需改代码）

- 位置：[optimizerRuntime.js](file:///workspace/10router-f67p9nzt/src/sse/services/optimizerRuntime.js#L173-L177) 与 [L605](file:///workspace/10router-f67p9nzt/src/sse/services/optimizerRuntime.js#L605)
- 实际代码：`const cooldownConfigs = await cooldownPolicy.listCooldownConfigs().catch(() => ({}));` 后紧接着 `state.cooldownConfigs = cooldownConfigs || {};`；`buildRuleEngineRuntime` 从 `state.cooldownConfigs || {}` 注入。
- 结论：评审引用的文档片段与当前代码不一致，配置覆盖能生效。`getCooldownConfig` / `setCooldownConfig` 读写测试见 `tests/unit/optimizer-rule-repository.test.js:61-77`。
- 处理：不改代码；建议后续补一份「配置覆盖 → 引擎决策」的集成测试（列入待办）。

### P0-6 局部 catch 返回空数组清空规则 — 确认（已修 `51b1fcf4`）

- 位置：[optimizerRuntime.js](file:///workspace/10router-f67p9nzt/src/sse/services/optimizerRuntime.js#L163-L177)
- 原代码：`(await ruleRepo.listActiveErrorRules().catch(() => [])).filter(...)`，查询异常时新快照 `errorRules = []`，旧规则被清空。
- 影响：DB 锁/抖动时请求路径不再命中任何错误规则，违反「catch 不清除旧快照」的 fail-open 原则。
- 修复：查询失败时沿用 `state.snapshot.errorRules` 旧数组，仅成功且确实无规则时才清空；过期规则仍逐条过滤。
- 测试：[optimizer-runtime-rule-query-failure.test.js](file:///workspace/10router-f67p9nzt/tests/unit/optimizer-runtime-rule-query-failure.test.js)（失败保留旧规则 / 成功替换新规则）。

### P0-7 签名归一化破坏模型版本数字 — 确认（已修 `b04909b0`）

- 位置：[errorSignature.js](file:///workspace/10router-f67p9nzt/open-sse/services/errorSignature.js#L55-L112)
- 原代码：`normalizeErrorText` 末尾 `value.replace(/\b\d+\b/g, "<n>")`，`gpt-4 → gpt-<n>`、`claude-3-opus → claude-<n>-opus`；签名键为 `provider|status|normalizedText`。
- 影响：`gpt-4 not found` 与 `gpt-5 not found` 得到同一签名，规则命中后无法区分模型；未知签名队列也会把不同模型合并。
- 修复：归一化前把**候选集中带数字的模型段**替换成不含数字的占位符（`protectModelTokens`），变量归一化后还原；候选按长度降序保护。`normalizeErrorSignature` 把 `input.candidates` 传给 `normalizeErrorText`。未提供候选集时保持旧行为。
- 测试：`tests/unit/optimizer-rule-engine.test.js` 新增 `gpt-4`/`gpt-5`/`claude-3-opus` 签名不碰撞用例，并锁定「无候选集仍归一为 `<n>`」。

### P0-8 `bodyContains` 只匹配归一化文本 — 确认（已修 `89877b1a`）

- 位置：[ruleMatcher.js](file:///workspace/10router-f67p9nzt/open-sse/services/ruleMatcher.js#L23-L31)
- 原代码：`lowerText(event)` 取 `normalizedText ?? rawText ?? rawLine`，`event` 通常带 `normalizedText`，于是 `2m 47s`、`429`、UUID 等关键词永远不命中。
- 修复：`lowerText` 同时拼接 `normalizedText`、`rawText`、`rawLine`，任一命中即可；`normalizeErrorSignature` 返回值新增 `rawText` 字段供匹配回退。
- 测试：`tests/unit/optimizer-rule-engine.test.js` 新增数字、时长、UUID 三类关键词用例，并保留「两个文本都不含则仍不命中」。

### P0 结论汇总

| 项 | 结论 | 关键位置 | 修复提交 |
|---|---|---|---|
| P0-1 | 确认 | `ModelToolsClient.js:149,155` | `e0e9bdbc` |
| P0-2 | 确认 | `optimizerRuntime.js:121-139,163-179`；`ruleEngine.js:245`；`ruleRepository.js:475` | `35fcbd76` |
| P0-3 | 确认 | `optimizerRuntime.js:317-322,401` | `f7d0760e` |
| P0-4 | 不成立 | `ruleRepository.js:464-468` | — |
| P0-5 | 不成立 | `optimizerRuntime.js:176,605` | — |
| P0-6 | 确认 | `optimizerRuntime.js:163-177` | `51b1fcf4` |
| P0-7 | 确认 | `errorSignature.js:55-112,339` | `b04909b0` |
| P0-8 | 确认 | `ruleMatcher.js:23-31` | `89877b1a` |

## 2. P1 对账（本轮只核对，不修）

| # | 结论 | 代码证据 / 说明 | 排期 |
|---|---|---|---|
| P1-1 `attempt` 来源缺失 | 确认 | `errorRouter.js:171,213` 用 `Number(input.attempt) \|\| 0`；`combo.js` 三处 `evaluateRoutingError`（704/949/1309）都不传 `attempt`，规则引擎路径的指数退避恒为 `baseMs`。429 直连路径另有 `recordModelRateLimit` 的 `consecutive` 退避，不受影响 | 待排期 |
| P1-2 `matched` 语义混淆 | 确认 | `errorRouter.js:245` 仅 `Boolean(rule)`；自动分类时 `matched=false` 但 `decision` 非空（230-240）；`ruleEngine.js:156` 用 `autoClassified` 补判。建议引入 `source` 枚举 | 待排期 |
| P1-3 `recordModelBusy` events 统计 | 不成立 | `modelBusyness.js:187-196` 无条件追加事件，`computeView` 直接按窗口计数（`:138-142`）；`source` 只影响 `probe` 增量（`:181`）。不存在「count1h 永远为 0」，文档表述需修正 | 仅文档 |
| P1-4 `listActiveErrorRules` 不含 decaying | 不成立 | WHERE 为 `status IN ('active','decaying')`（`ruleRepository.js:468`）；衰减后仍返回，见 `optimizer-rule-repository.test.js:221-227` | — |
| P1-5 model ID 数据契约缺失 | 部分确认 | 代码实际统一为 `"provider/model"` 字符串：`splitCandidateModel`（`optimizerRuntime.js:208-215`）、`candidateModelPart`（`errorSignature.js:246-255`）；`candidates` 是字符串数组。缺的是文档契约，不是代码不一致 | 文档待办 |
| P1-6 模型边界负字符集不含 `/` | 确认 | `errorSignature.js:270` 的 `[A-Za-z0-9_.-]` 不含 `/`，`meta-llama/llama-3` 中的 `llama-3` 会命中候选 `llama-3` | 待排期 |
| P1-7 同优先级老规则双重偏见 | 确认 | `ruleMatcher.js:112-117`：`hitCount` 降序后 `createdAt` 升序，新规则永远竞争不过老规则 | 待排期 |
| P1-8 `busyBucket` 沉底过激 | 确认 | `l2Ranking.js:291,311-314`：`busyBucket` 是第一排序键，tier 4 高繁忙会排到 tier 0 正常模型之后 | 待排期 |
| P1-9 `settings` 可能 undefined | 不成立 | `settingsRepo.getSettings()` 始终经过 `mergeWithDefaults`（`settingsRepo.js:505-524`）补齐 `autoOptimizer`；调度器只传 `getSettings().autoOptimizer`（`optimizerScheduler.js:25`） | — |
| P1-10 自动分类缺 transport/server_error | 确认 | `autoClassifyError`（`errorSignature.js:356-412`）无 5xx / ECONNRESET 分支；`auto=null` 且无规则时不写冷却（`errorRouter.js:206-242`） | 待排期 |
| P1-11 `failedOpen` 未单独处理 | 确认 | `errorRouter.js:260` 回传 `failedOpen:true`；`ruleEngine.js:181-217` 只按 `!matched` 入未知队列并触发 AI 解析，未区分引擎故障 | 待排期 |
| P1-12 `onResult` 动态 import | 确认 | `optimizerRuntime.js:626-627` 每次回调 `import("@/lib/optimizer/ruleEngine.js")`；建议运行时初始化时预加载 | 待排期 |

## 3. P2 与文档缺口待办（本轮不展开）

### P2（评审 P2-1..P2-22）

- 可访问性/视觉：P2-1 `BusyDot aria-hidden`、P2-2 命中区域、P2-3 硬编码颜色、P2-4 `aria-label` 覆盖图例。
- 排序/组合解释：P2-5 `sortPenalty*` 消费点、P2-6 `cacheAffinity` 来源、P2-7 `rawHealth` 来源、P2-8 `effectiveTier` 公式、P2-9 topK 供应商多样性、P2-10 `body.functions`。
- 错误路由细节：P2-11 `account_disabled` 判据、P2-12 `bodyContains` 子串边界、P2-13 `evaluateRoutingError` 输入契约、P2-14 `status` 数字兼容、P2-15 `refreshPromise` 并发覆盖、P2-17 `cooldown_expired` 场景。
- 文档/可观测：P2-18 AI 缓存语义、P2-19 `scopeConfidence` 日志位置、P2-20 回放日志 schema、P2-21 出队阈值校准、P2-22 `authorized` 语义。

### 文档缺口（评审 §4 的 14 项）

| # | 缺口 | 当前可确认的事实 | 状态 |
|---|---|---|---|
| 1 | `AUTO_OVERRIDE_CATEGORIES` | `account_disabled/quota_exhausted/no_credentials/queue/model_missing/transient_not_found`（`errorRouter.js:87`） | 待写入文档 |
| 2 | `PERSISTENT_400_CATEGORIES` | `account_disabled/quota_exhausted/no_credentials/model_missing`（`errorRouter.js:90`） | 待写入文档 |
| 3 | `BLOCKING_RULE_ACTIONS` | `cooldown/avoid/exclude/excludeall/pause`（`optimizerRuntime.js:117`；引擎侧同集合 `errorRouter.js:83`，大小写差异已由 `toLowerCase` 兼容） | 待写入文档 |
| 4 | `accountLockMs` 抽取 | 只读 `body.accountLockMs/account_lock_ms/lock_ms`（`errorSignature.js:227-237`） | 待补来源 |
| 5 | `SIGNATURE_MAX_LENGTH` | `200`（`errorSignature.js:5`） | 待写入文档 |
| 6 | `matchTemplate` 模板列表 | `ruleTemplates.js` 硬编码，需单独整理 | 待办 |
| 7 | AI 归纳触发机制 | `realtimeRuleParser.triggerRealtimeParse` 由未命中回调异步触发（`ruleEngine.js:195-217`） | 待办 |
| 8 | `recordModelBusy` events 条件 | 无条件记录；`source` 只影响 probe 增量（见 P1-3） | 待写入文档 |
| 9 | `resolveCooldownConfig` 查找顺序 | `rule.provider\|category` → `normalized.provider\|category` → 类别默认（`errorRouter.js:96-109`） | 待写入文档 |
| 10 | `rule` 完整 schema | `src/lib/db/schema.js:197-278` | 待办 |
| 11 | `decision` 完整 schema | `action/category/ruleId/reason/confidence/cooldownMs/scope/model/autoClassified`（`errorRouter.js:164-240`） | 待写入文档 |
| 12 | `evaluateRoutingError` 输入契约 | 必填 `provider/status/model`；推荐 `candidates/rawText/body/headers/nowMs/attempt` | 待写入文档 |
| 13 | `candidates` 结构 | 字符串数组（`provider/model`） | 待写入文档 |
| 14 | model ID 格式 | `"provider/model"` 字符串，供应商别名经 `canonicalProviderId`/`normalizeRateLimitProvider` 归一 | 待写入文档 |

## 4. 测试与门禁

### 定向测试（当前分支 vs 基线）

命令：

```bash
cd tests
npx vitest run --reporter=dot unit/optimizer-*.test.js unit/model-tools-*.test.js \
  unit/model-scope-cooldown.test.js unit/combo-rate-limit-cooldown.test.js
```

| 环境 | 文件 | 用例 | 通过 | 失败 |
|---|---|---|---|---|
| 基线 `2933d767`（不含新增测试） | 48 | 378 | 370 | 8 |
| 修复分支 | 51 | 390 | 382 | 8 |

失败文件两边完全一致，均为既有基线红，不是本次引入：

- `optimizer-i18n-literals.test.js`（2）
- `optimizer-panel.test.js`（5）
- `optimizer-rule-repository.test.js > 归档后 7 天内禁止同 ruleKey 重新生成`（1；`archiveRule` 用 `ttl` 豁免 reason，和本次改动无关）

新增 12 个用例全部通过（P0-1 2 个、P0-2 3 个、P0-3 4 个、P0-6 2 个、P0-7 1 个、P0-8 1 个）。

补充冷却集成测试：

```bash
npx vitest run --reporter=dot unit/provider-rate-limit-http.integration.test.js \
  unit/connection-cooldown.test.js unit/provider-cooldown-from-account-lock.test.js
```

当前与基线均为 35 用例、34 通过、1 失败（同一既有集成用例），无新增失败。

### 边界与 lint

- `npm run check:open-sse` → **PASS**：`open-sse/` 仅白名单内 13 个文件差异（含本次 `errorSignature.js`、`ruleMatcher.js`），无越界。
- `npx eslint` 对本次改动的 11 个源/测试文件 → 0 错误。

## 5. 给下一位评审的阅读顺序

1. 先看 P0-2/P0-6 同一函数：`refreshOptimizerRuntime` 现在区分「启动首次刷新」与「周期刷新」，且规则查询失败不再清空快照。
2. 再看 P0-3：`isAccountScopedCooldown` 依赖冷却记录的 `lastCategory`；如果后续给 `recordRuleCooldown` 增加显式 `reason/scopeKind`，这里应改为读显式字段，而不是继续猜 category。
3. P0-7 的保护只在调用方传入 `candidates` 时生效；`combo.js` 的三处 `evaluateRoutingError` 已传 `candidates`，`evaluateErrorEvent` 若被新调用方使用需自行传。
4. P0-8 让 `bodyContains` 同时匹配原始文本；如果后续要限制敏感信息，应在写入规则时校验关键词，而不是退回只匹配归一化文本。
5. P1 表中「不成立」的三项（P1-3/P1-4/P1-9）已给出代码位置，可直接复核，不需要再跑测试。
