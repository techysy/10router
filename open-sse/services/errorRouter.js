// 错误路由引擎：错误归一化 → 规则匹配 → 冷却/避让决策与供应商级冷却写入，全程 fail-open。
import { normalizeErrorSignature, extractErrorText, extractModelFromError, autoClassifyError } from "./errorSignature.js";
import { resolveBestRule } from "./ruleMatcher.js";
import { recordRuleCooldown, getProviderConsecutiveFails } from "./modelRateLimitCooldown.js";
import { OPTIMIZER_RULE_TTL, ACCOUNT_SCOPED_ERROR_CATEGORIES } from "../config/optimizerRules.js";

// 各错误类别的冷却默认参数；quota_exhausted 与 account_disabled 不被短期截断。
export const CATEGORY_COOLDOWN_DEFAULTS = Object.freeze({
  // 短时限流：基础 30s，Retry-After 与总冷却封顶 900s。
  short_rate_limit: Object.freeze({ baseSeconds: 30, retryAfterMaxSeconds: 900, maxSeconds: 900, backoffMultiplier: 2 }),
  // 配额耗尽：按上游 resetAt，封顶 24h，不套用 900s 限流封顶。
  // 额度/余额耗尽：免费额度是账号级共享资源，重试只会在分钟级反复撞同一堵墙。
  // 基础 6h（一天两次~四次），连续失败翻倍、封顶 24h；上游给出的更长 Retry-After/resetAt 仍然生效。
  quota_exhausted: Object.freeze({ baseSeconds: 21600, retryAfterMaxSeconds: 86400, maxSeconds: 86400, backoffMultiplier: 2 }),
  // 账号被风控/停用/封禁：封顶 24h，基础 1h（无上游信号时用 1h 兜底）。
  // Retry-After 特别短（如 84s）但文案暗示"几小时后恢复"的场景，
  // computeCooldownMs 会在该类别下忽略短 Retry-After，改用 baseSeconds 兜底。
  account_disabled: Object.freeze({ baseSeconds: 3600, retryAfterMaxSeconds: 86400, maxSeconds: 86400, backoffMultiplier: 2 }),
  // 排队限流：只做短退避，上游长 Retry-After 也压到 60 秒。
  queue: Object.freeze({ baseSeconds: 30, retryAfterMaxSeconds: 60, maxSeconds: 120, backoffMultiplier: 2 }),
  // 突发保护（斜率限流）：上游按“请求增长斜率”拒绝，几秒到几十秒即可回落。
  // 短冷却 8s、封顶 30s，避免用 429 的长退避把已恢复的供应商长时间锁死。
  burst_rate_limit: Object.freeze({ baseSeconds: 8, retryAfterMaxSeconds: 15, maxSeconds: 30, backoffMultiplier: 2 }),
  // 模型不存在/下线：配置态问题，长冷却（6 小时起，封顶 24 小时）。
  model_missing: Object.freeze({ baseSeconds: 21600, retryAfterMaxSeconds: 86400, maxSeconds: 86400, backoffMultiplier: 2 }),
  // 模型被上游暂停/下线：配置态但有界，10 分钟起、封顶 1 小时即可重探。
  model_unavailable: Object.freeze({ baseSeconds: 600, retryAfterMaxSeconds: 3600, maxSeconds: 3600, backoffMultiplier: 2 }),
  // 请求体超过供应商上限（413 / payload too large）：请求大小问题，不是模型故障；
  // 只做模型级短冷却，避免同一大请求反复撞同一供应商，封顶 5 分钟。
  payload_too_large: Object.freeze({ baseSeconds: 60, retryAfterMaxSeconds: 300, maxSeconds: 300, backoffMultiplier: 2 }),
  // 上游明确“该模型没有可用供应商”：与上同类，模型级有界避让，绝不按额度长冷却。
  unsupported_model: Object.freeze({ baseSeconds: 900, retryAfterMaxSeconds: 3600, maxSeconds: 3600, backoffMultiplier: 2 }),
  // 瞬时 404：网关/路径临时不可达，短冷却。
  transient_not_found: Object.freeze({ baseSeconds: 60, retryAfterMaxSeconds: 300, maxSeconds: 300, backoffMultiplier: 2 }),
  // 授权/权限失败：封顶 24h（401/403 等，优先按上游 Retry-After）。
  auth_or_forbidden: Object.freeze({ baseSeconds: 60, retryAfterMaxSeconds: 86400, maxSeconds: 86400, backoffMultiplier: 2 }),
  // 渠道级风控（unapproved channel / 渠道风控）：与账号无关，换账号无效，按供应商整组冷却。
  // 60s 起、封顶 1h，和账号层 channelBlock 的 60s→10min 升级保持同一量级。
  channel_risk: Object.freeze({ baseSeconds: 60, retryAfterMaxSeconds: 600, maxSeconds: 3600, backoffMultiplier: 2 }),
  // 凭据缺失（网关无可用连接）：配置态问题不会自行恢复，基础 1h、封顶 24h，避免每分钟重复撞 404。
  no_credentials: Object.freeze({ baseSeconds: 3600, retryAfterMaxSeconds: 86400, maxSeconds: 86400, backoffMultiplier: 2 }),
  // 传输错误：封顶 5 分钟。
  transport: Object.freeze({ baseSeconds: 15, retryAfterMaxSeconds: 300, maxSeconds: 300, backoffMultiplier: 2 }),
  // 服务端错误：封顶 10 分钟。
  server_error: Object.freeze({ baseSeconds: 15, retryAfterMaxSeconds: 600, maxSeconds: 600, backoffMultiplier: 2 }),
  // 未知类别：保守 10 分钟封顶。
  unknown: Object.freeze({ baseSeconds: 30, retryAfterMaxSeconds: 600, maxSeconds: 600, backoffMultiplier: 2 }),
});

// 读取某类别默认冷却参数，未登记类别回退 unknown。
export function getDefaultCooldownConfig(category) {
  // 命中已登记类别。
  const config = CATEGORY_COOLDOWN_DEFAULTS[category];
  // 未登记时回退 unknown 默认值。
  return config || CATEGORY_COOLDOWN_DEFAULTS.unknown;
}

// 计算冷却时长（毫秒），返回时长与决策原因。
export function computeCooldownMs({ category, extracted = {}, config, attempt = 0, nowMs = Date.now() } = {}) {
  // 缺省配置按类别默认值补齐。
  const base = config || getDefaultCooldownConfig(category);
  // 各字段转数字，非法值归零。
  const maxMs = (Number(base.maxSeconds) || 0) * 1000;
  const retryCapMs = (Number(base.retryAfterMaxSeconds) || 0) * 1000;
  const baseMs = (Number(base.baseSeconds) || 0) * 1000;
  const multiplier = Number(base.backoffMultiplier) > 0 ? Number(base.backoffMultiplier) : 2;
  // 指数退避时长，受 maxMs 封顶。
  const backoffMs = Math.min(maxMs || baseMs, baseMs * multiplier ** Math.max(0, attempt));
  // 上游 Retry-After，按类别封顶（quota 使用 24h 封顶，不被 900s 截断）。
  let retryRaw = Number(extracted.retryAfterMs) || 0;
  // account_disabled 类：上游 Retry-After 如果短于 baseMs（如 84s < 3600s），说明上游给的是
  // 账号层临时锁时长而非真正封禁时长，忽略它改用 base 兜底（1h）。
  if (category === "account_disabled" && retryRaw > 0 && retryRaw < baseMs) retryRaw = 0;
  const retryMs = retryRaw > 0 ? Math.min(retryRaw, retryCapMs || retryRaw) : 0;
  // 上游 resetAt 绝对时间与当前时间差，受 maxMs 封顶。
  const resetRaw = Number(extracted.resetAtMs) || 0;
  const resetDeltaMs = resetRaw > nowMs ? resetRaw - nowMs : 0;
  const resetMs = resetDeltaMs > 0 ? Math.min(resetDeltaMs, maxMs || resetDeltaMs) : 0;
  // 上游明确信号取较强者。
  const upstreamMs = Math.max(retryMs, resetMs);
  // 账号锁绝对时长，优先级最高且不被上游短信号覆盖。
  const accountLockMs = Number(extracted.accountLockMs) || 0;
  // 有账号锁时取账号锁与上游信号的较大值。
  if (accountLockMs > 0) {
    // 最终时长至少为账号锁。
    return { cooldownMs: Math.max(accountLockMs, upstreamMs), reason: upstreamMs > accountLockMs ? "account_lock+upstream" : "account_lock" };
  }
  // 额度耗尽：上游常给一个很短的 Retry-After（几十秒），但免费额度/余额不会在分钟级恢复，
  // 不能让它把 6h 基准压回 60s。取“指数退避”和“上游明确信号”中更长的一个，封顶 24h。
  if (category === "quota_exhausted") {
    const floored = Math.max(backoffMs, upstreamMs);
    return { cooldownMs: Math.min(floored, maxMs || floored), reason: upstreamMs >= backoffMs ? "quota_upstream" : "quota_backoff" };
  }
  // 有上游明确信号时直接采用。
  if (upstreamMs > 0) {
    // 区分来源便于日志排查。
    return { cooldownMs: upstreamMs, reason: retryMs >= resetMs ? "retry_after" : "reset_at" };
  }
  // 无明确信号走指数退避兜底。
  return { cooldownMs: backoffMs, reason: "exponential_backoff" };
}

// 需要按错误规则驱动供应商冷却/避让/排除的动作集合。
const BLOCKING_ACTIONS = new Set(["cooldown", "avoid", "exclude", "excludeAll", "pause"]);

// 自动分类器识别出的错误类别：命中通用规则时允许覆盖其类别以获得正确冷却时长。
// 加入 queue/404 分类，避免历史长冷却规则把排队限流或瞬时 404 压成长时间剔除。
const AUTO_OVERRIDE_CATEGORIES = new Set(["account_disabled", "quota_exhausted", "no_credentials", "queue", "model_missing", "model_unavailable", "unsupported_model", "transient_not_found", "burst_rate_limit", "channel_risk", "payload_too_large"]);

// 400 请求级错误允许保持冷却的持久化类别：只保留模型配置类与渠道级风控，额度/账号类一律只观察。
const PERSISTENT_400_CATEGORIES = new Set(["model_missing", "model_unavailable", "unsupported_model", "channel_risk"]);

// 模型级错误类别：作用域固定到单个模型，绝不因 400/404 点名错误锁住同供应商其他模型。
const MODEL_SCOPED_CATEGORIES = new Set(["model_missing", "model_unavailable", "unsupported_model", "payload_too_large"]);
// 整组作用域类别：即使错误文案点名了某个模型，也必须锁住该供应商的所有模型。
// - channel_risk：渠道级风控，换账号/换模型都无效；
// - quota_exhausted：免费额度/余额是账号级共享资源，兄弟模型会同样撞额度。
const GROUP_SCOPED_CATEGORIES = new Set(["channel_risk", "quota_exhausted"]);

// 400 请求级错误的冷却硬上限（1 小时）：无论规则 TTL 或 avoid 默认值多长，都收敛到有界时长。
export const MAX_400_BLOCK_MS = 60 * 60 * 1000;

// 避让/排除/暂停类动作的默认冷却上限（24 小时）。
const AVOID_DEFAULT_TTL_MS = OPTIMIZER_RULE_TTL.avoidDefaultMs;

// 读取类别对应的冷却作用域：账号级类别换账号可能恢复，其余按供应商整体处理。
export function scopeKindForCategory(category) {
  return ACCOUNT_SCOPED_ERROR_CATEGORIES.includes(String(category || "")) ? "account" : "provider";
}

// 读取冷却配置：优先 provider|category 覆盖，其次 canonical|category 覆盖，最后回退默认。
function resolveCooldownConfig(runtime, rule, normalized, category) {
  // 读取覆盖表。
  const configs = runtime?.cooldownConfigs;
  // 没有覆盖表直接使用类别默认。
  if (!configs || typeof configs !== "object") return getDefaultCooldownConfig(category);
  // 依次尝试规则 provider 与事件规范 provider。
  const keyCandidates = [`${rule.provider}|${category}`, `${normalized.providerCanonical}|${category}`];
  // 返回第一个命中的覆盖配置。
  for (const key of keyCandidates) {
    if (configs[key]) return configs[key];
  }
  // 无覆盖时回退默认。
  return getDefaultCooldownConfig(category);
}

// 计算 avoid/exclude/pause 类规则的剩余冷却时长：按规则 TTL 计算，缺省 24h，封顶 maxTtl 与 24h。
function computeRuleBlockMs(rule, nowMs) {
  // exclude/excludeAll 是“规则启用即永久排除”，不参与 avoid 的 TTL 计算。
  // 若套用 avoid 的 24h 上限，规则创建超过 24h 后会被夹到 1s，用户排除形同虚设。
  if (rule?.action === "exclude" || rule?.action === "excludeAll") return 0;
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

// 请求路径同步评估一次上游错误：返回匹配结果与冷却决策，并写入供应商级冷却；任何异常 fail-open。
export function evaluateRoutingError(input = {}, runtime = null) {
  try {
    // 未启用规则运行时直接透传。
    if (!runtime || runtime.enabled === false) return null;
    // 当前时间毫秒。
    const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    // 归一化错误签名与关键参数。
    const normalized = normalizeErrorSignature({ ...input, nowMs });
    // 读取候选集：优先调用方传入，否则仅当前模型，用于限定模型级 scope 的合法范围。
    const candidates = Array.isArray(input.candidates) && input.candidates.length
      ? input.candidates
      : (input.model ? [input.model] : []);
    // 读取规则快照。
    const rules = Array.isArray(runtime.rules) ? runtime.rules : [];
    // 匹配并按冲突优先级取最强规则；模型级规则需要当前模型参与匹配。
    const { rule, conflicts } = resolveBestRule(rules, { ...normalized, headers: input.headers, model: input.model });
    // 初始化决策与冷却记录。
    let decision = null;
    let cooldown = null;
    // 初始化冷却作用域，默认供应商级。
    let cooldownScope = "provider";
    // 初始化模型级冷却的目标模型。
    let cooldownModel = null;
    // 自动分类器结果：规则未命中时作为兜底，规则命中时用于更高严重度类别覆盖。
    const auto = autoClassifyError({ status: normalized.status, errorText: input.rawText ?? input.rawLine, body: input.body });
    // 指数退避次数：显式传入优先，否则读取该供应商上一次规则冷却后的连续失败次数。
    const requestedAttempt = Number(input.attempt);
    const attempt = Number.isFinite(requestedAttempt) && requestedAttempt >= 0
      ? Math.floor(requestedAttempt)
      : getProviderConsecutiveFails(input.model);
    // 命中规则时计算动作决策。
    if (rule) {
      // 动作与类别；模型不存在/不可用的观察类规则升级为冷却。
      let action = rule.action || rule.type || "observe";
      // 模型配置态错误（不存在/被暂停/无可用供应商）需要阻止继续撞同一模型。
      if (action === "observe" && auto && MODEL_SCOPED_CATEGORIES.has(auto.category)) action = "cooldown";
      // 通用模板可能把配置态/账号类错误归到限流等类别，自动分类更具体时以它为准。
      const category = BLOCKING_ACTIONS.has(action) && auto && AUTO_OVERRIDE_CATEGORIES.has(auto.category)
        ? auto.category
        : (rule.category || "unknown");
      // 400 请求级错误（参数错误/上下文超限等）不做额度或账号级长冷却：cooldown 一律降级为只观察。
      // 但显式 avoid/exclude/pause 表达的是“别再把这个候选派上去”，不是冷却时长；
      // 若一并降级会退化成 “failed (no fallback)”，让 gemini 这类地域/渠道 400 直接终止整个组合。
      if (action === "cooldown" && normalized.status === 400 && !PERSISTENT_400_CATEGORIES.has(category)) action = "observe";
      // 基础决策结构。
      decision = { action, category, ruleId: rule.ruleId ?? rule.id ?? null, reason: action === "observe" && rule.action !== "observe" ? "request_scoped_400" : "rule_matched", confidence: Number(rule.confidence) || 0, source: "rule" };
      // 冷却/避让类统一判定作用域：错误文本/响应体点名候选模型时只冷却该模型；
      // 模型配置类即使没有点名也固定到当前模型，避免误伤同供应商其他模型。
      if (BLOCKING_ACTIONS.has(action)) {
        // 提取统一错误文本并反查被点名的候选模型。
        const errorText = extractErrorText(input.body, input.rawText ?? input.rawLine ?? "");
        const extractedModel = extractModelFromError(errorText, input.body, candidates);
        // 渠道级风控/额度耗尽即使文案点名模型，拦截面也在供应商整组，不能缩成模型级冷却，
        // 否则同渠道/同账号的其它模型仍会被反复派上去撞同一风控或同一份额度。
        // 404 no_credentials 是“该供应商没有任何可用连接”的配置态事实，同样必须整组剔除；
        // 401 仍按账号级保留（同供应商其它账号可能可用）。
        const wholeProvider = GROUP_SCOPED_CATEGORIES.has(category)
          || (category === "no_credentials" && normalized.status === 404);
        const targetModel = wholeProvider
          ? null
          : (extractedModel || (MODEL_SCOPED_CATEGORIES.has(category) ? (input.model || null) : null));
        // 点名命中时降级为模型级冷却，否则保持供应商级。
        cooldownScope = targetModel ? "model" : "provider";
        // 记录目标模型，未命中时为 null。
        cooldownModel = targetModel;
        // 决策上暴露作用域与目标模型，便于日志、组合阻断与测试验证。
        decision.scope = cooldownScope;
        decision.model = cooldownModel;
        // cooldown 动作按类别封顶与上游信号计算时长。
        if (action === "cooldown") {
          // 读取覆盖或默认冷却配置。
          const config = resolveCooldownConfig(runtime, rule, normalized, category);
          // 计算冷却时长。
          const computed = computeCooldownMs({ category, extracted: normalized.extracted, config, attempt, nowMs });
          // 写入决策。
          decision.cooldownMs = computed.cooldownMs;
          decision.reason = computed.reason;
        } else {
          // 避让/排除/暂停类：按规则剩余 TTL 计算。
          decision.cooldownMs = computeRuleBlockMs(rule, nowMs);
          decision.reason = `${action}_rule`;
        }
        // 400 请求级错误不得把供应商/账号锁超过 1 小时（62788s 这类误触发长的收敛点）。
        if (normalized.status === 400) decision.cooldownMs = Math.min(decision.cooldownMs, MAX_400_BLOCK_MS);
      }
      // 有冷却时长且能识别模型时写入冷却，规则路径与 429 路径共用同一 scope 判定。
      if (decision.cooldownMs > 0 && input.model) {
        cooldown = recordRuleCooldown(input.model, {
          cooldownMs: decision.cooldownMs,
          category,
          status: normalized.status,
          now: nowMs,
          source: "rule_engine",
          ruleId: decision.ruleId,
          // 显式作用域来源：换账号是否有用由类别决定，供前置过滤保留/剔除兄弟账号。
          scopeKind: category === "no_credentials" && normalized.status === 404 ? "provider" : scopeKindForCategory(category),
          // 传入统一判定的作用域与目标模型。
          scope: cooldownScope,
          model: cooldownModel || undefined,
        });
      }
    } else {
      // 规则模板未命中：用内置分类器做 fallback，兜底处理持久化错误。
      const fallback = auto;
      // 分类器可能给出 cooldown/avoid（确定性模板的有界避让）或 observe（请求级参数错误）。
      const fallbackAction = fallback?.action === "avoid"
        ? "avoid"
        : fallback?.action === "cooldown"
          ? "cooldown"
          : fallback?.action === "observe"
            ? "observe"
            : null;
      // 分类器返回有效动作时，直接写入冷却（不走规则存储）。
      if (fallbackAction && input.model) {
        // 请求级参数错误：只观察、不写任何冷却，直接返回给调用方决定是否剥离参数重发。
        if (fallbackAction === "observe") {
          decision = {
            action: "observe",
            category: fallback.category,
            ruleId: null,
            reason: fallback.reason,
            confidence: 0.9,
            cooldownMs: 0,
            scope: "request",
            model: null,
            source: "auto",
            autoClassified: true,
          };
        } else if (normalized.status === 400 && ACCOUNT_SCOPED_ERROR_CATEGORIES.includes(fallback.category)) {
          decision = {
            action: "observe",
            category: fallback.category,
            ruleId: null,
            reason: "request_scoped_400",
            confidence: 0.9,
            source: "auto",
            autoClassified: true,
          };
        } else {
          // 分类 → 配置 → 时长，复用规则路径的同一套管道。
          const config = getDefaultCooldownConfig(fallback.category);
          const computed = computeCooldownMs({ category: fallback.category, extracted: normalized.extracted, config, attempt, nowMs });
          // 确定性模板给出的有界 TTL 优先：avoid 不再落到 24h 默认值，超时类按配置时长。
          const templateMs = Number(fallback.ttlMs) > 0 ? Math.round(Number(fallback.ttlMs)) : 0;
          let cooldownMs = templateMs > 0
            ? templateMs
            : (fallbackAction === "avoid" ? MAX_400_BLOCK_MS : computed.cooldownMs);
          // 400 请求级错误统一收敛到 1 小时以内。
          if (normalized.status === 400) cooldownMs = Math.min(cooldownMs, MAX_400_BLOCK_MS);
          // 统一判定作用域：文本点名候选模型时只冷却该模型；模板声明 model 时固定到当前模型。
          const errorText = extractErrorText(input.body, input.rawText ?? input.rawLine ?? "");
          const extractedModel = extractModelFromError(errorText, input.body, candidates);
          const targetModel = GROUP_SCOPED_CATEGORIES.has(fallback.category)
            || (fallback.category === "no_credentials" && normalized.status === 404)
            ? null
            : (extractedModel || (fallback.scope === "model" ? input.model : null));
          const scope = targetModel ? "model" : "provider";
          // 写入冷却，标记来源为 auto_classifier；首字节超时保留独立来源便于排查。
          cooldown = recordRuleCooldown(input.model, {
            cooldownMs,
            category: fallback.category,
            status: normalized.status,
            now: nowMs,
            source: fallback.reason === "auto:first_byte_timeout" ? "first_byte_timeout" : "auto_classifier",
            // 自动分类没有 ruleId 字段。
            scopeKind: fallback.category === "no_credentials" && normalized.status === 404 ? "provider" : scopeKindForCategory(fallback.category),
            scope,
            model: targetModel || undefined,
          });
          // 组装决策结构（rule=null 但 decision 有值，宿主能识别这是自动分类兜底）。
          decision = {
            action: fallbackAction,
            category: fallback.category,
            ruleId: null,
            reason: fallback.reason,
            confidence: 0.9,
            cooldownMs,
            scope,
            model: targetModel,
            // 新入口用 source 区分决策来源；autoClassified 保留给旧调用方。
            source: "auto",
            autoClassified: true,
          };
        }
      }
    }
    // 组装结果。matched=true 表示规则模板命中；autoClassified 兜底时 matched 仍为 false，
    // 但 decision 和 cooldown 有值——宿主 handleRuleEngineOutcome 已兼容 decision!=null 的情况。
    const result = { matched: Boolean(rule), rule: rule || null, decision, signature: normalized.signature, normalized, conflicts, cooldown, source: decision?.source || "none" };
    // 通知宿主记录命中/未知队列/日志/错误事件；回调异常不影响路由。
    if (typeof runtime.onResult === "function") {
      try {
        runtime.onResult({ input, result });
      } catch {
        // 宿主回调失败忽略。
      }
    }
    // 返回评估结果。
    return result;
  } catch (error) {
    // 读取/匹配异常也通知宿主一次未命中，让宿主可以立即异步解析；回调异常同样忽略。
    try {
      if (typeof runtime?.onResult === "function") {
        runtime.onResult({ input, result: { matched: false, rule: null, decision: null, failedOpen: true, source: "failed_open", error: error?.message || String(error) } });
      }
    } catch {
      // 宿主回调失败不影响 fail-open。
    }
    // fail-open：规则引擎任何异常都不阻塞主路由。
    return null;
  }
}
