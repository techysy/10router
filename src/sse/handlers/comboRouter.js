// Combo `router` strategy orchestration (issue #73).
//
// One System One decision call picks WHICH member answers, then the chosen
// member runs the normal chat pipeline. Every failure mode degrades to the
// untouched fallback order — the extra call must never take availability down
// with it (无决策模型可用时静默降级, per the issue's acceptance list).
//
// The pure payload/parse/guard core lives engine-side in
// open-sse/services/combo/router.js; this file only drives the decision
// through the same lane handleSystemone uses.

import { getProviderCredentials, clearAccountError } from "../services/auth.js";
import { getModelInfo } from "../services/model.js";
import { handleSystemoneCore } from "open-sse/handlers/systemoneCore.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { saveRequestUsage } from "@/lib/usageDb.js";
import { inspectModelRateLimits } from "open-sse/services/modelRateLimitCooldown.js";
import { filterDisabledComboModels } from "open-sse/services/combo.js";
import {
  buildRouterDecisionPayload,
  parseRouterDecisionResult,
  parseRouterDecisionMeta,
  guardRouterPick,
} from "open-sse/services/combo/router.js";
import {
  isDecisionComboRef,
  resolveDecisionComboMembers,
  resolveDecisionComboStrategy,
  rotateDecisionComboMembers,
  loadDecisionComboSettingsSafe,
} from "../services/decisionCombo.js";
import * as log from "../utils/logger.js";

// 决策模式：决策模型不稳定时不应停留在请求关键路径上（4028 突发保护问题的
// 结构根因——决策调用是每个请求多出的一次上游调用，且自身无冷却感知）。
//   "off"（默认）：原始 fallback，保持既有用户行为不变；
//   "cached_decision"（需显式开启）：决策结果缓存延迟生效，当前请求不等实时决策；
//   "sync_gated"（需显式开启）：同步决策 + 三重刹车（并发闸门 / 冷却感知 / 失败分类日志）；
//   "health_rank"（需显式开启）：完全不调用决策模型，仅健康/冷却排序。
// 环境变量 COMBO_ROUTER_DECISION_MODE 覆盖，非法值回退默认 off。
const DECISION_MODE = (() => {
  // 读取环境变量并清理。
  const raw = String(process.env.COMBO_ROUTER_DECISION_MODE || "").trim().toLowerCase();
  // 只在四个已知模式中选择。
  return ["cached_decision", "sync_gated", "health_rank", "off"].includes(raw) ? raw : "off";
})();

// 读取当前决策模式，供宿主层分发。
export function getDecisionMode() {
  return DECISION_MODE;
}

// 单供应商决策调用的并发上限：超过即跳过决策（不排队），避免 N 个并发请求
// 产生 N 次决策调用把上游突发保护打满。
const MAX_DECISION_INFLIGHT = (() => {
  // 读取环境变量。
  const raw = parseInt(process.env.COMBO_ROUTER_DECISION_MAX_INFLIGHT, 10);
  // 非法值使用默认 2。
  return Number.isFinite(raw) && raw >= 0 ? raw : 2;
})();

// 决策调用的在途计数：providerId -> 当前并发决策数。
const decisionInflight = new Map();

// 决策缓存：cacheKey -> { picked, at }。cacheKey 承载请求特征指纹，
// 让“特征相似的请求”复用上一次决策结果，而不是每个请求都实时决策。
const decisionCache = new Map();

// 决策缓存 TTL：5 分钟。决策模型不稳定时缓存把延迟移出关键路径。
const DECISION_CACHE_TTL_MS = 5 * 60_000;

// 命中后的后台刷新节流：同一 key 至少间隔 60s 才重新问一次决策模型。
// 缓存 key 稳定之后若仍每次命中都刷新，等于每个请求照旧多打一次决策模型，
// 缓存只省了等待没省调用；60s 让决策既跟得上健康/轮转变化又不刷屏。
const DECISION_CACHE_REFRESH_MS = 60_000;

// 后台刷新去重表：同一 cacheKey 只允许一个刷新在飞，避免并发请求重复触发。
const refreshingCacheKeys = new Set();

// 突发保护类错误文本：斜率限流（RequestBurstTooFast / System protection
// triggered 等），上游按“请求增长斜率”而非“绝对配额”拒绝。
const BURST_RATE_LIMIT_RE = /request\s*burst|system\s*protection\s*(?:triggered|trigger)|limit[\s_-]?burst[\s_-]?rate|突发|请求量激增/i;

// 从完整模型 ID 中提取供应商段（“provider/model” 取 provider）。
export function providerOf(modelStr) {
  // 空值返回空串。
  return String(modelStr || "").split("/")[0] || "";
}

// 决策调用失败分类：429 / burst / 网络错误 / 其余状态码。
function classifyDecisionFailure(status, text) {
  // 统一错误文本为字符串。
  const t = String(text || "");
  // 429 状态直接按限流分类。
  if (Number(status) === 429) return "429";
  // 突发保护文本优先识别为 burst。
  if (BURST_RATE_LIMIT_RE.test(t)) return "burst";
  // 网络级错误单独分类。
  if (/econnreset|econnrefused|etimedout|socket\s*hang\s*up/i.test(t)) return "network";
  // 其余带状态码返回状态码。
  return status ? String(status) : "unknown";
}

// 提取请求体中声明的工具名列表（缓存指纹用，不需引擎级精确度）。
function toolNamesFromBody(body) {
  // 读取工具数组。
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  // 提取函数名并过滤空值。
  return tools.map((t) => t?.function?.name || t?.name || "").filter(Boolean);
}

// 提取请求内容形态（缓存指纹用）：图像/音频/文件决定哪些成员有能力应答，
// 是「谁能答」的稳定维度；具体措辞不是。
function contentKindsFromBody(body) {
  // 形态集合。
  const kinds = new Set();
  // 读取消息数组。
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  // 逐条消息扫描内容块类型。
  for (const message of messages) {
    // 只处理数组形态的多模态内容。
    if (!Array.isArray(message?.content)) continue;
    // 逐块识别类型。
    for (const block of message.content) {
      // 图像类。
      if (block?.type === "image_url" || block?.type === "input_image") kinds.add("image");
      // 音频类。
      else if (block?.type === "input_audio" || block?.type === "audio") kinds.add("audio");
      // 文件类。
      else if (block?.type === "file" || block?.type === "input_file") kinds.add("file");
    }
  }
  // 排序后拼接，保证 key 稳定。
  return [...kinds].sort().join("+");
}

// 构造决策缓存 key：只取稳定的请求形态维度——组合、决策模型、流式、内容形态、
// 工具集。故意不纳入两类高噪声维度：
//   1) 最后一轮用户文本：逐轮变化，原实现因此 100% cache_miss；
//   2) 候选集指纹：router 的 candidates 是 L2+供应商轮转后的 top-K 切片，
//      ring 每次请求都推进，集合反复变化，放进 key 同样永远 miss。
// 决策的语义安全改由读取时的成员校验保证：picked 必须仍在当前候选池内
//（见 readCachedDecision），所以候选集变化时旧 pick 自然失效、触发后台刷新。
function decisionCacheKey(opts) {
  // 请求体。
  const body = opts?.body || {};
  // 工具名排序后拼接，同一会话工具集稳定有利于命中。
  const tools = toolNamesFromBody(body).sort().join(",");
  // 请求内容形态：图像/音频/文件决定哪些成员有能力应答。
  const contentKinds = contentKindsFromBody(body);
  // 区分流式与非流式，决策语义不同。
  const streaming = body?.stream === true ? "s" : "ns";
  // 组合与决策模型：不同组合/决策模型不能共用同一条决策。
  const combo = String(opts?.comboName || "");
  const routerModel = String(opts?.routerModel || "");
  // 拼接为缓存键。
  return `${combo}|${routerModel}|${streaming}|${contentKinds}|${tools}`;
}

// 把指定供应商的候选整体置后（保留 fallback 能力，只是不再优先试探）。
// 用于“决策失败后第一个主调用不撞同一突发渠道”的降级路径。
export function excludeProvider(models, providerId) {
  // 供应商未知时保持原顺序。
  if (!providerId) return models;
  // 目标供应商的前缀。
  const prefix = `${providerId}/`;
  // 拆出同供应商成员。
  const same = models.filter((m) => String(m).startsWith(prefix));
  // 拆出其余成员。
  const rest = models.filter((m) => !String(m).startsWith(prefix));
  // 没有同供应商成员时保持原顺序；否则同供应商整体后置。
  return rest.length ? [...rest, ...same] : models;
}

// 按健康/冷却状态重排候选：冷却中的成员整体置后（保持 healthy 内部顺序），
// 全部冷却且不允许兜底时保持原样，让上层 fallback 决定是否快速失败。
export function rankCandidatesByHealth(candidates, options = {}) {
  // 读取候选列表。
  const models = Array.isArray(candidates) ? candidates : [];
  // 空列表直接返回。
  if (!models.length) return models;
  // 用引擎冷却判定：available 为可用集合。
  const inspection = inspectModelRateLimits(models, options.policy || { enabled: true });
  // 全部冷却且不允许兜底时保持原顺序，交由组合层快速失败。
  if (inspection.allCooling && !inspection.fallbackAllowed) return models;
  // 可用集合转 Set 便于 O(1) 判断。
  const available = new Set(inspection.available);
  // 健康成员（可用）保持传入内部顺序。
  const healthy = models.filter((m) => available.has(m));
  // 冷却成员整体后置。
  const cooling = models.filter((m) => !available.has(m));
  // 返回健康在前、冷却在后的顺序。
  return [...healthy, ...cooling];
}

// 读取决策缓存并过滤：缓存命中但 picked 已不在候选池、或已冷却时视为无效。
function readCachedDecision(opts) {
  // 构造缓存键。
  const key = decisionCacheKey(opts);
  // 读取缓存项。
  const entry = decisionCache.get(key);
  // 无缓存直接返回 null。
  if (!entry) return null;
  // TTL 过期则清理并返回 null。
  if (Date.now() - entry.at > DECISION_CACHE_TTL_MS) {
    decisionCache.delete(key);
    return null;
  }
  // 缓存 picked 必须仍在当前候选池内（优先完整 optimizedModels，缺省退回本轮 candidates）。
  // 不要求它还在 top-K 切片里：切片随供应商轮转每次都在变，钉死它会重新制造 100% miss。
  const pool = Array.isArray(opts.optimizedModels) && opts.optimizedModels.length > 0
    ? opts.optimizedModels
    : (Array.isArray(opts.candidates) ? opts.candidates : []);
  if (!pool.includes(entry.picked)) {
    decisionCache.delete(key);
    return null;
  }
  // 缓存 picked 已进入冷却时视为无效（不删缓存，等待后台刷新覆盖）。
  const inspection = inspectModelRateLimits([entry.picked], { enabled: true });
  // 冷却命中且不允许兜底时返回 null。
  if (inspection.allCooling && !inspection.fallbackAllowed) return null;
  // 返回有效缓存决策与已缓存时长（用于后台刷新节流）。
  return { picked: entry.picked, ageMs: Date.now() - entry.at };
}

// 后台刷新决策缓存：fire-and-forget，不阻塞当前请求；同样受并发闸门约束，
// 避免后台刷新成为新的突发源。同一 cacheKey 只允许一个刷新在飞。
function refreshDecisionCacheInBackground(opts) {
  // 构造缓存键。
  const key = decisionCacheKey(opts);
  // 已有刷新在飞时直接跳过（去重）。
  if (refreshingCacheKeys.has(key)) return;
  // 标记该 key 开始刷新。
  refreshingCacheKeys.add(key);
  // 走带闸门的决策调用，成功且 picked 有效时写缓存。
  // 后台刷新用独立标签，避免与当前请求的 router 日志混排后无法区分“谁在决策”。
  runRouterDecisionGate({ ...opts, logTag: "ROUTER" })
    .then((result) => {
      // 决策有效时写入缓存。
      if (result?.picked) decisionCache.set(key, { picked: result.picked, at: Date.now() });
    })
    .catch(() => null)
    .finally(() => refreshingCacheKeys.delete(key));
}

// Member capability cards for the decision `state`: resolved caps + context
// when the catalog knows the id, bare id otherwise. Fail-open per member — a
// model we cannot resolve still participates as a plain option.
async function resolveMemberCaps(memberId) {
  try {
    const info = await getModelInfo(memberId);
    if (!info?.provider) return null;
    const caps = getCapabilitiesForModel(info.provider, info.model);
    if (!caps) return null;
    return {
      name: info.model,
      provider: info.provider,
      model: info.model,
      vision: !!caps.vision,
      tools: !!caps.tools,
      pdf: !!caps.pdf,
      search: !!caps.search,
      contextWindow: caps.contextWindow || 0,
    };
  } catch {
    return null;
  }
}

// Live 7d health from the usage dashboard (same rows the Node Health page
// shows), keyed by provider|model. Fail-open + snapshot read: a slow or
// broken DB never blocks the decision — members without data simply render
// "no recent traffic data" on their card. Memoized per process (the dashboard
// query is heavier than the decision itself); 60s TTL keeps it fresh enough.
let healthCache = { at: 0, byKey: new Map() };
const HEALTH_TTL_MS = 60_000;
// 健康看板的样本门槛：从 10 降到 5。被突发保护反复击中的成员成功样本累积很慢，
// 门槛过高会让它在决策卡片上长期“无数据”而隐身（与真正冷成员无法区分）。
const HEALTH_MIN_REQUESTS = (() => {
  // 读取环境变量覆盖。
  const raw = parseInt(process.env.COMBO_HEALTH_MIN_REQUESTS, 10);
  // 合法正整数使用环境值，否则默认 5。
  return Number.isFinite(raw) && raw > 0 ? raw : 5;
})();
async function resolveMemberHealth() {
  if (Date.now() - healthCache.at < HEALTH_TTL_MS) return healthCache.byKey;
  try {
    const { getUsageDashboard } = await import("../../lib/usageDb.js");
    const dash = await getUsageDashboard({ minRequests: HEALTH_MIN_REQUESTS });
    const byKey = new Map();
    for (const m of dash.models || []) {
      byKey.set(`${m.provider}|${m.model}`, { health: m.score, successRate: m.successRate });
    }
    healthCache = { at: Date.now(), byKey };
  } catch {
    // stale cache is better than nothing; otherwise cold
  }
  return healthCache.byKey;
}

// The decision is best-effort by contract: any throw, timeout, non-success,
// or off-catalog answer becomes null so the caller proceeds with the normal
// fallback rotation. Never let the router lane answer 4xx for a combo request.
//
// The decision sits in front of the member's first token, so it runs under
// its own tight budget (env: COMBO_ROUTER_DECISION_TIMEOUT_MS, default 12s) —
// much shorter than the upstream FETCH_CONNECT_TIMEOUT_MS. A slow decision is
// a fallback, not a stalled combo. 12s gives the decision model enough room
// for a normal System One call while still handing off well before 60s.
const DECISION_TIMEOUT_MS = (() => {
  // 读取环境变量覆盖值。
  const raw = parseInt(process.env.COMBO_ROUTER_DECISION_TIMEOUT_MS, 10);
  // 合法正整数使用环境值，否则默认 12s（原 8s 对正常决策调用偏紧）。
  return Number.isFinite(raw) && raw > 0 ? raw : 12000;
})();

// 决策组合成员单次调用上限（issue #266）：防止首成员挂死吃满 12s 总预算导致
// 后续成员无 failover 机会。总预算仍受 DECISION_TIMEOUT_MS 约束。
const DECISION_MEMBER_TIMEOUT_MS = (() => {
  const raw = parseInt(process.env.COMBO_ROUTER_DECISION_MEMBER_TIMEOUT_MS, 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 6000;
})();

function withDecisionTimeout(promise, state, logTag) {
  let timer;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => {
      // 预算到点：标记已放弃，抑制迟到决策的成功日志与记账。
      state.abandoned = true;
      log.warn(logTag, "router: decision budget exceeded, abandoned");
      resolve(null);
    }, DECISION_TIMEOUT_MS);
  });
  return Promise.race([promise, budget]).finally(() => clearTimeout(timer));
}

function withMemberTimeout(promise, memberState, timeoutMs, logTag, memberId) {
  let timer;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => {
      memberState.abandoned = true;
      log.warn(logTag, `router-combo: member '${memberId}' timed out after ${timeoutMs}ms, trying next`);
      resolve({ ok: false, reason: "timeout" });
    }, timeoutMs);
  });
  return Promise.race([promise, budget]).finally(() => clearTimeout(timer));
}

// Compute per-member timeout so hung seats never starve subsequent combo members
// while honoring DECISION_MEMBER_TIMEOUT_MS and the remaining total budget.
function computeMemberTimeoutMs(remainingMs, remainingCount) {
  if (remainingCount <= 1) return Math.max(1, remainingMs);
  return Math.min(DECISION_MEMBER_TIMEOUT_MS, Math.max(1, Math.ceil(remainingMs / remainingCount)));
}

// Exported entry: the race above turns a hung decision into a null → fallback.
export function runRouterDecision(opts) {
  // 超时后内部决策可能仍在执行，共享 abandoned 标志供 decisionOnce 检查。
  const state = { abandoned: false };
  return withDecisionTimeout(decisionOnce(opts, state), state, opts?.logTag || "COMBO");
}

// Diagnostic entry: returns the picked member plus confidence metadata without
// altering routing behavior (used by POST /api/combos/[id]/diagnose).
export function runRouterDecisionWithMeta(opts) {
  const state = { abandoned: false };
  return withDecisionTimeout(decisionOnce({ ...opts, includeMeta: true }, state), state, opts?.logTag || "COMBO");
}

async function buildDecisionPayloadOnce({ body, effectiveCandidates, requiredCapabilities }) {
  // Resolve per-member cards in parallel before building the payload (async
  // here, the builder stays a pure sync function over the resolver result).
  // Live 7d health rides along on each card when this instance has traffic.
  const [healthByKey, cards] = await Promise.all([
    resolveMemberHealth(),
    Promise.all(effectiveCandidates.map(async (m) => [m, (await resolveMemberCaps(m)) || {}])),
  ]);
  const capsMap = new Map();
  for (const [m, card] of cards) {
    const health = card.provider ? healthByKey.get(`${card.provider}|${card.model}`) : null;
    capsMap.set(m, health ? { ...card, ...health } : card);
  }
  return buildRouterDecisionPayload(
    body,
    effectiveCandidates,
    (id) => capsMap.get(id) || null,
    { requiredCapabilities },
  );
}

async function invokeDecisionMember({
  memberId,
  payload,
  effectiveCandidates,
  logTag,
  apiKey,
  endpoint,
  includeMeta,
  modelRateLimitPolicy,
  applyGate = false,
  outerState,
  memberState,
}) {
  let inflightProvider = null;
  const isAbandoned = () => outerState.abandoned || memberState.abandoned;
  try {
    const modelInfo = await getModelInfo(memberId);
    if (!modelInfo?.provider) {
      log.warn(logTag, `router: unknown routerModel '${memberId}', using fallback order`);
      return { ok: false, reason: "unknown_model" };
    }
    const canonicalMember = `${modelInfo.provider}/${modelInfo.model}`;

    if (applyGate) {
      const cooling = inspectModelRateLimits([canonicalMember], modelRateLimitPolicy || { enabled: true });
      if (cooling.allCooling && !cooling.fallbackAllowed) {
        log.warn(logTag, `router-combo: gate skipped cooling member '${canonicalMember}'`);
        return { ok: false, reason: "router_cooling" };
      }
      const providerId = modelInfo.provider;
      const inflight = decisionInflight.get(providerId) || 0;
      if (inflight >= MAX_DECISION_INFLIGHT) {
        log.warn(logTag, `router-combo: gate skipped '${canonicalMember}' (provider ${providerId} inflight=${inflight} >= ${MAX_DECISION_INFLIGHT})`);
        return { ok: false, reason: "decision_gate" };
      }
      decisionInflight.set(providerId, inflight + 1);
      inflightProvider = providerId;
    }

    const decisionBody = { ...payload, model: canonicalMember };
    const credentials = await getProviderCredentials(modelInfo.provider, new Set(), modelInfo.model);
    if (isAbandoned()) return { ok: false, reason: "abandoned" };
    if (!credentials || credentials.allRateLimited || credentials.portalOnlyChat) {
      log.warn(logTag, `router: no usable credentials for ${memberId}, using fallback order`);
      return { ok: false, reason: "no_credentials" };
    }

    const result = await handleSystemoneCore({
      body: decisionBody,
      modelInfo: { provider: modelInfo.provider, model: modelInfo.model },
      credentials,
      log,
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, modelInfo.model);
      },
    });

    // 已超时放弃的决策即使内部完成，也不再打印成功日志或写成功记账。
    if (isAbandoned()) return { ok: false, reason: "abandoned" };

    if (!result?.success) {
      // 决策调用失败：分类日志区分 burst / 429 / network / 其余状态码，
      // 让日志能回答“决策阶段是否已先撞突发保护”。
      const kind = classifyDecisionFailure(result?.status, result?.error || "");
      log.warn(logTag, `router: decision failed (kind=${kind} status=${result?.status}: ${String(result?.error || "unknown").slice(0, 200)}), using fallback order`);
      return { ok: false, reason: "decision_failed" };
    }

    const decisionJson = await result.response.json().catch(() => null);
    // 解析响应期间若预算已到点，同样放弃记账与后续成功日志。
    if (isAbandoned()) return { ok: false, reason: "abandoned" };

    // The decision is a real upstream call — put it in the usage ledger so the
    // "+1 call per request" cost of the router lane is visible in the same
    // places every other spend is (issue #73, design point 4).
    if (result.usage) {
      saveRequestUsage({
        provider: modelInfo.provider,
        model: modelInfo.model,
        connectionId: credentials.connectionId,
        apiKey,
        endpoint,
        tokens: {
          ...result.usage,
          total_tokens: result.usage.prompt_tokens + result.usage.completion_tokens,
        },
        status: "success",
      }).catch(() => {});
    }

    const picked = parseRouterDecisionResult(decisionJson);
    const guarded = guardRouterPick(picked, effectiveCandidates);
    if (!guarded) {
      log.warn(logTag, `router: decision picked '${picked ?? "(unparsable)"}' outside the candidate set, using fallback order`);
      return { ok: false, reason: "off_catalog" };
    }

    if (applyGate) {
      const pickedCooling = inspectModelRateLimits([guarded], modelRateLimitPolicy || { enabled: true });
      if (pickedCooling.allCooling && !pickedCooling.fallbackAllowed) {
        log.warn(logTag, `router: gate rejected picked ${guarded} (cooling), using fallback order`);
        return { ok: false, reason: "invalid_pick_cooling" };
      }
    }

    // Confidence + runner-up are logging-only: "→ A" alone cannot tell a
    // 0.98 certainty from a 0.34 coin-flip, and a combo's picks being unstable
    // is exactly what you look for when tuning one. A missing meta block never
    // changes the outcome.
    const meta = parseRouterDecisionMeta(decisionJson);
    let detail = "";
    if (meta) {
      const parts = [];
      if (meta.confidence != null) parts.push(`conf ${meta.confidence.toFixed(2)}`);
      if (meta.runnerUp) {
        parts.push(`next ${meta.runnerUp}${meta.runnerUpP != null ? ` ${meta.runnerUpP.toFixed(2)}` : ""}`);
      }
      if (parts.length) detail = ` (${parts.join(", ")})`;
    }
    log.info(logTag, `router: ${memberId} → ${guarded} of ${effectiveCandidates.length} candidates${detail}`);
    return {
      ok: true,
      value: includeMeta ? { picked: guarded, meta, candidateCount: effectiveCandidates.length } : guarded,
    };
  } catch (e) {
    // Router is advisory — swallow everything (including JSON read failures).
    // 已放弃的决策不再输出迟到错误日志，避免与 degraded 日志重复。
    if (!isAbandoned()) log.warn(logTag, `router: decision errored (${e?.message || e}), using fallback order`);
    return { ok: false, reason: "decision_error" };
  } finally {
    if (inflightProvider) {
      decisionInflight.set(inflightProvider, Math.max(0, (decisionInflight.get(inflightProvider) || 1) - 1));
    }
  }
}

async function decisionOnce({
  routerModel,
  body,
  candidates,
  logTag = "COMBO",
  apiKey = null,
  endpoint = "/v1/chat/completions",
  disabledModels = null,
  globalDisabledByProvider = null,
  requiredCapabilities = null,
  includeMeta = false,
  modelRateLimitPolicy = null,
  settings = null,
  applyGate = false,
  returnGateResult = false,
}, state = { abandoned: false }) {
  const finishNull = (reason = "decision_failed") => (returnGateResult ? { picked: null, degradedReason: reason } : null);
  try {
    if (!routerModel) {
      log.warn(logTag, "router: no routerModel configured, using fallback order");
      return finishNull("no_input");
    }
    const deduped = [...new Set((Array.isArray(candidates) ? candidates : []).filter((c) => typeof c === "string" && c.trim()))];
    const effectiveCandidates = (disabledModels || globalDisabledByProvider)
      ? filterDisabledComboModels(deduped, disabledModels, globalDisabledByProvider)
      : deduped;
    if (!effectiveCandidates.length) {
      log.warn(logTag, "router: empty candidate list after filtering, using fallback order");
      return finishNull("no_input");
    }

    // Issue #266: decision slot accepts a combo name (expanded + rotated per call).
    if (isDecisionComboRef(routerModel)) {
      const members = await resolveDecisionComboMembers(routerModel, { log, logTag });
      if (members === null) {
        log.warn(logTag, `router: unknown routerModel '${routerModel}', using fallback order`);
        return finishNull("unknown_model");
      }
      if (members.length === 0) {
        log.warn(logTag, `router-combo: '${routerModel}' has no eligible members, using fallback order`);
        return finishNull("empty_combo");
      }
      if (state.abandoned) return finishNull("timeout");

      const effectiveSettings = settings || (await loadDecisionComboSettingsSafe());
      const strategy = resolveDecisionComboStrategy(routerModel, effectiveSettings);
      const orderedMembers = rotateDecisionComboMembers(routerModel, members, strategy);
      const payload = await buildDecisionPayloadOnce({ body, effectiveCandidates, requiredCapabilities });
      if (state.abandoned) return finishNull("timeout");

      const deadline = Date.now() + DECISION_TIMEOUT_MS;
      let lastReason = "decision_failed";
      for (let i = 0; i < orderedMembers.length; i += 1) {
        if (state.abandoned) return finishNull("timeout");
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          log.warn(logTag, `router-combo: '${routerModel}' total budget exhausted before member ${i + 1}/${orderedMembers.length}`);
          return finishNull("timeout");
        }
        const memberId = orderedMembers[i];
        const memberTimeoutMs = computeMemberTimeoutMs(remainingMs, orderedMembers.length - i);
        const memberState = { abandoned: false };
        const outcome = await withMemberTimeout(
          invokeDecisionMember({
            memberId,
            payload,
            effectiveCandidates,
            logTag,
            apiKey,
            endpoint,
            includeMeta,
            modelRateLimitPolicy,
            applyGate,
            outerState: state,
            memberState,
          }),
          memberState,
          memberTimeoutMs,
          logTag,
          memberId,
        );
        if (state.abandoned) return finishNull("timeout");
        if (outcome?.ok) {
          if (i > 0) {
            log.info(logTag, `router-combo: '${routerModel}' served by ${memberId} after ${i} failover(s)`);
          }
          return returnGateResult ? { picked: outcome.value, degradedReason: null } : outcome.value;
        }
        lastReason = outcome?.reason || "decision_failed";
      }
      log.warn(logTag, `router-combo: '${routerModel}' all ${orderedMembers.length} member(s) failed, using fallback order`);
      return finishNull(lastReason);
    }

    const singleModelInfo = await getModelInfo(routerModel);
    if (!singleModelInfo?.provider) {
      log.warn(logTag, `router: unknown routerModel '${routerModel}', using fallback order`);
      return finishNull("unknown_model");
    }

    const payload = await buildDecisionPayloadOnce({ body, effectiveCandidates, requiredCapabilities });
    if (state.abandoned) return finishNull("timeout");
    const outcome = await invokeDecisionMember({
      memberId: routerModel,
      payload,
      effectiveCandidates,
      logTag,
      apiKey,
      endpoint,
      includeMeta,
      modelRateLimitPolicy,
      applyGate: false,
      outerState: state,
      memberState: { abandoned: false },
    });
    if (outcome?.ok) {
      return returnGateResult ? { picked: outcome.value, degradedReason: null } : outcome.value;
    }
    return finishNull(outcome?.reason || "decision_failed");
  } catch (e) {
    if (!state.abandoned) log.warn(logTag, `router: decision errored (${e?.message || e}), using fallback order`);
    return finishNull("decision_error");
  }
}

// 带三重刹车的决策入口（供 sync_gated 与后台刷新共用）：
//   1) 决策前冷却感知：决策模型所在供应商/模型整体冷却中 → 跳过决策调用；
//   2) 并发闸门：同供应商的决策在途并发超过阈值 → 跳过（不排队）；
//   3) 决策结果冷却校验：决策选中了已冷却成员 → 视为无效决策降级。
// 返回 { picked: 决策选中的成员 | null, degradedReason: 跳过/失败原因 | null }。
// 任何情况都不抛异常——router 是 advisory，闸门判定失败也是降级。
export function runRouterDecisionGate({ routerModel, body, candidates, logTag = "COMBO", apiKey = null, endpoint = "/v1/chat/completions", modelRateLimitPolicy = null, settings = null } = {}) {
  // 前置条件缺失时直接返回空决策，不发起调用。
  if (!routerModel || !candidates?.length) {
    // 记录缺失原因。
    log.warn(logTag, "router: gate skipped (no router model or candidates)");
    // 返回空决策。
    return Promise.resolve({ picked: null, degradedReason: "no_input" });
  }
  // 组合决策位（issue #266）：冷却与并发闸门必须作用在展开后的真实成员供应商上，
  // 而非把组合名本身当成 providerId。
  if (isDecisionComboRef(routerModel)) {
    const state = { abandoned: false };
    return withDecisionTimeout(
      decisionOnce(
        {
          routerModel,
          body,
          candidates,
          logTag,
          apiKey,
          endpoint,
          modelRateLimitPolicy,
          settings,
          applyGate: true,
          returnGateResult: true,
        },
        state,
      ),
      state,
      logTag,
    ).then((res) => (res && typeof res === "object" ? res : { picked: null, degradedReason: "decision_failed" }));
  }
  // 刹车 1：决策前冷却感知。决策模型所在供应商/模型已被限流冷却时，
  // 决策调用本身就可能是第一个撞突发保护的请求，直接跳过。
  const decisionCooling = inspectModelRateLimits([routerModel], modelRateLimitPolicy || { enabled: true });
  // 冷却中且不允许兜底时跳过决策。
  if (decisionCooling.allCooling && !decisionCooling.fallbackAllowed) {
    // 记录决策模型冷却跳过。
    log.warn(logTag, `router: gate skipped (router model cooling: ${routerModel})`);
    // 返回冷却跳过原因。
    return Promise.resolve({ picked: null, degradedReason: "router_cooling" });
  }
  // 解析决策模型所在供应商，用于并发闸门计数。
  const providerId = providerOf(routerModel);
  // 读取该供应商当前在途决策数。
  const inflight = decisionInflight.get(providerId) || 0;
  // 刹车 2：并发闸门。同供应商决策在途数达到阈值时跳过决策、不排队——
  // 排队会让决策延迟累积，进而让主调用更集中涌出，反而制造突发。
  if (inflight >= MAX_DECISION_INFLIGHT) {
    // 记录闸门跳过。
    log.warn(logTag, `router: gate skipped (provider ${providerId} inflight=${inflight} >= ${MAX_DECISION_INFLIGHT})`);
    // 返回闸门跳过原因。
    return Promise.resolve({ picked: null, degradedReason: "decision_gate" });
  }
  // 占用该供应商的一个在途决策名额。
  decisionInflight.set(providerId, inflight + 1);
  // 执行一次带超时的决策调用（与既有 runRouterDecision 同一内部决策核心），
  // 结束后释放在途名额（finally 保证异常路径也释放）。
  return withDecisionTimeout(decisionOnce({ routerModel, body, candidates, logTag, apiKey, endpoint, modelRateLimitPolicy }), { abandoned: false }, logTag)
    .then((picked) => {
      // 决定模型没有给出有效选中时，返回降级（degradedReason 由调用方按 null 处理）。
      if (!picked) return { picked: null, degradedReason: "decision_failed" };
      // 刹车 3：决策结果冷却校验。决策模型可能选中了当前已限流冷却的成员——
      // 健康快照是 60s TTL 的内存缓存，冷却状态可能在决策期间刚写入。
      const pickedCooling = inspectModelRateLimits([picked], modelRateLimitPolicy || { enabled: true });
      // 冷却中且不允许兜底时视为无效决策。
      if (pickedCooling.allCooling && !pickedCooling.fallbackAllowed) {
        // 记录无效决策（决策选中的成员已冷却）。
        log.warn(logTag, `router: gate rejected picked ${picked} (cooling), using fallback order`);
        // 返回校验失败原因。
        return { picked: null, degradedReason: "invalid_pick_cooling" };
      }
      // 决策有效：返回选中成员。
      return { picked, degradedReason: null };
    })
    .catch((e) => {
      // 决策调用抛异常（超时后竞态等）按降级处理，不向上传播。
      log.warn(logTag, `router: gate errored (${e?.message || e}), using fallback order`);
      // 返回空决策。
      return { picked: null, degradedReason: "decision_gate_error" };
    })
    .finally(() => {
      // 释放该供应商的在途决策名额（不跌到 0 以下）。
      decisionInflight.set(providerId, Math.max(0, (decisionInflight.get(providerId) || 1) - 1));
    });
}

// sync_gated 模式：实时决策 + 三重刹车。决策成功则用选中成员置顶；
// 决策失败/被闸门跳过时，把决策模型所在供应商的候选整体置后，
// 避免降级后的第一个主调用撞上刚触发突发保护的同一渠道（问题八）。
function routeWithSyncDecision(opts) {
  // 走带三重刹车的决策调用。
  return runRouterDecisionGate(opts).then(({ picked, degradedReason }) => {
    // 决策有效：选中成员置顶，其余保持优化顺序（fallback 语义不变）。
    if (picked) return { picked, degradedReason: null, ordered: null, source: "sync_gated" };
    // 决策失败/跳过：排除决策模型所在供应商后按优化顺序走 fallback。
    return { picked: null, degradedReason, ordered: excludeProvider(opts.optimizedModels, providerOf(opts.routerModel)), source: "degraded" };
  });
}

// cached_decision 模式（需显式开启）：决策结果用上次的（经健康表过滤），
// 当前请求不等实时决策；未命中时本次走健康排序，后台异步刷新缓存。
function routeWithCachedDecision(opts) {
  // 读取有效性过滤后的缓存决策。
  const cached = readCachedDecision(opts);
  // 缓存命中且有效：直接用缓存决策，当前请求零额外上游调用。
  if (cached) {
    // 只有缓存已超过刷新间隔才后台刷新（fire-and-forget，不阻塞当前请求；带三重刹车）。
    if (cached.ageMs >= DECISION_CACHE_REFRESH_MS) refreshDecisionCacheInBackground(opts);
    // 返回缓存命中的决策。
    return Promise.resolve({ picked: cached.picked, degradedReason: null, ordered: null, source: "cache_hit" });
  }
  // 缓存未命中：本次请求不阻塞等决策，用健康排序作为本次顺序。
  refreshDecisionCacheInBackground(opts);
  // 返回健康排序结果（等价 health_rank），并标记来源为缓存未命中。
  return Promise.resolve({
    picked: null,
    degradedReason: "cache_miss",
    ordered: rankCandidatesByHealth(opts.optimizedModels, opts),
    source: "cache_miss",
  });
}

// 四模式主入口：DECISION_MODE 决定当前请求走哪条决策路径；默认 off 走原始 fallback。
// 所有路径都是 advisory：失败一律降级为 fallback 顺序，绝不阻塞主路。
// 返回值统一附带 source（cache_hit / cache_miss / sync_gated / degraded / health_rank / off）
// 与 elapsedMs（决策耗时），供日志区分来源并从首字节预算中扣除。
export function routeComboRequest(opts) {
  // 记录决策开始时间，用于计算决策耗时。
  const startedAt = Date.now();
  // 路由器是 advisory：决策路径里任何异常都必须降级为健康排序，绝不能把主请求带崩。
  // （缓存 key 构造里一个未捕获的 ReferenceError 曾让整个组合请求 500。）
  const degrade = (err) => {
    // 记录降级原因，避免静默失败。
    log.warn(opts?.logTag || "COMBO", `router: decision path errored (${err?.message || err}), using health order`);
    // 健康排序兜底；排序本身出错时交回未重排候选。
    let ordered = null;
    try {
      ordered = rankCandidatesByHealth(opts.optimizedModels, opts);
    } catch {
      ordered = null;
    }
    return { picked: null, degradedReason: "router_error", ordered, source: "degraded" };
  };
  // 按当前决策模式分发。
  let pending;
  try {
    switch (getDecisionMode()) {
      // off：纯 fallback，不发起任何决策调用。
      case "off":
        // 返回原始顺序标记。
        pending = Promise.resolve({ picked: null, degradedReason: "off", ordered: null, source: "off" });
        break;
      // health_rank：零决策调用，仅健康/冷却排序。
      case "health_rank":
        // 返回健康排序。
        pending = Promise.resolve({ picked: null, degradedReason: "health_rank", ordered: rankCandidatesByHealth(opts.optimizedModels, opts), source: "health_rank" });
        break;
      // cached_decision：缓存决策 + 后台刷新（需显式开启）。
      case "cached_decision":
        // 走缓存决策路径。
        pending = routeWithCachedDecision(opts);
        break;
      // sync_gated：同步决策 + 三重刹车（需显式开启）。
      default:
        // 走同步决策路径。
        pending = routeWithSyncDecision(opts);
        break;
    }
  } catch (err) {
    // 同步抛出（如 key 构造失败）同样按降级处理。
    pending = Promise.resolve(degrade(err));
  }
  // 所有路径统一附带实际耗时（毫秒），供调用方记日志并扣除首字节预算；
  // 异步拒绝也在这里兜住，保证调用方拿到的永远是可用结果。
  return pending
    .then((result) => ({ ...result, elapsedMs: Math.max(0, Date.now() - startedAt) }))
    .catch((err) => ({ ...degrade(err), elapsedMs: Math.max(0, Date.now() - startedAt) }));
}
