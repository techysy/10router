# 10router 实时限流冷却 + 历史窗口分析 技术方案

> 用于外部 AI / 专家评审。本文档聚焦 2026-12-17 前后迭代的三块核心改动：
> **(1)** Retry-After 封顶 & 短信号可截断长冷却、
> **(2)** 历史日志小时窗口 recent 锚定扫描时间、
> **(3)** 供应商级 429 事件参与历史建议、
> 以及整条"429 发生 → 冷却 → 建议"通路的既有设计。

---

## 1. 背景与目标

10router 是一个 AI 网关/路由器，把任意 OpenAI 风格请求转发到多个上游供应商（CodeBuddy、Loomy、Qoder、QwenWork…）的不同模型上。
核心路由决策在 `open-sse/services/combo.js`（白名单内引擎），宿主在 `src/`。

线上观察到的 4 个真实问题：

| # | 现象 | 根因 |
|---|---|---|
| P1 | 屏蔽了 `qwenwork` 但可达性探针仍显示 | 屏蔽/候选两端的 provider id 不统一（一个是 alias，一个是 registry id） |
| P2 | 屏蔽下拉列表里 `QwenWork CN` 出现两次 | 去重键用了小写字符串，alias 与 id 视为两个 |
| P3 | 选"4 小时内日志"生成建议，近期 Loomy 有 429 却没生成 Loomy 建议 | 两层：① `scanHistoryStrategy` 的 `cutoffMinute` 把整个归档筛空；② `buildHistoryStrategy` 的 recent 窗口锚定归档时间戳，不是扫描时间 |
| P4 | 已屏蔽供应商在冷却面板里仍有状态 | 冷却状态以 provider id 为键、按别名归一化，屏蔽过滤仍用 raw 字符串 |
| P5 | 一个供应商收到 `Retry-After: 1800` 后冷却 1801 秒，Loomy 这种短限流也被长时间冷却 | Retry-After 无封顶；长冷却占坑期间任何短信号都无法截断 |

**目标**：让"429 → 冷却 → 路由跳过/恢复"这条链路既能尊重上游信号，又不被单次长额度窗口把供应商锁死；同时让历史窗口对齐用户选时间的直觉。

---

## 2. 代码位置

| 文件 | 层级 | 作用 |
|---|---|---|
| `open-sse/services/modelRateLimitCooldown.js` | 引擎（白名单） | 供应商级实时冷却表 + 指数退避 |
| `open-sse/services/combo.js` | 引擎（白名单） | 候选模型按 `inspectModelRateLimits` 移除 |
| `src/sse/services/optimizerRuntime.js` | 宿主 | 读取用户配置拼装 policy |
| `src/app/api/optimizer/issues/route.js` | 宿主 | 把供应商冷却状态暴露给面板 |
| `src/lib/optimizer/historyAdvisor.js` | 宿主 | 历史日志 → 可编辑策略建议 |
| `src/lib/optimizer/logParser.js` | 宿主 | 行 → 事件，产出 {provider, model, category, timestamp} |
| `src/app/api/optimizer/history/route.js` | 宿主 | 把归档 + 实时缓冲喂给 historyAdvisor |
| `src/lib/consoleLogBuffer.js` | 宿主 | 进程内 console 行缓冲 |

---

## 3. 实时限流冷却机制

### 3.1 数据结构（`modelRateLimitCooldown.js`）

```js
// 默认策略（2026-12-17 后）
DEFAULT_MODEL_RATE_LIMIT_POLICY = {
  enabled: true,
  respectRetryAfter: true,
  baseSeconds: 30,         // 指数退避起点（原 60s）
  maxSeconds: 86400,        // 单日封顶
  retryAfterMaxSeconds: 900,// 上游 Retry-After 绝对封顶（新增）
  backoffMultiplier: 2,
  allowAllCoolingFallback: false,
};

// 进程内 Map：Symbol.for("10router.providerRateLimitCooldown.v2") → {provider → record}
record = {
  provider,                  // canonical provider id
  lastModel, lastRateLimitAt,
  lastRetryAfterMs,          // 解析到的 Retry-After（已封顶后的值）
  rawRetryAfterMs,           // 解析到的原始 Retry-After（未封顶），监控字段
  retryAfterTruncated,       // Retry-After 是否被封顶（raw > retryAfterMaxSeconds）
  lastCategory,              // 本次触发的错误类别（short_rate_limit / quota_exhausted / transport / auth_or_forbidden / server_error）
  consecutive,               // 连续次数（跨冷却窗口递增，MAX_CONSECUTIVE=10 封顶）
  cooldownMs,                // 本次生效时长（截断/延长后）
  expiresAt,                 // 截止时间（真正用来 skip 候选）
  prevExpiresAt,             // 上一次未到期的截止，供 UI 解释"为什么没截断"
  source,                    // "retry_after" | "account_lock" | "backoff"
  lastSuccessAt, lastRecoveryMs,
};
```

冷却键是**供应商**，不是模型——同供应商所有模型共享一个冷却窗口。

### 3.2 冷却时长计算（核心逻辑）

```js
// 原始 Retry-After（未封顶），仅在 record 里留存做监控
const rawExplicitMs = policy.respectRetryAfter
  ? Math.max(extractRateLimitHeaderMs(headers, now), extractRateLimitBodyMs(body, errorText, now))
  : 0;

// 已封顶的 explicitMs：Retry-After 先过 retryAfterMaxSeconds（默认 900s）
let explicitMs = rawExplicitMs > 0 ? Math.min(rawExplicitMs, policy.retryAfterMaxSeconds * 1000) : 0;

// 账号锁绝对时长（explicitUntilMs 转成剩余时间）同样走封顶
const explicitUntilMs = Number(details.explicitUntilMs) || 0;
if (explicitUntilMs > now) explicitMs = Math.max(explicitMs, Math.min(explicitUntilMs - now, policy.retryAfterMaxSeconds * 1000));

// 指数退避（完全无线索时的防御），首次 baseSeconds 起步
const backoffMs = policy.baseSeconds * 1000 * Math.pow(policy.backoffMultiplier, consecutive - 1);

// 账号锁相对时长（账号锁没给出 reset 绝对时间时的兜底）
const lockFallbackMs = Number(details.fallbackMs) || 0;

// 明确的"优先级覆盖"链——不是 Math.max 取最大值（评审 P0-1 指出的 bug）
// Retry-After（已封顶）> 账号锁 > 指数退避
// 这样短 Retry-After 不会被高 consecutive 的退避盖过
const source = explicitMs > 0
  ? "retry_after"
  : lockFallbackMs > 0
    ? "account_lock"
    : "backoff";
const baseRequestedMs = explicitMs > 0
  ? explicitMs + 250              // +250ms 抖动，不算在 retryAfterMaxSeconds 内
  : lockFallbackMs > 0
    ? lockFallbackMs
    : backoffMs;

// 最终冷却：用 maxSeconds（单日封顶）收紧
const cooldownMs = Math.min(policy.maxSeconds * 1000, Math.max(1000, Math.round(baseRequestedMs)));

// retryAfterTruncated 标志：rawExplicitMs 超过上限被截断，监控字段
const retryAfterTruncated = rawExplicitMs > policy.retryAfterMaxSeconds * 1000;
```

**+250ms 抖动说明**：`explicitMs` 已在封顶范围内（≤900s），`+250ms` 只是让不同请求错峰重试，独立于封顶值。最终冷却 `explicitMs + 250` 实际上限是 `retryAfterMaxSeconds * 1000 + 250` ≈ 900.25s，测试里单独断言这个值。

**为什么退避是最后一道**：上游给了明确等待指令（Retry-After 或账号锁）就应该听它的，退避只在"完全无线索"时启用——防止信号缺失时我们无限激进重试，也防止上游短 Retry-After 被高 consecutive 的退避盖过。

### 3.3 B 改动：短明确信号可截断长冷却（2026-12-17）

原逻辑（2026-12-17 前）：

```js
// 任何后续信号都只延长，不截断
const prevUntil = stillCooling ? previous.expiresAt : 0;
expiresAt = Math.min(Math.max(now + cooldownMs, prevUntil), now + maxSeconds * 1000);
```

问题：Loomy 先收到 `Retry-After: 1800`（虽然 A 改动后会被夹到 900s），占坑半小时。期间同供应商再来一个带明确信号的短 429（比如 `retry-after: 30`），只能延长到 `Math.max(900, 30) = 900`，**短信号被长窗口彻底掩盖**。

改后逻辑（含评审后续补充的 category 护栏）：

```js
const prevUntil = stillCooling ? previous.expiresAt : 0;
// hasExplicitSignal 定义：Retry-After 或账号锁绝对/相对时长
// 注意 respectRetryAfter=false 时 explicitMs=0，hasExplicitSignal 只看账号锁
const hasExplicitSignal = explicitMs > 0 || lockFallbackMs > 0;
// 评审 P0-3：同供应商冷却键覆盖多个模型，跨类别截断会误伤
// quota_exhausted（额度耗尽）长窗口不能被 short_rate_limit（请求频率）短信号截断
// 反过来 rate_limit 长窗口可以被 quota 短信号截断（quota 优先级更高）
const latestCategory = String(details.category || "");
const prevCategory = String(previous?.category || "");
const crossCategory = prevCategory && latestCategory && prevCategory !== latestCategory;
const quotaOverRate = prevCategory === "quota_exhausted" && latestCategory === "short_rate_limit";
const canTruncate = hasExplicitSignal && now + cooldownMs < prevUntil && !(crossCategory && quotaOverRate);

const candidateUntil = canTruncate
  ? now + cooldownMs          // 截断生效
  : Math.max(now + cooldownMs, prevUntil);  // 延长或保持
expiresAt = Math.min(candidateUntil, now + maxSeconds * 1000);
```

**三种不截断的场景**（保持保守）：
- **无头退避**（`hasExplicitSignal=false`）：信号来源不明，只延长不缩短
- **重复 429**（同模型同状态 5 秒内）：被 `dedupeMs` 合并，不算新一轮
- **quota 被 rate_limit 短信号覆盖**：`crossCategory && quotaOverRate` 护栏保留额度耗尽的长窗口——quota 重置窗口通常是 1h+，短 rate_limit 信号不代表额度已经恢复

**并发/乱序下的语义**：最终冷却取决于到达顺序，但单进程内不存在竞态（JS 事件循环串行）。若多 worker 部署，每个 worker 各有独立的冷却表，可能出现同一供应商在不同 worker 上冷却窗口不一致——见 3.5 部署说明。

### 3.4 冷却读取

```js
// combo.js 里每个 batch 先过这一关：
{ available, cooling, allCooling, effectiveModels, earliestExpiresAt } =
  inspectModelRateLimits(candidates, policy);
```

`allCooling && allowAllCoolingFallback` 同时成立时才允许"全部冷却仍放行"。当前 `allowAllCoolingFallback=false`，所以全部冷却 = 直接 429 本地响应（`buildRateLimitCoolingResponse`），不上游。

成功响应会调 `recordModelRateLimitSuccess` 把 consecutive 清零。**注意**：`recordModelRateLimitSuccess` 只清零 `consecutive` 和重置 `lastSuccessAt`，**不修改 `expiresAt`**——冷却窗口到点自动过期，单次成功不能让供应商立刻恢复。

### 3.5 并发语义、成功清零行为、多部署

**单进程内的并发语义**：JS 事件循环串行，同一进程不存在竞态。两次 `recordModelRateLimit` 先后调用，第二次总能看到第一次写入的 record（`getState().records.get(provider)`），所以 prevUntil 的判断完全可靠。

**到达顺序敏感**：长信号先到 → 短信号后到 = 截断；短先到 → 长后到 = 延长。同一组信号可能得到不同冷却窗口。这是"最短明确信号优先"的 trade-off——如果你期望"最长窗口优先"（保守），把 `candidateUntil` 逻辑固定成 `Math.max(now + cooldownMs, prevUntil)` 即可。

**成功清零行为（供应商级）**：
- `recordModelRateLimitSuccess(model, details)` 清零 consecutive（连续次数计数器），但**不修改 expiresAt**
- 同供应商的另一个模型成功 → 也会让该供应商的 consecutive 清零
- 这是正确行为：供应商整体恢复了，连续次数确实应该回到 0；冷却窗口仍按 expiresAt 到点结束，不会被成功调用提前重置

**多 worker / 多实例部署（评审 P0-6）**：
- 当前冷却表是进程内 `Symbol.for(...)` + `Map`，**不跨 worker / 不跨实例共享**
- 若用 `next start` 起多个 worker，每个 worker 各有独立冷却表，可能出现 worker 1 已经冷却、worker 2 还在放行的情况
- 若部署在多台机器上，每台机器各有独立冷却表，一台机器 429 不会让另一台机器冷却
- **当前推荐的部署模型**：单进程 custom-server（不是 next 多 worker 模式），冷却表作为全局单例工作

**未来可以考虑**：Redis 冷却表（按 provider 做 key，带 TTL），但这需要引入 Redis 依赖，当前架构不做。

---

## 4. 历史日志扫描

### 4.1 双通道：归档 + 实时缓冲（含去重）

```
scanHistoryStrategy({
  days: 3,
  hours: 4,
  logDir: "...",
  combos: [...],
  liveLines: [...],           // 来自 consoleLogBuffer.getConsoleLogEntries(2000)，可能为 null
  generatedAt: now.toISO(),   // 扫描时间，整条 recent 窗口的锚点
})
```

**归档**：只在 `custom-server.js` 里由 `consoleArchiveStandalone.mjs` 写入；`npm run dev` 不写归档，所以 dev 模式下历史全靠实时缓冲。

**实时缓冲** (`consoleLogBuffer.js`)：进程内 `[{id, line}]`，行没有 ISO 前缀，只有部分行有 `[HH:mm:ss]`。`stampLiveLogLines` 用 `generatedAt` 的本地日期合成 ISO 前缀（合成后若 > generatedAt 则减一天处理跨午夜），交给同一个 `parseLogSnapshot`，保证分类口径一致。

**归档 + 实时缓冲去重（2026-12-17 第二轮修后）**：
custom-server 模式下，同一条 console 行**同时**进实时缓冲和归档文件。历史扫描同时读两者会把同一事件算两遍——metrics 翻倍，阈值误触发；dev 模式或归档停写时又只有缓冲里有最近事件。

统一实现在 `src/lib/optimizer/historyLogSource.js`，`history` 与 `issues` 两个路由共用：

```js
const { liveLines, archiveFile, archiveLastWriteAt } = await collectHistoryLogInputs({
  logDir,
  bufferLines: getConsoleLogEntries(2000).map((entry) => entry.line),
});
```

1. `readArchiveTailLines` 只读最新按天归档的**尾部**（上限 8 MB，从文件中间开始时丢弃截断首行），不把整日归档读进内存；
2. `pickUnarchivedLines` 从缓冲尾部往回找**最后一条也能在归档尾部找到的行**作为 watermark，只保留它之后的行——既不重复计数，也不丢未落盘的新行；
3. 尾部窗口内完全没有重叠时保留**完整缓冲**（归档停写或缓冲更新时无法证明覆盖关系，按 P0-1 口径信号优先）；
4. 目录里没有按天归档（dev 模式）时直接返回完整缓冲。

此前 `history/route.js` 用"归档大小 / 1KB"估算已落盘行数再截取缓冲尾部：归档一大，估算值就把缓冲几乎全部当成已落盘，只留最后几十行，最近几小时的 429（Loomy/Qoder 排查）整段丢失。`issues` 路由则完全没有传 `liveLines`，dev 模式下"生成策略"永远为空。两条路由共用同一入口后，两侧口径一致。

### 4.2 hours vs days 的差异

| 维度 | days | hours |
|---|---|---|
| 读取文件数 | 最近 1~14 个（按天） | 最近 2 个（跨午夜足够） |
| 小时窗口 recentMs | 24h（固定） | Nh（1~12） |
| 预过滤（已去掉） | — | — |

### 4.3 2026-12-17 前的两个 bug

**Bug 1：cutoffMinute 预过滤把整个归档筛光**

原代码（已删）：
```js
const cutoffMinute = hours ? (generatedAt - hours*3600*1000).toISOString().slice(0,16) : null;
addParsedDay(modelMap, parsed, cutoffMinute, modelProviderIndex);
// ↑ 没有时间戳 或 timestamp < cutoffMinute 的事件全跳过
```

归档停更（12-16）、扫描在 12-17，`cutoffMinute = 12-17T04:02`，归档所有事件时间戳都小于它 → 桶里什么都没积累。

**修后**：不传 cutoffMinute，让 `parseLogSnapshot` 产出全部归档事件进桶。"最近 N 小时"的筛选完全由 `buildHistoryStrategy` 里的 `recentWindowMs` 计算 `recentSignals` 完成。

**Bug 2：recent 窗口锚定错位**

原代码（已改）：
```js
// newstAt = 归档文件里最新的 lastSeen
// cutoff = newestAt - recentWindowMs
```

归档停更（12-16）、扫描在 12-17 → recent 窗口被锚在 12-16T09:19，**不是用户当前时间往回 N 小时**。

**修后**：recent 窗口**永远锚定 `generatedAt`**。归档时间戳只影响"哪些事件被算进桶"，不影响 recent 窗口锚点。这意味着：
- 归档比扫描时间老很多（停更）→ recentSignals = 0（正确：最近 N 小时确实没信号）
- 归档带未来时间戳（时区漂移/手动调系统时间）→ 仍以 generatedAt 为基准，不跨天撑大窗口
- 实时缓冲合成的时间自然都落在 generatedAt 附近，正好被 recent 窗口捕获

### 4.4 供应商级 429 事件归桶（P3 配套）

日志格式 `❌ loomy [429]: 模型服务当前繁忙` 只有 provider、没有 model。原 `addParsedDay` 遇到 `!event.model` 直接跳过：

```js
// 旧：if (!key || !provider || !event.model) continue;  // 丢弃
// 新：
if (!key) key = provider || null;
if (!key || !provider) continue;
// 供应商级事件模型名留空，key 加上 "provider:" 前缀
if (!event.model && !key.startsWith("provider:")) key = `provider:${provider}`;
```

`buildHistoryStrategy` 遍历组合成员时新增回退：精确键/别名归一化/裸模型匹配都没命中时，查 `provider:<id>` 桶，把供应商级 429 合并进该供应商的所有模型证据里。

---

## 5. 供应商别名归一化（P1/P2）

所有涉及供应商标识的入口统一过 `canonicalProviderId(raw)`（在 `src/lib/optimizer/providerAliases.js`）。

```
qoder-cn / qdc  →  qoder-cn
qwenwork-cn / qwc / qwenwork_cn  →  qwenwork-cn
```

屏蔽集合、候选过滤、冷却键、history 建议——**全链路用同一个 id 比较**。不再出现"屏蔽了 qwenwork 但 qwenwork-cn 仍显示"或列表重复。

---

## 6. 历史建议生成（`buildHistoryStrategy`）

简化的数据流：

```
scanHistoryStrategy
  ↓ 读取归档文件
parseLogSnapshot × N
  ↓ 产出 events[]
addParsedDay → modelMap: key → bucket
  ↓ 跨天聚合
buildHistoryStrategy
  ↓ memberships = combo 成员集合
  ↓ 遍历 combo 成员 → 查桶（精确键 / 别名归一化 / 裸模型 / 供应商级回退）
  ↓ 按供应商聚合桶里的所有 categoryCounts
  ↓ chooseRecommendation(metrics, recent)
    recent = { rateLimits, queues, quotas, serverErrors, transport, authErrors, shortLocks }
    阈值：
      quotas>0          → avoid weight=70 "额度耗尽"
      authErrors≥3      → observe  "授权失败多"
      transport≥3       → observe  "网络错误多"
      shortLocks≥3      → avoid weight=35~50 "瞬时繁忙"
      rateLimits+queues≥3 → avoid weight=35~70 "限流多"
      serverErrors≥3    → avoid weight=30~50 "服务端错误多"
      totalSignals≥8 && recent=0 → observe "历史异常未复现"
  ↓ 生成可编辑的供应商级 rule：
    { name, enabled:false, action, provider, weight, priority:100, source:"history", reason, evidence:{metrics, recent, windowDays/Hours, ...} }
```

**规则默认停用**，用户确认后才写进请求策略。避免把有问题的历史信号直接注入生产路由。

---

## 7. 测试覆盖

| Suite | 作用 |
|---|---|
| `optimizer-rate-limit-cooldown.test.js` | 19 tests：重复 429 合并、跨窗口连续计数、Retry-After 封顶、账号锁替代指数退避、显式信号截断长冷却 |
| `optimizer-runtime-ratelimit-gate.test.js` | 冷却面板 Gate 接口 |
| `optimizer-routing-fallback.test.js` | 冷却与路由 fallback 交互 |
| `provider-cooldown-from-account-lock.test.js` | 账号锁同步写入供应商级冷却 |
| `optimizer-api-contract.test.js` | 对外暴露的冷却状态 API 合同 |
| `optimizer-history-advisor.test.js` | 12 tests：只覆盖当前组合、同供应商多模型合并、recent 阈值 |
| `optimizer-history-log-source.test.js` | 8 tests：归档尾部读取（截断首行丢弃）、watermark 去重（有重叠/完全覆盖/无重叠/无归档）、issues 与 history 共用入口 |
| `optimizer-account-lock-summary.test.js` | 8 tests：账号锁按供应商聚合（全锁/部分锁/无锁）、403/429 原因、注入时间下的到期恢复 |

**回归口径**：不是全绿闸门，以 `verify-no-regression.mjs` 为准。

---

## 8. 评审关注点

### 8.1 Retry-After 封顶（A）

- **上限选 900s 合理吗？** 现在是 15 分钟。CodeBuddy 那种 `Retry-After: 1800`（30 分钟，典型 quota 重置窗口）会被夹到 900s。如果上游确实要求你等满 30 分钟才能继续请求那封顶会让我们过早重试被拉黑。
- **封顶是否该按 category 区分？** 429（请求频率限制）通常几秒到几分钟，而 quota_exhausted 常带 1h+ 重置窗口。现在封顶是统一值。
- **测试覆盖**：已验证封顶生效、不超过 `maxSeconds`。

### 8.2 短信号截断长冷却（B）

- **什么算"明确信号"**：目前是 `explicitMs > 0`（Retry-After 或账号锁绝对时长）或 `lockFallbackMs > 0`（账号锁相对时长）。纯指数退避不算。
- **会不会被恶意利用**：上游给一个很短的 Retry-After 能不能让我们过早重试被拉黑？概率不高——如果上游真限流，短 Retry-After 就代表它想让我们稍后再来；如果是"假装短、实则还限"，我们重试会再收一个 429，指数退避会自然拉长。
- **dedupeMs**：同模型同状态 5 秒内重复 429 不算新信号，不会截断。

### 8.3 historyAdvisor recent 锚定 generatedAt（hours 窗口）

- **行为正确性**：归档老于扫描时间时 recentSignals=0 是正确语义（最近 N 小时确实没信号）。但用户可能会困惑"我记得今天上午有 Loomy 429 啊为什么没出来"——需要 UI 展示归档最新时间戳作为提示。
  - 已落地：`/api/optimizer/issues` 返回 `newestLogAt`、`recentWindowStart`、`archiveFile`、`archiveLastWriteAt`、`liveLineCount`；“生成策略”弹窗在摘要下方显示「日志窗口 + 最新日志行」，当最新日志行早于窗口起点时追加原因说明，而不是只给一个空列表。
- **baseSeconds 改 30**：首次无线索 429 冷却从 60s 降到 30s。指数退避一起变温和（30 → 60 → 120 → …）。对频繁短突发更友好，但如果上游需要更长时间才能恢复可能不够。
- **是否需要 per-provider 调优**：CodeBuddy 可能需要 baseSeconds=60、retryAfterMax=900；Loomy 可能 baseSeconds=15、retryAfterMax=60。当前是全局配置。

### 8.4 开放问题

1. **`maxSeconds=86400`**：单日封顶 24h。如果上游给 `Retry-After: 86400`，我们夹到 900s（A 改动），所以实际上最大冷却永远是 `max(retryAfterMaxSeconds, backoff)`。`maxSeconds` 更多是保险。
2. **`allowAllCoolingFallback=false`**：全部冷却时本地 429 响应。要不要在非 429 或特殊 provider 上开？
3. **`respectRetryAfter=true`**：关掉它就能忽略所有上游 Retry-After，只走自己的指数退避。对某些"给超长 Retry-After 但实际上很快就恢复"的供应商可能更友好。
4. **recent 窗口锚定 `generatedAt` 会不会被手动触发分析的时间点影响**：不会。generatedAt 就是"用户点分析"那个瞬间。

---

## 9. 变更清单（可追溯）

| Commit | 文件 | 主题 |
|---|---|---|
| `79839342` | `OptimizerClient.js`, `comboGenerator.js` | 屏蔽/候选全链路 canonicalProviderId 归一化 |
| 同 commit | `historyAdvisor.js`, `history/route.js` | 供应商级 429 归桶 + 实时缓冲注入 + prevUntil 钳制 |
| `84caf87d` | `modelRateLimitCooldown.js`, `optimizer-rate-limit-cooldown.test.js` | A Retry-After 封顶 900s + B 短信号截断 + C baseSeconds 60→30 |
| `aea2b115` | `historyAdvisor.js` | cutoffMinute 不再预过滤 + recent 锚定 generatedAt |
| **`e038ef20`** | `modelRateLimitCooldown.js`, `optimizer-rate-limit-cooldown.test.js`, `history/route.js` | **响应外部评审 15 条**：优先级覆盖链（非 Math.max）+ quota 护栏 + rawRetryAfterMs/truncated/category 字段 + 归档缓冲去重 + 引擎别名边界确认 |
| `6d539c04` | `history/route.js`, `optimizer-api-contract.test.js`, `public/i18n/optimizer/*` | 移除历史扫描临时调试输出；排序值升序（小=优先）契约断言与词条补齐 |
| `b00be570` | `optimizerRuntime.js` | 账号锁只读聚合改用注入时间判定（不再被真实时钟干扰） |
| `f998de23` | `historyLogSource.js`（新增）, `history/route.js`, `issues/route.js`, `OptimizerClient.js` | 两条路由共用归档尾部 watermark 去重；issues 首次接入实时缓冲；弹窗展示日志窗口/最新日志时间与“窗口内无历史信号”原因 |

全部改动在 `origin/local/optimizer-v1.8.7` 分支（**已 push**，2026-12-17）。

---

## 10. 快速复现（对评审者）

```bash
# 克隆仓库，切分支
git clone https://github.com/jy02534655/10router.git && cd 10router
git fetch origin local/optimizer-v1.8.7 && git checkout FETCH_HEAD

# 跑测试
cd tests && npx vitest run unit/optimizer-rate-limit-cooldown.test.js
         unit/optimizer-history-advisor.test.js
         unit/optimizer-runtime-ratelimit-gate.test.js
         unit/optimizer-routing-fallback.test.js
         unit/provider-cooldown-from-account-lock.test.js
         unit/optimizer-api-contract.test.js

# 边界检查（AGENTS.md 约束）
cd .. && npm run check:open-sse

# 启动 dev（不写归档，历史全靠 console buffer）
npm run dev
# 或 custom-server（写归档）
npm run custom-server
```

关键 grep（评审 P0-5 引擎边界验证）：
```bash
# P1/P2: canonicalProviderId 别名归一化的两个位置
grep -rn "canonicalProviderId" open-sse/services/optimizerProviderAliases.js
grep -rn "canonicalProviderId" src/lib/optimizer/providerAliases.js
# 验证引擎层没有 import src/lib
cd open-sse && grep -rn "from.*src\|from.*@/" .
# P3: 小时窗口 cutoffMinute 是否被传成 null
grep -n "addParsedDay" src/lib/optimizer/historyAdvisor.js
# A/B/C + 评审补充：优先级覆盖链 + quota 护栏 + retryAfterMax
grep -n "retryAfterMaxSeconds\|hasExplicitSignal\|baseSeconds\|crossCategory\|retryAfterTruncated\|rawRetryAfterMs" open-sse/services/modelRateLimitCooldown.js
# P1-1: 归档缓冲去重（route.js）
grep -n "todayFile\|liveLines" src/app/api/optimizer/history/route.js
```
