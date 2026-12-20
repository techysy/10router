# 10Router 智能路由与模型工具评审回应（P0 修复 / P1 对账 / P2 待办）

> 评审输入：外部《评审意见：10Router 智能路由与模型工具》（P0-1..P0-8、P1-1..P1-12、P2-1..P2-22、文档缺口 14 项），以及第二轮、第三轮补充评审。
> 对账基线：`local/optimizer-remove-teleagent-v1.8.8` @ `2933d76726aad57fe6590c6504002328fac63ce8`（2026-12-19 16:25 +0800，当前最新 `local/*`）。
> 修复分支：`fix/optimizer-review-p0`（从上述基线切出，未动 `main`，未创建 `trae/*`，未 merge/cherry-pick 上游）。
> 判定口径：**确认**（代码确实有问题）/ **部分确认**（方向对但描述或范围有偏差）/ **不成立**（当前代码已正确或文档误读）。

## 0. 基线与提交

| 项 | 值 |
|---|---|
| 基线分支 | `local/optimizer-remove-teleagent-v1.8.8` |
| 基线哈希 | `2933d76726aad57fe6590c6504002328fac63ce8` |
| 修复分支 | `fix/optimizer-review-p0` |
| 提交序列（首轮） | `e0e9bdbc` P0-1 → `35fcbd76` P0-2 → `f7d0760e` P0-3 → `51b1fcf4` P0-6 → `b04909b0` P0-7 → `89877b1a` P0-8 |
| 提交序列（第二轮） | `78063d84` 风险 1（P0-2×P0-6）→ `603c45b5` 风险 3（P0-7 兜底 + P1-6）→ `f291ede0` 风险 2（scopeKind）→ `acf9c892` P1-1 → `02ed1f69` P1-10 |
| 提交序列（第三轮确认） | `fc04aa4c` 确认 1（冷却作用域分流）→ `88eb30d9` 确认 2（lastScopeKind）→ `33b26d0e` 确认 3（同窗口不累加）→ `4d7cd187` 第三轮确认文档 |
| 提交序列（第四轮确认） | `d5949a23` 契约 2 回归测试 → `ed8f95b2` 作用域告警去重 → `66a3ffa8` 文档对账 |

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
- 修复（首轮 `35fcbd76`，第二轮风险 1 调整为 `78063d84`）：
  - 删除 `ruleBlockRemainingMs`，恢复只读规则 `cooldownUntil` 绝对时间；
  - `state.startupRestoreDone` 只在 `listActiveErrorRules` 成功时置 true；查询失败不恢复、不置位；
  - 每次成功刷新做幂等增量恢复：仅当规则 `cooldownUntil` 晚于当前冷却表 `expiresAt` 时写入，连续刷新不延长；
  - 规则命中产生冷却后由 `handleRuleEngineOutcome` 回写 `cooldownUntil`（[ruleEngine.js](file:///workspace/10router-f67p9nzt/src/lib/optimizer/ruleEngine.js#L245-L248)），仓储新增 `setRuleCooldownUntil`（[ruleRepository.js](file:///workspace/10router-f67p9nzt/src/lib/optimizer/ruleRepository.js#L475-L486)）；
  - 历史规则没有 `cooldownUntil` 时跳过，不用 TTL 兜底；顺带补 `!rule.provider` 保护（评审 P2-16）。
- 测试：[optimizer-review-cooldown-restore.test.js](file:///workspace/10router-f67p9nzt/tests/unit/optimizer-review-cooldown-restore.test.js)、[optimizer-review-startup-restore-gate.test.js](file:///workspace/10router-f67p9nzt/tests/unit/optimizer-review-startup-restore-gate.test.js)
  覆盖「只按 cooldownUntil 恢复 / 无字段跳过 / 已到期跳过 / 连续刷新不延长 / 运行中新增可恢复 / 查询失败不恢复 / 命中回写」。

### P0-3 `siblingProviders` 对 transport/server_error 也保留候选 — 确认（已修 `f7d0760e`）

- 位置：[optimizerRuntime.js](file:///workspace/10router-f67p9nzt/src/sse/services/optimizerRuntime.js#L317-L322)、[L401](file:///workspace/10router-f67p9nzt/src/sse/services/optimizerRuntime.js#L399-L404)
- 原代码：`siblingProviders = coolingProviders.filter(hasUsableSiblingAccount)`，对账号级 429 与供应商级 transport/server_error 一视同仁。
- 影响：502 / `ECONNRESET` 供应商只要还有第二个账号就继续被请求，故障放大。
- 冷却记录的实际字段：`recordRuleCooldown` / `recordModelRateLimit` 写入 `lastCategory`、`lastScope`（provider|model）与 `source`；`inspectModelRateLimits` 会把这些字段透出到 `inspection.cooling`。
- 修复（首轮 `f7d0760e`，第二轮风险 2 升级为显式作用域 `f291ede0`）：新增 `ACCOUNT_SCOPED_ERROR_CATEGORIES` 与 `isAccountScopedCooldown`；冷却记录写入 `lastScopeKind`（account/provider），判断时优先读它，`lastCategory` 只作旧记录 fallback。只有账号级冷却且 `hasUsableSiblingAccount` 为真才保留候选；`transport`、`server_error`、`unknown`、`model_missing` 等一律进 `prunedProviders`。裸 429 无 category 仍按账号级处理。provider 级冷却却带账号级类别时输出 `COOLDOWN_SCOPE_MISMATCH` 告警。
- 测试：[optimizer-sibling-scope.test.js](file:///workspace/10router-f67p9nzt/tests/unit/optimizer-sibling-scope.test.js)
  transport / server_error 整组剔除；`short_rate_limit` 与裸 429 保留兄弟账号；显式 provider/account 两个方向各一例。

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
- 修复（首轮 `b04909b0`，第二轮补兜底 `603c45b5`）：归一化前把候选集中带数字的模型段替换成不含数字的占位符（`protectModelTokens`），变量归一化后还原；`normalizeErrorSignature` 优先用 `input.candidates`，为空时用 `input.model` 单元素兜底，仍为空才保持旧行为。模型边界包含 `/`，完整候选 ID 与模型段分别匹配。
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
| P1-1 `attempt` 来源缺失 | 确认 → **已修** | `recordRuleCooldown` 现记录 `consecutiveFails`，`getProviderConsecutiveFails` 供 `errorRouter` 计算 attempt；显式 `input.attempt` 仍优先。quota 60→120→240s、transport 15→30→60s 已测（`acf9c892`） | 已闭环 |
| P1-2 `matched` 语义混淆 | 确认 → **已修（P1 分支）** | `decision.source` 取值 rule/auto，结果级补充 none/failed_open；`matched` 与 `autoClassified` 保留兼容；`ruleEngine` 补判改用 source（见 §8） | 已闭环 |
| P1-3 `recordModelBusy` events 统计 | 不成立 | `modelBusyness.js:187-196` 无条件追加事件（transport / server_error / 限流都进 events），`computeView` 直接按窗口计数（`:138-142`）；`source` 只影响 `probe` 增量（`:181`）。不存在「count1h 永远为 0」，文档表述已在本轮修正 | 仅文档 |
| P1-4 `listActiveErrorRules` 不含 decaying | 不成立 | WHERE 为 `status IN ('active','decaying')`（`ruleRepository.js:468`）；衰减后仍返回，见 `optimizer-rule-repository.test.js:221-227` | — |
| P1-5 model ID 数据契约缺失 | 部分确认 | 代码实际统一为 `"provider/model"` 字符串：`splitCandidateModel`（`optimizerRuntime.js:208-215`）、`candidateModelPart`（`errorSignature.js:246-255`）；`candidates` 是字符串数组。缺的是文档契约，不是代码不一致 | 文档待办 |
| P1-6 模型边界负字符集不含 `/` | 确认 → **已修** | 边界负字符集补 `/`，候选 `llama-3` 不再命中 `meta-llama/llama-3` 的子串；完整候选 ID 仍优先命中（`603c45b5`） | 已闭环 |
| P1-7 同优先级老规则双重偏见 | 确认 | `ruleMatcher.js:112-117`：`hitCount` 降序后 `createdAt` 升序，新规则永远竞争不过老规则 | 待排期 |
| P1-8 `busyBucket` 沉底过激 | 确认 → **已修（busyness 边界分支）** | L2 排序改为能力档位优先；繁忙桶只在同档分差 ≤ `0.02` 时做 tie-breaker，不再把 tier 4 高繁忙排到 tier 0 之后。健康惩罚比例同步从 0.8 收窄到 0.3，避免同档内过度降权。`chat.js` 的高繁忙剔除增加能力校验：稳定候选不覆盖 vision/pdf/audioInput/videoInput/tools 时保留能力必需的高繁忙候选。详见 §9 | 已闭环 |
| P1-9 `settings` 可能 undefined | 不成立 | `settingsRepo.getSettings()` 始终经过 `mergeWithDefaults`（`settingsRepo.js:505-524`）补齐 `autoOptimizer`；调度器只传 `getSettings().autoOptimizer`（`optimizerScheduler.js:25`） | — |
| P1-10 自动分类缺 transport/server_error | 确认 → **已修** | `autoClassifyError` 新增 transport（ECONNRESET/ECONNREFUSED/ETIMEDOUT/socket hang up 等）与 `status >= 500` 的 server_error；模板未覆盖时也会写冷却（`02ed1f69`） | 已闭环 |
| P1-11 `failedOpen` 未单独处理 | 确认 → **已修（P1 分支）** | `handleRuleEngineOutcome` 的未命中分支增加 `failedOpen` 守卫，不再写未知签名、不再触发实时 AI 解析（见 §8） | 已闭环 |
| P1-12 `onResult` 动态 import | 确认 | `optimizerRuntime.js:626-627` 每次回调 `import("@/lib/optimizer/ruleEngine.js")`；建议运行时初始化时预加载 | 待排期 |

## 3. P2 与文档缺口待办（本轮不展开）

### P2（评审 P2-1..P2-22）

- 可访问性/视觉：P2-1 `BusyDot aria-hidden`、P2-2 命中区域、P2-3 硬编码颜色、P2-4 `aria-label` 覆盖图例。
- 排序/组合解释：P2-5 `sortPenalty*` 消费点、P2-6 `cacheAffinity` 来源、P2-7 `rawHealth` 来源、P2-8 `effectiveTier` 公式、P2-9 topK 供应商多样性、P2-10 `body.functions`。
- 错误路由细节：P2-11 `account_disabled` 判据、P2-12 `bodyContains` 子串边界（**待办**：改成词边界会影响中文与模型 ID，不做顺手修）、P2-13 `evaluateRoutingError` 输入契约、P2-14 `status` 数字兼容（**已修**，P1 分支单独提交；显式 `status: 0` 是合法状态码，不作通配，通配请省略 `status` 或传空数组）、P2-15 `refreshPromise` 并发覆盖、P2-17 `cooldown_expired` 场景。
- 文档/可观测：P2-18 AI 缓存语义、P2-19 `scopeConfidence` 日志位置、P2-20 回放日志 schema、P2-21 出队阈值校准、P2-22 `authorized` 语义。
- UI 文案：`model-tools.model.busyness.rateLimits1h`（“rate limits in 1h”）与实际统计口径不完全一致；按第二轮评审只列待办，不强行改 UI。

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
| P0 分支（不含 P1 测试） | 58 | 414 | 406 | 8 |
| P1 分支（含 P1 测试） | 59 | 415 | 407 | 8 |

失败文件与用例名两边逐项一致（用例名以 §6.5 为准，若测试改名以最新实际名称为准），均为既有基线红，不是本次引入：

- `optimizer-i18n-literals.test.js`：`literals 相对 v1.8.7 只新增公共文案 key`、`优化器组件通过 translate 引用的静态 key 在 zh-CN 源词典中存在`
- `optimizer-panel.test.js`：`保存设置发出 PATCH 并显示成功反馈`、`没有旧规则时不渲染空策略卡，也没有手动新增入口`、`旧手动策略只读：可停用和删除，随设置整体保存`、`规则卡片展示观察语义与路由命中证据`、`供应商策略卡片默认展开，手动收起后保存刷新不会被重置`
- `optimizer-rule-repository.test.js`：`归档后 7 天内禁止同 ruleKey 重新生成，超过后允许`（1 个；`archiveRule` 用 `ttl` 豁免 reason，与本次改动无关）

第三轮新增 8 个用例：模型级恢复 1、同窗口退避 3、decision.source 2、failed-open 队列 1、status 数字兼容 1；另将原退避序列用例改为按真实重试节奏触发。P0 分支为 58 / 414 / 406 / 8；P1 分支新增 loader 用例后为 59 / 415 / 407 / 8。第四轮新增 1 个规则引擎预加载用例。

补充冷却集成测试：

```bash
npx vitest run --reporter=dot unit/provider-rate-limit-http.integration.test.js \
  unit/connection-cooldown.test.js unit/provider-cooldown-from-account-lock.test.js
```

当前与基线均为 35 用例、34 通过、1 失败（同一既有集成用例），无新增失败。

### 边界与 lint

- `npm run check:open-sse` → **PASS**：白名单共 37 个文件；`open-sse/` 实际差异为 **12 个白名单代码文件 + `AGENTS.md`（豁免）**，共 13 行输出，无越界。12 个代码文件：`optimizerRules.js`、`traeConfig.js`、`traeQuery.js`、`traeToolProtocol.js`、`combo.js`、`errorRouter.js`、`errorSignature.js`、`modelRateLimitCooldown.js`、`optimizerPolicy.js`、`optimizerProviderAliases.js`、`prefilterTrace.js`、`ruleMatcher.js`。
- `npx eslint` 对两轮改动的 14 个源/测试文件 → 0 错误。

## 5. 给下一位评审的阅读顺序

1. 先看 P0-2/P0-6 同一函数：`refreshOptimizerRuntime` 现在以 `startupRestoreDone` 记录「是否成功读取过规则」，查询失败既不置位也不恢复；每次成功刷新做幂等增量恢复，只写比当前冷却表更晚的 `cooldownUntil`。
2. 再看 P0-3：`isAccountScopedCooldown` 优先读 `lastScopeKind`（account/provider），`lastCategory` 只作旧记录 fallback；`provider` 级冷却带账号级类别时会输出 `COOLDOWN_SCOPE_MISMATCH`，便于发现漏传 `scopeKind` 的写入方。
3. P0-7 的保护有两层：调用方传 `candidates` 时保护候选模型段；未传时用 `input.model` 兜底。模型边界包含 `/`，`llama-3` 不会跨段命中 `meta-llama/llama-3`，完整候选 ID 仍可命中。
4. P0-8 让 `bodyContains` 同时匹配原始文本；如果后续要限制敏感信息，应在写入规则时校验关键词，而不是退回只匹配归一化文本。
5. P1 表中原「不成立」的三项（P1-3/P1-4/P1-9）可直接复核，不需要再跑测试；P1-1/P1-6/P1-10 已在第二轮闭环。

## 6. 第二轮评审闭环

### 6.1 风险 1：启动恢复与规则查询失败（P0-2 × P0-6）— 已修 `78063d84`

- 原问题：`loadedAt` 在 `listActiveErrorRules` 的 catch 之后仍无条件赋值，首次查询失败也会被当成「已加载」；启动恢复与规则查询失败处理互相干扰。
- 修复：
  - 新增 `state.startupRestoreDone`，只在规则查询**成功**时置 true；
  - 查询失败：保留旧快照、不恢复、不置 done，下一次刷新重试；
  - 恢复改为幂等增量：每次成功刷新都可恢复，但仅当规则 `cooldownUntil` 晚于当前冷却表 `expiresAt` 时写入；
  - `getProviderCooldownExpiresAt` 提供当前窗口，连续 refresh 不会延长，也不会重复缩短。
- 测试：`optimizer-review-startup-restore-gate.test.js`（首次失败不恢复、第二次成功恢复）；`optimizer-review-cooldown-restore.test.js`（连续 refresh 不延长、运行中新增 cooldownUntil 下次恢复）。

### 6.2 风险 2：显式冷却作用域（P0-3）— 已修 `f291ede0`

- 原问题：`isAccountScopedCooldown` 只能根据 `lastCategory` 猜作用域，写入方无法表达「类别看起来像账号级、但本次应整组剔除」或反之。
- 修复：
  - `open-sse/config/optimizerRules.js` 新增唯一类别集合 `ACCOUNT_SCOPED_ERROR_CATEGORIES`；
  - `recordRuleCooldown` / `recordModelRateLimit` / `restoreProviderCooldown` 记录 `lastScopeKind`；
  - `errorRouter` 按类别映射，`combo` 的 429 与 `auth` 的账号锁显式传 `account`；
  - 判断时 `scopeKind` 优先，`lastCategory` 仅兜底；
  - `lastScope === "provider"` 且类别在账号级集合内时输出 `COOLDOWN_SCOPE_MISMATCH`。
- 测试：`optimizer-sibling-scope.test.js` 两个方向——显式 provider 压过账号类别（假阳性，剔除 + 告警）、显式 account 压过 transport（假阴性，保留兄弟账号）。

### 6.3 风险 3：签名模型版本保护与边界（P0-7 / P1-6）— 已修 `603c45b5`

- 回退链：`candidates` → `input.model` → 旧行为（无候选时不保护）。
- 边界补 `/`，完整候选 ID 与模型段分别匹配；`combo`（`evaluateRoutingError`）与 `evaluateErrorEvent` 两条入口均有回归。
- 测试：`optimizer-rule-engine.test.js`（单模型兜底 gpt-4/gpt-5 签名不同、`meta-llama/llama-3` 边界、两条入口）。

### 6.4 P1-1 / P1-10 提前修复

| 项 | 提交 | 修复要点 | 测试 |
|---|---|---|---|
| P1-1 attempt 缺失 | `acf9c892` | `recordRuleCooldown` 写 `consecutiveFails`，`errorRouter` 未显式传 attempt 时读取；成功恢复清零 | quota 60→120→240s、transport 15→30→60s、显式 attempt 优先、成功清零 |
| P1-10 自动分类缺 transport/server_error | `02ed1f69` | 新增 transport 正则与 `status >= 500`；排在 account/quota/queue 之后 | 直接分类 4 例、`evaluateRoutingError` 无规则兜底 2 例 |

### 6.5 失败用例对比（基线与当前逐项同名）

命令（两边相同）：

```bash
cd tests
npx vitest run --reporter=default unit/optimizer-*.test.js unit/model-tools-*.test.js \
  unit/model-scope-cooldown.test.js unit/combo-rate-limit-cooldown.test.js
```

| 失败文件 | 失败用例 | 基线 | 当前 | 与本次改动关系 |
|---|---|---|---|---|
| `optimizer-i18n-literals.test.js` | `literals 相对 v1.8.7 只新增公共文案 key` | 失败 | 失败 | 词条文件既有缺口 |
| `optimizer-i18n-literals.test.js` | `优化器组件通过 translate 引用的静态 key 在 zh-CN 源词典中存在` | 失败 | 失败 | 同上 |
| `optimizer-panel.test.js` | `保存设置发出 PATCH 并显示成功反馈` | 失败 | 失败 | 面板渲染既有缺口 |
| `optimizer-panel.test.js` | `没有旧规则时不渲染空策略卡，也没有手动新增入口` | 失败 | 失败 | 同上 |
| `optimizer-panel.test.js` | `旧手动策略只读：可停用和删除，随设置整体保存` | 失败 | 失败 | 同上 |
| `optimizer-panel.test.js` | `规则卡片展示观察语义与路由命中证据` | 失败 | 失败 | 同上 |
| `optimizer-panel.test.js` | `供应商策略卡片默认展开，手动收起后保存刷新不会被重置` | 失败 | 失败 | 同上 |
| `optimizer-rule-repository.test.js` | `归档后 7 天内禁止同 ruleKey 重新生成，超过后允许` | 失败 | 失败 | `archiveRule` 使用 `ttl` 豁免 reason，未改动 |

计数说明：8 是三条文件失败数之和（i18n 2 + panel 5 + rule-repository 1），rule-repository 本身只有 1 个失败用例；基线与当前一致。

### 6.6 白名单计数

- 白名单全集：37 个文件（`OPEN_SSE_WHITELIST`，脚本第 34-77 行）。
- 实际差异：12 个白名单代码文件 + `AGENTS.md`（`BOUNDARY_DOC_EXEMPT` 豁免）= 脚本输出 13 行；无白名单外文件。
- 原文档/评审里的“14 个文件”是误记：既不是白名单全集（37），也不是实际差异（13）。本轮没有扩白名单，新增的 `open-sse/` 改动只落在既有条目：`errorRouter.js`、`ruleMatcher.js`、`modelRateLimitCooldown.js`。

### 6.7 第二轮未修项

- UI 文案 `model-tools.model.busyness.rateLimits1h`（“rate limits in 1h”）与实际统计口径不完全一致，但改 UI 会牵动文案与 i18n，本轮按评审要求只列为 P2 待办。
- P1-2/P1-7/P1-8/P1-11/P1-12 与 P2-1..P2-22 仍按首轮表格待排期；本轮未做零风险 P1 顺手修，避免扩大改动面。

## 7. 第三轮评审确认（P0 合并前）

### 7.1 确认 1：模型级冷却恢复被升级为供应商级 — 真 bug，已修 `fc04aa4c`

- 现象：`restoreBlockingRuleCooldowns` 原先直接把每条规则的 `cooldownUntil` 交给 `restoreProviderCooldown`，没有按作用域分流。
- 根因：规则表只有 `cooldownUntil`，没有记录这次冷却是模型级还是供应商级；而实时命中时作用域由错误文本是否点名候选模型决定（`errorRouter.js` 的 `cooldownScope`）。
- 影响：一次只应冷却 `provider/model` 的规则，在进程重启后会把整个供应商写进 provider 级表，`siblingProviders` 也救不回来，供应商被整组剔除。
- 修复：
  - `optimizerActions` 增加 `cooldownScope`、`cooldownModel`；
  - `setRuleCooldownUntil` 同时持久化作用域与目标模型；
  - 新增 `restoreModelCooldown`，只写 `modelUntil`，绝不改 `expiresAt`；
  - 幂等比较对象是 **model 级当前窗口** `previous.modelUntil[modelKey]`；`getProviderCooldownExpiresAt` 只读 `record.expiresAt`，不读 `modelUntil`，因此模型级恢复不会把 provider 整体剔除；
  - 恢复按 `cooldownScope` 分流：provider → provider 表，model → model 表；缺失作用域或缺失目标模型时跳过并输出 `COOLDOWN_SCOPE_UNKNOWN` / `COOLDOWN_MODEL_MISSING`，**不拿供应商级兜底**。
- 测试：`optimizer-review-model-restore.test.js` 断言模型级只影响 model 表、同供应商其他模型仍可用、provider 级行为不变、无作用域历史规则跳过。

### 7.2 确认 2：`COOLDOWN_SCOPE_MISMATCH` 判据字段 — 真笔误，已修 `88eb30d9`

- `lastScope` 的取值是 `provider/model`（冷却粒度）；`lastScopeKind` 才是 `account/provider`（换账号是否有用）。
- 原判断用 `lastScope === "provider"`，会把显式 `account` 的供应商级冷却误报为不一致，同时模型级冷却根本不会进入判断。
- 修复为 `lastScopeKind === "provider"`，与 `isAccountScopedCooldown` 一致；测试断言记录字段名，并验证显式 account 不触发告警。

### 7.3 确认 3：`consecutiveFails` 语义 — 原实现每次命中都累加，已按评审口径调整 `33b26d0e`

- 原实现：`recordRuleCooldown` 每次命中都 `+1`，同窗口内重试/并发重复命中会快速放大退避。
- 评审提出的“冷却过期后重置为 1”确实与指数退避目标冲突：若失败都发生在窗口过期后，attempt 永远是 1。
- 最终语义：
  - 成功恢复清零（沿用 `recordModelRateLimitSuccess`）；
  - **同一冷却窗口内重复命中不累加**（保持原值，至少 1）；
  - **冷却过期后的新失败继续累加**（1 → 2 → 3）。
- 测试：`optimizer-cooldown-backoff-window.test.js` 覆盖同窗口重复（含同毫秒并发重复）、窗口过期累加、成功清零、模型级单独计数；`optimizer-rule-backoff-attempt.test.js` 改为每次冷却结束后再触发下一次失败，符合真实重试节奏。

### 7.4 白名单口径

- `OPEN_SSE_WHITELIST` 全集 **37** 个文件；实际差异 **13** 行 = 12 个代码文件 + `AGENTS.md` 豁免。
- “14 个文件”是误记，本轮未扩白名单，详见 §6.6。

### 7.5 已知限制：`consecutiveFails` 仅内存

- 只存在于进程内冷却记录，进程重启后首次失败 attempt 回到 1（`baseMs`），第二次窗口过期后的失败才开始 2、3 增长。
- 不写回规则表：现有回写路径只记录 `cooldownUntil/cooldownScope/cooldownModel`，没有安全的失败计数列；强行复用会把“重启恢复”与“退避状态”耦合，风险大于收益。本轮只记录为已知限制。
- 规则表已有 `cooldownUntil` 恢复，所以重启不会丢冷却窗口，只会丢退避进度。

### 7.6 第四轮契约 2 核查：不存在作用域升级（测试提交 `d5949a23`）

- `restoreModelCooldown` 的幂等比较读的是 `previous.modelUntil[modelKey]`，即 **model 级**当前窗口，没有复用 provider 的 `getProviderCooldownExpiresAt`。
- `modelUntil` 存在 provider 冷却记录的字段里；`getProviderCooldownExpiresAt` 只返回 `record.expiresAt`，不会把 `modelUntil` 当成 provider 窗口，因此不会间接剔除整个供应商。
- 回归测试锁定：只有 `modelUntil` 时 provider 到期时间为 0、同供应商其他模型可用；规则截止时间早于 model 窗口不缩短、晚于才延长；其他供应商 provider 窗口不受影响。
- 结论：不是误读，代码无需修改。

### 7.7 告警去重（`ed8f95b2`）

- `COOLDOWN_SCOPE_UNKNOWN` / `COOLDOWN_MODEL_MISSING` 改为按 `ruleId`（缺失时 `provider|category`）去重，同一规则只报一次。
- 规则补上作用域后清除告警状态；后续再次缺失可重新告警。
- 测试覆盖连续 refresh 只报一次、补齐后清除、再次缺失重报。

### 7.8 P1 迭代
- 分支：`fix/optimizer-review-p1`（基于本分支）。
- §8.1 契约 1 `source` 不变式：P0 分支在本节给出摘要，P1 分支详见 §8.1；测试文件只在 P1。
  - `result.source` 始终有值；
  - `result.decision` 非空时，`result.source === result.decision.source`；
  - `result.decision` 为空时，`result.source` 只能是 `none` 或 `failed_open`；
  - 测试：P1 分支 `tests/unit/optimizer-decision-source.test.js`，rule / auto / none / failed_open 四类各一例并逐条断言上述不变式。
- §8.2–§8.7（P1-11、P2-14、P1-7、P1-12、P2-12 待办、P1 验证）只在 P1 分支文档，P0 不含这些代码提交。
- 定向测试计数：P0 分支 58 文件 / 414 用例 / 406 通过 / 8 失败；P1 分支新增 loader 用例后为 59 / 415 / 407 / 8。
- P2-12 `bodyContains` 子串边界不做顺手修：改词边界会影响中文关键词、模型 ID 与错误码，需单独设计匹配语义，保留待办。
- 合并顺序：先 `fix/optimizer-review-p0`（确认 1/2/3 + 文档），再 `fix/optimizer-review-p1`（P1-2/P1-11/P2-14 + 文档 §8）。

## 8. 第三轮 P1 迭代落地

分支 `fix/optimizer-review-p1`，初始基于 `fix/optimizer-review-p0` 的 `4d7cd187`；第四轮 P0 前进后，通过 merge commit `84a40368` 合入 P0 的 `d5949a23..66a3ffa8`；第五轮 P0 文档补齐后，再次 merge 合入 P0 的 `09c659d4`，均未 force。

### 8.1 P1-2 `decision.source` — `2fc10129`

- `decision.source`：`rule`（规则命中）/ `auto`（自动分类兜底）。
- 结果级 `source`：`none`（两者都未命中）/ `failed_open`（引擎异常）。
- `matched` 与 `autoClassified` 保留，旧调用方不受影响。
- `ruleEngine` 的自动分类补判与 `matchedRuleId` 改用 `source === "auto"`。
- 不变式（契约 1）：
  - `result.source` 始终有值；
  - `result.decision` 非空时，`result.source === result.decision.source`；
  - `result.decision` 为空时，`result.source` 只能是 `none` 或 `failed_open`。
- 测试：`optimizer-decision-source.test.js` 覆盖 rule / auto / none / failed_open，并对四类结果逐条断言上述不变式。

### 8.2 P1-11 `failedOpen` 不入未知队列 — `a887c30a`

- `handleRuleEngineOutcome` 未命中分支增加 `!result.failedOpen` 守卫。
- 引擎异常不再写未知签名，也就不会触发同一分支里的实时 AI 解析；普通未命中行为不变。
- 测试：`optimizer-failedopen-skip-queue.test.js` 断言 fail-open 无未知签名、普通未命中仍有。

### 8.3 P2-14 `status` 数字兼容 — `49cbeaef`

- `match.status` 为单个数字或数字字符串时归一为单元素数组再按数值比较；此前这类条件被静默忽略，规则会匹配所有状态码。
- 测试：`optimizer-rule-engine.test.js` 新增 `status` 单数字/数字字符串用例。

### 8.4 P1-7 同优先级规则新规则优先 — `fb30b224`

- `compareRules` 在置信度、命中数相同后改用 `createdAt` 降序，新规则不再被老规则长期压住。
- 其余排序键（来源优先级 > 置信度 > 命中数）不变。
- 测试：`optimizer-rule-engine.test.js` 的同来源排序用例改为高置信度 > 高命中数 > 更新创建。
- P1-8 `busyBucket` 已按「先降级再埋点」处理，见 §9；模型工具侧的面板展示、按分数生成组合惩罚与探针调度顺序保持不变。

### 8.5 P1-12 规则引擎模块预加载 — `3523dd79`

- `optimizerRuntime` 模块级缓存 `loadRuleEngineModule()` 的 Promise，`onResult` 复用它；加载失败时清空，允许后续重试。
- 测试：`optimizer-rule-engine-loader.test.js` 断言两次调用返回同一个 Promise 实例，并解析出 `handleRuleEngineOutcome`。
- 仅测试导出 `_getRuleEngineModulePromise`，业务代码不调用。

### 8.6 P2-12 保留待办

`bodyContains` 目前是 `includes` 子串匹配。改成词边界会改变中文、模型 ID、错误码的匹配行为，不属于零风险一行修，本轮不做；建议单独设计“精确词 / 子串”两种匹配模式。

### 8.7 P1 分支验证

- 定向测试：59 文件 / 415 用例 / 407 通过 / 8 失败；失败用例名与基线逐项一致，见 §6.5。
- `npm run check:open-sse` → PASS：白名单 37，实际差异 13（12 代码 + AGENTS 豁免）；P1 只改 `errorRouter.js`、`ruleMatcher.js`，均在白名单内。

## 9. 繁忙度路由边界（P1-8）

繁忙度目前没有被证明带来收益，因此按「先降级再埋点」处理：保留模型工具侧展示与辅助调度，撤回它在请求路由中的跨档压制能力。

### 9.1 L2 排序

- 排序键从「繁忙桶 → 能力档 → 分数」改为「能力档 → 同档分数 → 繁忙度微调」。
- 同档内分差超过 `BUSYNESS_TIE_EPSILON = 0.02` 时按分数排序；只有分差 ≤ 0.02 才用繁忙桶做 tie-breaker。高繁忙模型不能再压过高能力档模型。
- 健康因子公式仍是 `health × (1 − ratio × busyness)`，但 `ratio` 从 0.8 收窄到 0.3，确保同档内可微调、不会抵消更高能力档。
- `rankCandidatesByL2` 的返回值新增 `before` / `after` 候选快照，`diagnostics` 补充 `health` 与 `busyness`，供埋点与离线对比。

### 9.2 高繁忙候选剔除

- `chat.js` 仍会把高繁忙模型从 router 决策集合中剔除，但增加能力校验。
- 逐项检查 vision / pdf / audioInput / videoInput / tools：如果某项能力没有任何稳定候选覆盖，则保留所有支持该项能力的高繁忙候选；没有等价能力候选时保留原候选。
- 纯文本请求且存在稳定候选时，维持原有剔除行为。

### 9.3 决策埋点

- 新增 `src/lib/optimizer/routingDecisionTrace.js`，记录 L2 前后候选（model/tier/score/health/busyness）、router 候选与最终选择、实际尝试序列（model/status/是否 429）以及关键 settings 快照。
- 只写允许字段，不记录请求正文、API Key、令牌等密钥类内容。
- 进程内环形缓冲默认 500 条 / 24 小时；可按环境变量 `ROUTING_DECISION_TRACE_ENABLED`、`ROUTING_DECISION_TRACE_SAMPLE_RATE`、`ROUTING_DECISION_TRACE_MAX_ENTRIES`、`ROUTING_DECISION_TRACE_RETENTION_HOURS`、`ROUTING_DECISION_TRACE_LOG` 调整。
- 结构化日志使用 `[ROUTE_DECISION]` 前缀输出单行 JSON，便于后续离线对比「有/无繁忙度」。

### 9.4 保持不变

- 模型工具面板的繁忙度展示、按分数生成组合时的 `sortPenalty*` 惩罚、探针调度顺序均未修改。
- `includeCooldown: true` 的展示口径暂时不动。
