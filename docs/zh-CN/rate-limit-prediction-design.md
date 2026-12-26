# 限流预测（第一阶段：确定性信号）

> 目标：在撞到 429 之前提前避开，而不是等失败后再冷却。
> 本阶段只使用确定性信号（响应头、错误体字段、账号额度）与保守的 AIMD 退化估计，不引入 ML。

## 1. 为什么需要

现有链路是**被动**的：上游返回 429 → 写账号锁 + 供应商级冷却 → 下次请求跳过。
问题是有明确 `remaining/reset` 的供应商在 429 之前就已经告诉我们「快没额度了」，
等 429 才冷却会损失一次请求，并且可能把一次普通的窗口耗尽升级成连续失败。

预测只做**前置保护**：提前把接近耗尽的候选后置（软降权），或在明确耗尽时写一条短冷却。
它不替代任何失败处理——真实 429 仍然走原有账号锁、L0/L1 冷却、组合 fallback 与错误路由。

## 2. 信号来源

采集入口在宿主层 `src/sse/handlers/chat.js` 的 `handleSingleModelChat`，
**成功 200 与失败响应都采集**：

| 来源 | 字段 | 说明 |
|---|---|---|
| 响应头 | `retry-after`、`retry-after-ms` | 标准等待时间 |
| 响应头 | `x-ratelimit-limit/remaining/reset` | OpenAI 风格请求窗口 |
| 响应头 | `x-ratelimit-{limit,remaining,reset}-requests` | 请求维度别名 |
| 响应头 | `x-ratelimit-{limit,remaining,reset}-tokens` | token 维度 |
| 响应头 | `anthropic-ratelimit-requests-*` | Anthropic 请求维度 |
| 响应头 | `anthropic-ratelimit-tokens-*` | Anthropic token 维度 |
| 响应头 | `anthropic-ratelimit-input-tokens-*` / `output-tokens-*` | Anthropic 输入/输出 token 维度 |
| 错误体 | `retryAfterSeconds` / `retry_after_seconds` / `retryAfter` | 秒数或时间 |
| 错误体 | `quotaResetAt` / `quota_reset_at` / `quotaResetTimeStamp` / `quotaResetDelay` / `resetsAt` / `resetAt` 等 | 绝对时间、Unix 秒/毫秒或时长串 |
| 错误文本 | `请约 23 秒后重试`、`retry after 30s` | 归一成 `retryAfterMs` |
| 上游明确重置 | `result.resetsAtMs` | 引擎已解析的绝对重置时间 |
| 账号额度 | `aggregateRemainingRatio`、`creditBalance`、`dailyGrantRemaining`、`earliestPackageExpiry` | 来自连接行，按账号维度记录 |

`reset` 头支持四种形态：相对秒（`60`）、Unix 秒、Unix 毫秒、时长串（`1m30s` / `6m0s` / `250ms`）。
所有观测统一记录 `observedAt`（采集时间）与 `source`（命中的字段名，逗号分隔），
不保存响应头原文、不保存响应体。

## 3. 归一化结构

归一化逻辑在 `src/lib/optimizer/rateLimitSignals.js`，输出按
**provider / account / model / dimension** 的窗口：

```js
{
  provider,          // 规范化供应商 ID（别名已归一）
  accountId,         // 连接 ID
  model,             // 本次请求的模型段
  dimension,         // requests | tokens | input_tokens | output_tokens | account_quota | account_credit | account_daily
  limit,             // 窗口上限（未知为 null）
  remaining,         // 剩余次数（未知为 null）
  resetAtMs,         // 绝对重置时间（毫秒时间戳）
  retryAfterMs,      // 明确等待时间
  status,            // 本次响应状态码
  observedAt,        // 采集时间
  source,            // 来源字段白名单
}
```

## 4. 持久化

`src/lib/db/repos/rateLimitWindowsRepo.js` + `rateLimitWindows` 表
（主键 `provider, accountId, model, dimension`）。

- 只落归一化字段，不落响应体或头原文；
- 容量上限 `maxWindows`（默认 500 行）与保留期 `retentionHours`（默认 168 小时）；
- 内存热状态在 `src/lib/optimizer/rateLimitWindowStore.js`，写库异步、fail-open，不阻塞请求；
- 启动时 `src/instrumentation.js` 调 `hydrateRateLimitWindows()` 恢复；首次访问也会惰性恢复，读库失败保持空表并可重试。

## 5. 预测公式

`src/lib/optimizer/rateLimitPrediction.js`。

### 5.1 有明确 `remaining` / `reset`

令 `msToReset = resetAtMs - now`，阈值为：

```
near = remaining <= 0
      || remaining <= minRemaining
      || (limit > 0 && remaining / limit <= minRemainingRatio)
```

- `remaining <= 0` → `cooldown`（可选短冷却）；
- `near && (msToReset 未知 || msToReset <= horizonSeconds * 1000)` → `defer`（软降权）；
- 其余 → `allow`。

### 5.2 只有 `reset`（例如 `Retry-After`）

`msToReset <= horizonSeconds * 1000` → `defer`，否则 `allow`。

### 5.3 无头 → 滑动窗口 + AIMD

- 每个 `provider|model` 维护 `cwnd`（初始 4）与采样事件；
- 429：`cwnd = max(1, floor(cwnd × 0.5))`；
- 成功：每个采样窗口最多 `cwnd + 1`（加性增长）；
- 采样窗口 `sampleSeconds` 内出现过 429 → `defer`；
- 窗口内成功数 `>= cwnd × 2` → `defer`（接近饱和）；
- 没有采样 → `allow`（首个请求绝不被预测拦住）。

### 5.4 排序与短冷却

- `defer` / 明确耗尽的候选**整体后置**，保持相对顺序，**从不剔除**；
- `shortCooldownEnabled`（默认关闭）时，明确耗尽的候选会复用现有供应商冷却账本
  写一条**模型级**短冷却（`scope: "model"`、`source: "rate_limit_prediction"`、
  时长 `min(shortCooldownSeconds, msToReset)`），不会整组剔除供应商。

## 6. 默认值与范围

全部位于 `settings.autoOptimizer.rateLimitPrediction`，写入 `/api/settings` 即生效：

| 配置 | 默认 | 范围 | 说明 |
|---|---|---|---|
| `enabled` | true | 布尔 | 总开关；关闭后不预测、不降权、不写冷却 |
| `deferEnabled` | true | 布尔 | 是否后置候选（软降权） |
| `minRemaining` | 1 | 0–100000 | 绝对剩余次数阈值 |
| `minRemainingRatio` | 0.1 | 0–1 | 相对余量阈值 |
| `horizonSeconds` | 60 | 5–3600 | 距重置多近才提前干预 |
| `shortCooldownEnabled` | false | 布尔 | 明确耗尽时是否写现有冷却账本 |
| `shortCooldownSeconds` | 15 | 1–300 | 短冷却上限（再与距重置取小） |
| `sampleSeconds` | 300 | 30–3600 | 滑动窗口 / AIMD 采样窗口 |
| `maxWindows` | 500 | 10–5000 | 持久化容量 |
| `retentionHours` | 168 | 1–720 | 保留期 |

关闭示例：

```bash
curl -X PATCH http://localhost:20127/api/settings \
  -H 'Content-Type: application/json' \
  -d '{"autoOptimizer":{"rateLimitPrediction":{"enabled":false}}}'
```

## 7. 与现有机制的关系

- **复用 L0 冷却**：预测读的是同一套归一化窗口与供应商冷却记录，不新建第二本账；
- **复用供应商级 8–15 秒 burst 短冷却**：burst 仍由 `src/sse/services/auth.js` 写入同一条记录；
  预测的短冷却（可选）也写同一本账，只是 `scope` 为模型级；
- **不改 busyness 边界**：预测发生在 L2 排序之后，只做稳定后置，不参与 L2 打分，也不跨能力档压制；
- **失败仍走原有处理**：真实 429 继续走账号锁、错误签名规则、组合 fallback 与 429 快速失败；
- **直连/未授权组合不受影响**：只有 `rateLimitPolicy.filter` 为真的上下文才执行预测。

## 8. 观测

写入现有 `prefilterTrace` 的 `prediction` 字段（字段白名单，不含密钥/正文）：

```js
prediction: {
  deferred: [{ model, reason, remaining, msToReset }],
  cooldown: [{ model, cooldownMs, reason }],
}
```

同时 `getOptimizerRuntimeStatus()` 暴露只读计数：

| 字段 | 含义 |
|---|---|
| `deferred` | 软降权次数 |
| `shortCooldowns` | 写入短冷却次数 |
| `avoided429` | 确定性耗尽被后置的次数（避免 429 的预测动作） |
| `confirmed429` | 降权后确实收到 429 的次数 |
| `falsePositives` | 降权后收到成功、判定为误判提前降权的次数 |
| `aimdTrackedModels` / `pendingVerifications` | AIMD 与待验证数量 |
| `windows` / `hydrated` / `lastError` | 窗口存储状态 |

每次降权还有一行 `PREFILTER req=... prediction deferred=...` 日志，便于对照 trace。

## 9. 已知不可预测项

- **成功 200 上的 `x-ratelimit-*` 暂不可见**：引擎 `open-sse/utils/upstreamHeaders.js` 只把
  `retry-after` 与 `anthropic-ratelimit-*` 透传到最终 `Response`。宿主因此能读到
  `retry-after` / Anthropic 全维度，但读不到 OpenAI 风格 `x-ratelimit-*`（该文件在
  `open-sse/` 边界白名单之外，改动需要书面方案与用户签收）。采集器已按完整字段表实现，
  白名单放开后无需再改宿主。
- **无 `remaining`、无 `reset`、无 429 历史**：只能放行（首个请求不拦截），预测能力为零。
- **AIMD 是估计**：采样窗口内的成功/429 只反映「最近发生过什么」，不能推断上游真实配额；
  因此无头场景永远只做软降权，不写冷却。
- **上游给错头**：例如 `remaining` 长期不更新或 `reset` 给过去时间，预测只能回退到
  「放行 + AIMD」；错误处理仍由真实 429 兜底。
- **多进程部署**：内存窗口与冷却表一样按进程隔离，重启恢复只保证同一实例的连续性。

## 10. 测试

- `tests/unit/rate-limit-signals.test.js`：头/体/账号额度提取、时间解析、来源记录；
- `tests/unit/rate-limit-prediction.test.js`：确定性判定、AIMD 退化、开关、统计；
- `tests/unit/rate-limit-window-store.test.js`：持久化、重启恢复、保留期、容量、路由开关。

```bash
cd tests && npx vitest run unit/rate-limit-signals.test.js unit/rate-limit-prediction.test.js unit/rate-limit-window-store.test.js
```
