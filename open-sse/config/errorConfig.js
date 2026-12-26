// OpenAI-compatible error types mapping (client-facing)
export const ERROR_TYPES = {
  400: { type: "invalid_request_error", code: "bad_request" },
  401: { type: "authentication_error", code: "invalid_api_key" },
  402: { type: "billing_error", code: "payment_required" },
  403: { type: "permission_error", code: "insufficient_quota" },
  // "model_not_found" here is the OpenAI-compatible code clients key off, and
  // changing it would be a breaking API change; only the human-readable default
  // text below is corrected. See the note there.
  404: { type: "invalid_request_error", code: "model_not_found" },
  406: { type: "invalid_request_error", code: "model_not_supported" },
  429: { type: "rate_limit_error", code: "rate_limit_exceeded" },
  500: { type: "server_error", code: "internal_server_error" },
  502: { type: "server_error", code: "bad_gateway" },
  503: { type: "server_error", code: "service_unavailable" },
  504: { type: "server_error", code: "gateway_timeout" }
};

// Default error messages per status code (client-facing)
export const DEFAULT_ERROR_MESSAGES = {
  400: "Bad request",
  401: "Invalid API key provided",
  402: "Payment required",
  403: "You exceeded your current quota",
  // 404 is deliberately NOT "Model not found": on the local CreditDaddy gateway
  // lines (zcode-free / trae-free) a 404 means the endpoint path
  // is wrong or the gateway does not serve it — the brand segment moved from
  // /gateway/v1/messages to /gateway/<brand>/v1/messages — and saying "model
  // not found" points the user at their model list instead of at the path they
  // configured (issue #47). Upstream 404s that really are a missing model still
  // carry their own message and are unaffected: buildErrorBody only falls back
  // to this text when the caller supplies none.
  404: "Not found (wrong endpoint path, or the model does not exist)",
  406: "Model not supported",
  429: "Rate limit exceeded",
  500: "Internal server error",
  502: "Bad gateway - upstream provider error",
  503: "Service temporarily unavailable",
  504: "Gateway timeout"
};

// Exponential backoff config for rate limits
export const BACKOFF_CONFIG = {
  base: 2000,
  max: 5 * 60 * 1000,
  maxLevel: 15
};

// Default cooldown for transient/unknown errors
export const TRANSIENT_COOLDOWN_MS = 30 * 1000;

// Hard cap for provider-reported rate limit cooldown (e.g. codex resets_at can be 5-6h)
export const MAX_RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

// 402 Payment Required: 余额/免费活动包耗尽不会在秒级自愈（每日积分也要等次日
// 登录刷新）。COOLDOWN.long 的 2 分钟只够"错误呈现"，到期后又对同一欠费渠道
// 发起必败请求（issue #91 方案 B 的实测缺口）。30 分钟避让 + 到期单次重探：
// 若已充值/活动恢复则成功并清锁，仍欠费则再锁 30 分钟——代价是每 30 分钟一次
// 探测请求，换来期间每一次请求都零耗时直落下一个健康渠道。
export const BILLING_COOLDOWN_MS = 30 * 60 * 1000;

// Google-style quota windows (Antigravity 429 RESOURCE_EXHAUSTED with
// quotaResetDelay) are the account's REAL reset clock — hours by design.
// Honoring them needs a bigger ceiling than the generic 30min hint cap.
export const MAX_QUOTA_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// Cooldown durations (ms)
const COOLDOWN = {
  long: 2 * 60 * 1000,
  short: 5 * 1000,
};

// Xiaohuanxiong risk control (429 / code 200109) is account-wide and lasts
// hours upstream. Park the whole account for 30 minutes, then let the background
// recovery probe send one tiny request instead of user traffic.
export const XIAOHUANXIONG_RISK_COOLDOWN_MS = 30 * 60 * 1000;
// Selection lock expires slightly after the probe is due so the background
// probe (not a concurrent user request) owns recovery while the scheduler runs.
export const RISK_CONTROL_PROBE_GRACE_MS = 5 * 60 * 1000;
// 突发保护（斜率限流）冷却时长。上游（如火山引擎 RequestBurstTooFast /
// System protection triggered）判定的是“请求增长斜率”，几秒到几十秒内流量
// 平缓即恢复，与额度耗尽不同。用 8s 短冷却让渠道级暂停后能快速重探，
// 而不是走 429 的指数退避把已恢复的渠道长时间锁死。
export const BURST_COOLDOWN_MS = 8 * 1000;

// Channel-level (provider-wide) block durations (ms).
// Some upstreams reject a *request shape* or an *egress fingerprint* rather than
// an account — CodeBuddy's 11128 "unapproved channel" answers identically for
// every account of the provider within the same second. Locking accounts one by
// one triples the burst, which is itself the signal the WAF looks for, so the
// right response is to stop the whole channel for a while instead.
export const CHANNEL_BLOCK_MS = {
  // First offence: short pause. Long enough that the in-flight request gives up
  // and the client retries into a different provider/model, short enough that a
  // blip does not blackhole the channel.
  short: 60 * 1000,
  // Repeat offence within CHANNEL_BLOCK_ESCALATE_WINDOW_MS: the fingerprint is
  // clearly sticky, back off properly.
  long: 10 * 60 * 1000,
  // #147 Google 伪 429（WAF 身份识别类）：比形状类错误更长——被盯上的是身份
  // 指纹，短窗口重试只会再撞一次。首犯 5min 给误伤（真配额恰好裸奔）封顶，
  // 升级窗内再犯 30min（issue 建议值）。
  google429: 5 * 60 * 1000,
  google429Long: 30 * 60 * 1000,
};

// Re-offending inside this window escalates short → long.
export const CHANNEL_BLOCK_ESCALATE_WINDOW_MS = 5 * 60 * 1000;

// ─── CodeBuddy 11140 账号级风控 ────────────────────────────────────────────
// HTTP 403 `{"code":11140,"msg":"request illegal"}`（见 docs/zh-CN/codebuddy-cn-error-codes.md
// 「11140」专节）：上游按**账号**粒度拦截该渠道的整个对话接口——同一账号任意
// 模型、任意请求形态持续 403，而 sibling 账号照常 200。它与 11128 的
// "request illegal"（缺会话头的渠道级闸门）文案完全相同，只能靠 HTTP 状态 /
// 业务码区分：11128 是 400，11140 是 403。
//
// 旧规则 `{ provider: "codebuddy-intl", text: "request illegal", channelScope: true }`
// 只看文案，把账号级 11140 也判成渠道级：一旦命中一个被标记的老号就整渠道
// 熔断 60s→600s，连坐同一渠道里健康的账号（NAS 实测 2026-12-22：3 个老号
// Google#1 / Google#2 / Github#1 的 403 [11140] 反复触发渠道熔断，Google#ai /
// Google#dev 被连带 503）。现在 11140 改走**单账号**长冷却（换号即可），
// 渠道级熔断只留给真正的 11128 文案（无 11140 码）。
export const CODEBUDDY_ACCOUNT_BLOCK_CODE = "11140";
// 账号级风控不会在分钟级自愈（NAS 实测被标记账号数天持续 403）——沿用「长冷却
// + 到期单次重探」的 30 分钟档（同 BILLING_COOLDOWN_MS），避免每 2 分钟重撞。
export const CODEBUDDY_ACCOUNT_BLOCK_COOLDOWN_MS = 30 * 60 * 1000;

// 文本里是否带 11140 账号级风控码。带码的文本绝不能被 "request illegal" 那条
// 渠道级规则接走——它和 11128 缺会话头闸门的文案一字不差，区别只在码。
export function isCodeBuddyAccountBlockText(text) {
  const s = typeof text === "string" ? text : "";
  return s.includes(CODEBUDDY_ACCOUNT_BLOCK_CODE);
}

/**
 * Unified error classification rules.
 * Checked top-to-bottom: text rules first (by order), then status rules.
 * Each rule: { text?, excludeText?, status?, cooldownMs?, backoff?, channelScope?, accountScope?, riskControl?, provider? }
 *   - text: substring match (case-insensitive) on error message
 *   - excludeText: substring; when present in the message the rule does not match
 *     (lets "request illegal" stay channel-scoped for 11128 while 11140 is not)
 *   - status: HTTP status code match
 *   - cooldownMs: fixed cooldown duration
 *   - backoff: true = use exponential backoff (rate limit)
 *   - channelScope: true = the failure is a property of the CHANNEL (egress
 *     fingerprint / request shape), not of the account, so the caller must stop
 *     retrying sibling accounts and cool the whole provider down instead.
 *   - accountScope: true = the failure blocks the WHOLE account (modelLock___all)
 *     rather than only the requested model.
 *   - riskControl: true = account risk-control lock; write the recovery-probe
 *     schedule fields and keep the selection lock past the probe due time so the
 *     background probe performs the single timed retry.
 *   - provider: 限定规则只对该 provider（解析后的 id）生效——同一句错误文案
 *     在别的渠道可能是请求自身的问题，不该把账号拉进长冷却。
 */
export const ERROR_RULES = [
  // --- Text-based rules (checked first, order = priority) ---
  // 小浣熊 429/200109：「检测到异常调用或非官方客户端访问，账号已临时限制使用」
  // 是账号级风控而非普通限流，按单模型 5 分钟退避会持续撞上游并波及其它模型。
  // 锁定整账号 30 分钟；到期后由后台探测发一条极小请求验证，成功才放回轮换。
  { provider: "xiaohuanxiong", text: "200109", accountScope: true, riskControl: true, cooldownMs: XIAOHUANXIONG_RISK_COOLDOWN_MS },
  { provider: "xiaohuanxiong", text: "异常调用或非官方客户端访问", accountScope: true, riskControl: true, cooldownMs: XIAOHUANXIONG_RISK_COOLDOWN_MS },
  // codex：[1m] 长上下文请求打到没勾选该变体的账号时，后端 400 回复这句——
  // 是账号级能力问题（换号可解），但它以 400 出现会撞进下方「请求自身 4xx
  // 不冷却」的兜底分支，所以必须显式置顶并按长冷却换下一个账号（上游 9f41ee75）。
  { provider: "codex", text: "model is not supported when using codex with a chatgpt account", cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS },
  { text: "no credentials",           cooldownMs: COOLDOWN.long },
  // 网关自身「该 provider 无可用连接」的实际文案是 "No active credentials for
  // provider: <id>"——老规则只写了 "no credentials"，中间隔着 active 永远匹配
  // 不到（issue #186）。两条并存：裸 "no credentials" 继续兜上游同义文案。
  { text: "no active credentials",    cooldownMs: COOLDOWN.long },
  { text: "request not allowed",      cooldownMs: COOLDOWN.short },
  // CodeBuddy 11128 "Illegal API invocation from an unapproved channel" —
  // upstream security policy. Verified on a 4-account pool: all four answer 11128
  // with the SAME model within the same second (323–654ms), while a direct
  // single request with the identical shape returns 200. So the block is on the
  // channel, and walking the account list is what makes it worse.
  { text: "unapproved channel",       channelScope: true, cooldownMs: CHANNEL_BLOCK_MS.short },
  { text: "illegal api invocation",   channelScope: true, cooldownMs: CHANNEL_BLOCK_MS.short },
  // CodeBuddy INTL 会话头闸门（2026-10-15 起官方网关强制 X-Conversation-* 头族，
  // 11128 "conversation id missing" / "request illegal"，无头 100% 拒）：同 CN
  // unapproved channel 的渠道级语义——所有连接同秒同答，逐号重试只会放大。
  // 11128 是过载码（还承载 "first message is not system prompt" 这类 body 形状
  // 问题），所以按 provider + 文案限定，不按码分类。executor 已默认带上头族，
  // 这两条是头族回退时的防线。
  // ⚠️ "request illegal" 这条**只**在文本不含 11140 时才算渠道级（见上方
  // CODEBUDDY_ACCOUNT_BLOCK_* 注释与下方 11140 账号级规则）：403 [11140] 的
  // msg 也是 "request illegal"，但它属于单账号风控，绝不能熔断整个渠道。
  { provider: "codebuddy-intl", text: "conversation id missing", channelScope: true, cooldownMs: CHANNEL_BLOCK_MS.short },
  {
    provider: "codebuddy-intl",
    text: "request illegal",
    excludeText: CODEBUDDY_ACCOUNT_BLOCK_CODE,
    channelScope: true,
    cooldownMs: CHANNEL_BLOCK_MS.short,
  },
  // CodeBuddy 11140 账号级风控（HTTP 403 `{"code":11140,"msg":"request illegal"}`）：
  // 只锁被标记的那一个账号 30 分钟（到期单次重探），不连坐 sibling——健康的
  // Google#ai / Google#dev 照常接流。两条都带 11140 码：一条按 provider 精确
  // 限定，一条不限定 provider 兜底（另一条渠道/别名出现同码也按账号级处理，
  // 不会被任何渠道级规则接走）。
  { provider: "codebuddy-intl", text: CODEBUDDY_ACCOUNT_BLOCK_CODE, cooldownMs: CODEBUDDY_ACCOUNT_BLOCK_COOLDOWN_MS },
  { text: CODEBUDDY_ACCOUNT_BLOCK_CODE, cooldownMs: CODEBUDDY_ACCOUNT_BLOCK_COOLDOWN_MS },
  { text: "improperly formed request", cooldownMs: COOLDOWN.long },
  // Missing MiMo Desktop session is a CONFIGURATION state (executors/xiaomi-mimo.js),
  // not a transient fault: cooldown 0 = account never locked, combo falls through
  // immediately with zero wait, and the client sees the friendly message without
  // a misleading "(reset after 30s)".
  { text: "mimo desktop account",     cooldownMs: 0 },
  // CodeBuddy 11133（模型无法处理此请求 / 参数被模型方拒绝）：是特定模型的内容不兼容或模型拒识，
  // 官方建议 SWITCH_MODEL。在组合中应当立刻降级尝试下一个模型，而不锁账号。
  { text: "11133",                    cooldownMs: 0 },
  { text: "rejected by the model provider", cooldownMs: 0 },
  // CodeBuddy CN 极端载荷本地拦截：该渠道 WAF 对超大包风控，本地拦截以 400 返回。
  // 在组合降级场景中，后续候选渠道可能无此体积限制，故允许立即降级（cooldownMs: 0，不锁账号）。
  { text: "请求体积已达极端量级",     cooldownMs: 0 },
  { text: "extreme-size backstop",    cooldownMs: 0 },
  // Qoder/QwenWork executor 的**本地**解析失败：`model_config for "<key>" not yet
  // known`（executors/qoder.js:206、executors/qwenwork.js:178）—— 实时目录里没有这
  // 个 key，请求根本没发到上游。它既不是请求自身的问题（同一句话换一个组合成员、或
  // 换一个平级账号就能成——档位可见性按账号 plan/团队发布），也不是该账号的额度或
  // 故障，所以绝不能落进下面「请求自身 4xx 不降级」的短路分支。
  // 2026-12-07 NAS 用户报「组合不回退」（错误码 U99 / HTTP 400），日志实锤
  // `[COMBO] Model qw/glm-5.3-flash failed (no fallback) {"status":400}` —— 组合里
  // qwenwork 这一档卡在本地解析，第一个成员之后整轮直接终止，后面的成员一次没试。
  // 与 missing-Mimo-Desktop-session / CodeBuddy 11133 / 极端载荷本地拦截同族：
  // cooldown 0 = 不锁账号，先走完该 provider 其余账号，再顺延下一个组合成员。
  { text: "model_config for",         cooldownMs: 0 },
  // StepFun CN Step Plan 免费套餐的 403：账号未完成实名（人脸）核验，上游在放行调用
  // 之前先拒。同样是**配置状态**而非故障、也非额度问题——cooldown 0 让账号永不锁定、
  // combo 立即穿透，与上面的 missing-MiMo-Desktop-session 同族。少了这条它会落到下方
  // 通用 `{ status: 403 }`，把模型锁 2 分钟、给客户端回一个 "(reset after 2m)"，
  // 而用户无论等多久都不会自己好——出路是去实名，不是等重置。
  { text: "real-name verification",   cooldownMs: 0 },
  { text: "realname verification",    cooldownMs: 0 },
  // ModelScope 未绑定阿里云账号提示（配置状态，cooldown 0 立即穿透与提示）
  { text: "bind your alibaba cloud account", cooldownMs: 0 },
  // 上游 invalid model id / model not found / no such model：模型不存在或已下线。
  // 典型是 ModelScope 的 400 "invalid model id=<id>/kimi-k3"（日志 10:18:49）。
  // 放在 text 规则而非 status 400，避免误伤参数错误等请求自身问题。cooldown 2 分钟
  // 让后续几次请求跳过这个模型同时给用户发现/清理的窗口，与 404 规则同级。
  { text: "invalid model id",          cooldownMs: COOLDOWN.long },
  { text: "no such model",             cooldownMs: COOLDOWN.long },
  { text: "model not found",           cooldownMs: COOLDOWN.long },
  // 「仅编程客户端」型中转站的 403（issue #180，星驰 API 一族）：上游按客户端形状
  // 放行——任一编程客户端指纹（请求头或请求体任一）即 200，裸脚本/聊天形状被拒是
  // **访问策略**而非故障/额度：等多久都不会自己好，出路是给兼容节点/连接配
  // customHeaders 身份头（提示文案见 ACCESS_POLICY_403_HINT）。cooldown 0 不锁号、
  // combo 立即穿透；少了这两条会落进下方通用 { status: 403 }，锁 2 分钟、追加误导
  // 倒计时、映射成 insufficient_quota 把运维带去充值。
  { text: "编程客户端",             cooldownMs: 0 },
  { text: "programming clients",   cooldownMs: 0 },
  // Clixad 托管在 Render，Render WAF 按请求内容回 403 HTML（路径穿越、; curl … | bash、
  // JNDI、反引号+curl -fL 等字样）。是这一次请求的内容问题，不是账号：cooldown 0，不锁账号、combo 立即穿透。
  { text: "web application firewall", cooldownMs: 0 },
  // CodeBuddy INTL 转发 Google 模型的 429：Google 的原文 "usage exceeds frequency
  // limit, but don't worry, your usage will reset at 2026-12-22 23:36:08 UTC+8,
  // alternatively, you can switch to the other models…"。文案里没有 "rate limit"
  // / "too many requests" / "quota exceeded" 任何一条，旧规则表里一条都命不中，
  // 它会落进末尾 `{ status: 429, backoff: true }` 走 2s 起步的指数退避——锁几秒
  // 到几分钟就到期，然后立刻再撞同一个 429（NAS 日志 46 次
  // `locked … 1800s [429]` + 每 10 分钟一轮解/锁循环）。归到 backoff: true 后，
  // 冷却走 backoffCooldown → extractQuotaResetMs 的「绝对重置墙钟」分支
  // （24h 封顶），与 Google quotaResetDelay 同档。必须排在下面的通用 rate limit
  // 规则之前。
  { text: "usage exceeds frequency limit", backoff: true },
  // 上游突发保护（斜率限流）：RequestBurstTooFast / System protection triggered /
  // limit_burst_rate。描述的是“请求增长太快”，不是额度耗尽也不是账号问题；
  // 必须排在下方 `{ text: "rate limit", backoff: true }` 之前，否则会走指数退避
  // 把几秒即恢复的渠道长时间剔除。text 为小写子串匹配。
  //
  // 评审 P1-1：这里**不再**标 channelScope。burst 曾同时写两本账——本规则的
  // 8s 供应商冷却 + channelScope 触发的 channelBlock（首犯 60s、5 分钟内复发
  // 10min），同一次失败在面板/日志里给出两个互相矛盾的剩余时间；流内 200 burst
  // 走 errorRouter 只写前者，两者行为也不一致。现在 burst 统一只走供应商短冷却
  // 账本（8s 起、Retry-After 封顶 15s，见 errorRouter 的 burst_rate_limit），
  // channelScope 只保留给真正的形状/指纹类渠道错误（5 条）。
  { text: "requestbursttoofast",      cooldownMs: BURST_COOLDOWN_MS },
  { text: "system protection triggered", cooldownMs: BURST_COOLDOWN_MS },
  { text: "limit_burst_rate",         cooldownMs: BURST_COOLDOWN_MS },
  { text: "请求量激增",               cooldownMs: BURST_COOLDOWN_MS },
  { text: "rate limit",               backoff: true },
  { text: "too many requests",        backoff: true },
  { text: "quota exceeded",           backoff: true },
  { text: "capacity",                 backoff: true },
  { text: "overloaded",               backoff: true },
  // Google 免费层 0 配额模型（2026-11-16 NAS 实测 gemini-4-argon：三项
  // generate_content_free_tier_* 配额全部 limit: 0）。这不是「暂时超限」——
  // limit 恒为 0 意味着等多久都不会好，出路是绑付费计费。cooldown 0 立即穿透
  // 与 real-name 同族：反复重试只会反复撞墙，冷却反而掩盖真实原因（upstream
  // 原文自带 "Free Tier" + limit: 0 细节行，透传即可自行定位）。
  { text: "limit: 0",                 cooldownMs: 0 },

  // ZCode 国内线（zcode.z.ai plan 线，2026-11-29 实测错误形状，全部以 HTTP 400/405
  // + {"code":N,"msg":...} 出现——裸 400 不在 ACCOUNT_SCOPED_4XX，会撞进「请求自身
  // 4xx 不冷却」的兜底，所以三条都必须显式置顶）：
  //   1005 "exceed quota limit" —— 账号额度包用尽（GLM-5.3 不在 Start Plan 权益
  //     内也回它）。是账号级欠费：按 402 同款 30 分钟冷却换号，到期单次重探。
  { provider: "zcode-cn", text: "exceed quota limit", cooldownMs: BILLING_COOLDOWN_MS },
  //   3006 "model not allowed" —— 请求自身（未知/未注册模型 id），立即穿透换模型。
  { provider: "zcode-cn", text: "model not allowed", cooldownMs: 0 },
  //   3012 "This client is not supported"（HTTP 405）—— 出站指纹被拒。这是实现
  //     形状问题而非账号问题，逐号重试只会放大（同 CodeBuddy unapproved channel
  //     的渠道级语义），整渠道短锁。
  { provider: "zcode-cn", text: "this client is not supported", channelScope: true, cooldownMs: CHANNEL_BLOCK_MS.short },

  // --- Status-based rules (fallback when text doesn't match) ---
  { status: 401, cooldownMs: COOLDOWN.long },
  { status: 402, cooldownMs: BILLING_COOLDOWN_MS },
  { status: 403, cooldownMs: COOLDOWN.long },
  { status: 404, cooldownMs: COOLDOWN.long },
  { status: 429, backoff: true },
];

// ─── StepFun CN 实名（real-name）闸门 ──────────────────────────────────────
// StepFun CN 的 Step Plan 免费套餐在放行调用之前先要求账号完成实名（人脸）核验，
// 未完成时上游对每个请求都回 403：
//   {"error":{"message":"real-name verification is required for your free step plan
//    before calling this API. please complete face verification at
//    https://account.stepfun.com/security?action=realname","type":...}}
// 这是**账号配置状态**，不是额度、不是故障、也不是限流：等多久都不会自己好，
// 反复重试只会反复拿到同一句话。原先 10Router 原样透传这坨英文 JSON，用户看不出
// 该做什么（还容易误以为额度用完而去充值）。
//
// 正则与文案放在本模块（叶子，无 import）而不是某个 handler 里，是因为两个消费方
// 都要用：ERROR_RULES 用它把 403 从「额度/故障」重分类为「配置状态、不冷却」，
// utils/error.js 用它给客户端补可执行的出路说明。两份真相源会漂。
export const REALNAME_GATE_RE = /real-name verification|realname|\bface verification\b|实名认证|bind your alibaba cloud account/i;

// 注意 provider 键用注册表 id：调用方传入的是 resolveProviderId 之后的值。
export const REALNAME_HINT = {
  "stepfun-plan-cn":
    "StepFun CN 的 Step Plan 免费套餐要求账号先完成实名（人脸）核验，未完成时上游一律拒绝，" +
    "与本机额度、与 10Router 都无关。出路：1. 打开 " +
    "https://account.stepfun.com/security?action=realname 完成人脸核验后重试（推荐）；" +
    "2. 或改用按量计费的 stepfun-cn 渠道（扣现金/代金券，无实名要求）。" +
    "该账号不会被锁定，但在实名完成前每次调用都会得到这条提示。",
  modelscope:
    "ModelScope 魔搭要求账号先绑定阿里云账号（实名认证）才能使用免费推理 API。出路：打开 " +
    "https://modelscope.cn/my/account 完成第三方账号「阿里云」绑定后重试。",
};

export const REALNAME_HINT_GENERIC =
  "上游要求该账号先完成实名认证（real-name verification），未完成前所有调用都会被拒绝；" +
  "请按上游提示的地址完成核验后重试。";

// ─── 访问策略型 403（「仅编程客户端」族，issue #180）─────────────────────────
// 「仅编程客户端可用」的中转站对非编程客户端形状一律回 403（实测文案：「本站仅
// 支持编程客户端使用：Codex、Claude Code、OpenCode、……脚本、SDK 直连和第三方
// 聊天客户端暂不支持」）。与实名闸门同族——是**访问策略**而非故障、更非额度：
// 上游认「任一编程客户端指纹」（头或体任一即可），等多久都不会自己好。正则与
// 文案放本模块（叶子），理由同 REALNAME_GATE_RE：ERROR_RULES 与 utils/error.js
// 两个消费方共用，分家会漂。
export const ACCESS_POLICY_403_RE = /编程客户端|programming clients/i;

export const ACCESS_POLICY_403_HINT =
  "该上游是「仅编程客户端」型站点：只放行编程客户端形状的请求（请求头或请求体任一像 CLI 即可放行），" +
  "与本机额度无关，也不会锁定账号。出路不是等待或充值——给该兼容节点/连接的「自定义请求头 (customHeaders)」" +
  '加一条 CLI 身份，例如 {"originator":"codex_cli_rs","User-Agent":"codex_cli_rs/0.49.0"}' +
  "（Claude Code / OpenCode 等同理，换成对应客户端的身份头）；配置后真实编程客户端与面板「测试模型」都会放行。";

// Backward compat: COOLDOWN_MS object (used by index.js re-export)
export const COOLDOWN_MS = {
  unauthorized: COOLDOWN.long,
  paymentRequired: COOLDOWN.long,
  notFound: COOLDOWN.long,
  transient: TRANSIENT_COOLDOWN_MS,
  requestNotAllowed: COOLDOWN.short,
};
