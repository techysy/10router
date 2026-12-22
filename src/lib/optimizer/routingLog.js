// 智能路由日志过滤与摘要解析。
// 只处理控制台缓冲里的文本行，不依赖 React，便于单测和后续复用。
// 数据来源仍是现有 /api/translator/console-logs* 接口，但只保留路由决策相关行。

// 明确属于噪音的日志标签：调试、Token 统计、压缩、供应商专属实现细节。
const NOISE_PATTERNS = [
  /\[DBG:[^\]]+\]/,
  /\[TOKEN\]/,
  /\[QODER\]/,
  /\[RTK\]/,
  /\[STREAM\]/,
  /\bCAVEMAN\b/,
];

// [COMBO] 中与路由决策直接相关的消息。未列出的 auto-switch、零散统计等不进入视图。
const COMBO_DECISION_PATTERNS = [
  /router:/,
  /Trying model/,
  /rate-limit cooldown/i,
  /rate-limited/i,
  /\bcooldown\b/i,
  /transport-dead/i,
  /\blocked\b/i,
  /\bsucceeded\b/i,
  /\bstreaming\b/i,
  /\bfailed\b/i,
  /All models failed/i,
  /zero usable content/i,
  /\btransient\b/i,
  /\bfallback\b/i,
];

// 供应商/模型账号锁只会出现在 AUTH 行里；保留明确提锁或整组不可用的记录。
const AUTH_DECISION_PATTERN = /locked|modelLocked|channel blocked|all .*accounts/i;

// 判断一行是否属于智能路由决策日志。
export function isRoutingLogLine(line) {
  if (typeof line !== "string" || !line.trim()) return false;
  if (NOISE_PATTERNS.some((pattern) => pattern.test(line))) return false;
  // PREFILTER 只有带 req= 的摘要行有用；debug 级完整候选名单不进入视图。
  if (line.includes("[PREFILTER]")) return /\breq=\S+/.test(line);
  if (line.includes("[CHAT]")) return /\[CHAT\]\s+Combo\b/.test(line);
  if (line.includes("[COMBO]")) {
    const message = line.slice(line.indexOf("[COMBO]"));
    return COMBO_DECISION_PATTERNS.some((pattern) => pattern.test(message));
  }
  if (line.includes("[AUTH]")) return AUTH_DECISION_PATTERN.test(line);
  return false;
}

// 过滤原始日志，保持原有顺序。
export function filterRoutingLogs(lines) {
  if (!Array.isArray(lines)) return [];
  return lines.filter(isRoutingLogLine);
}

// 判断一行是否属于组合轮换日志：
// [COMBO-ROTATION] 是成员级 sticky 窗口轮换，[COMBO-PROVIDER-ROTATION] 是供应商维度整组轮换。
export function isRotationLogLine(line) {
  if (typeof line !== "string") return false;
  return line.includes("[COMBO-ROTATION]") || line.includes("[COMBO-PROVIDER-ROTATION]");
}

// 过滤原始日志只保留轮换相关行。
export function filterRotationLogs(lines) {
  if (!Array.isArray(lines)) return [];
  return lines.filter(isRotationLogLine);
}

// 读取日志行开头的 HH:MM:SS，用于计算冷却剩余秒数。
function readClockSeconds(line) {
  const match = typeof line === "string" ? line.match(/\[(\d{2}):(\d{2}):(\d{2})\]/) : null;
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

// 把 HH:MM:SS 转成当天秒数。
function clockTextToSeconds(text) {
  const match = typeof text === "string" ? text.match(/^(\d{2}):(\d{2}):(\d{2})$/) : null;
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

// 空值、"无" 和占位符统一返回 null。
function cleanText(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text === "无" || text === "-" || text === "—") return null;
  return text;
}

// 解析冷却段："p/a 到 12:00:35（429） | p/b 到 12:01:00（rate_limited）"。
function parseCooling(segment, nowSeconds) {
  const text = cleanText(segment);
  if (!text) return [];
  return text
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const match = part.match(/^(.*?)\s+到\s+(\d{2}:\d{2}:\d{2})（(.*?)）$/);
      if (!match) {
        const models = part.split("、").map((model) => model.trim()).filter(Boolean);
        return { models, expiresAt: null, reason: null, remainingSeconds: null };
      }
      const models = match[1].split("、").map((model) => model.trim()).filter(Boolean);
      const expirySeconds = clockTextToSeconds(match[2]);
      let remainingSeconds = null;
      if (expirySeconds != null && nowSeconds != null) {
        remainingSeconds = expirySeconds - nowSeconds;
        // 跨午夜时把负值折算到第二天。
        if (remainingSeconds < 0) remainingSeconds += 24 * 3600;
      }
      return {
        models,
        expiresAt: match[2],
        reason: cleanText(match[3]),
        remainingSeconds,
      };
    });
}

// 解析尝试段："第 1 次 p/a → 200、第 2 次 p/b → 500"。
function parseAttempts(segment) {
  const text = cleanText(segment);
  if (!text) return [];
  return text
    .split("、")
    .map((part) => part.trim())
    .map((part) => {
      const match = part.match(/^第\s*(\d+)\s*次\s+(.+?)\s*→\s*(\S+)$/);
      if (!match) return null;
      return { index: Number(match[1]), model: match[2].trim(), status: match[3] };
    })
    .filter(Boolean);
}

// 解析账号锁段："quwork（2/2，余额不足，96s 后恢复）、autoclaw（2/2，繁忙，66s）"。
// 这段是只读标注：候选没有被剔除，所以不能和「冷却」混为一谈。
function parseAccountLocks(segment) {
  const text = cleanText(segment);
  if (!text) return [];
  return text
    .split("、")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const match = part.match(/^(.+?)（(\d+)\/(\d+)(?:，([^，）]+))?(?:，(\d+)s(?: 后恢复)?)?）$/);
      if (!match) return null;
      return {
        provider: match[1].trim(),
        lockedCount: Number(match[2]),
        totalCount: Number(match[3]),
        reason: cleanText(match[4]),
        remainingSeconds: match[5] ? Number(match[5]) : null,
      };
    })
    .filter(Boolean);
}

// 解析一行 [PREFILTER] 摘要；debug 级候选名单没有 req=，直接忽略。
export function parsePrefilterLine(line) {
  if (typeof line !== "string" || !line.includes("[PREFILTER]")) return null;
  const text = line.slice(line.indexOf("[PREFILTER]") + "[PREFILTER]".length).trim();
  const reqId = text.match(/\breq=(\S+)/)?.[1] || null;
  if (!reqId) return null;
  const comboName = cleanText(text.match(/\bcombo=(.+?)(?=\s+(?:kind|filter)=|\s+模型：|$)/)?.[1]);
  const kind = cleanText(text.match(/\bkind=(\S+)/)?.[1]);
  const candidates = text.match(/模型：\s*(\d+)\s*个候选\s*→\s*(\d+)\s*个可用/);
  const result = cleanText(text.match(/结果：(.+)$/)?.[1]);
  return {
    reqId,
    comboName,
    kind,
    candidatesBefore: candidates ? Number(candidates[1]) : null,
    candidatesAfter: candidates ? Number(candidates[2]) : null,
    cooling: parseCooling(text.match(/冷却：([^；]*)/)?.[1], readClockSeconds(line)),
    accountLocks: parseAccountLocks(text.match(/账号锁：([^；]*)/)?.[1]),
    primary: cleanText(text.match(/首选：([^；]*)/)?.[1]),
    secondary: cleanText(text.match(/备选：([^；]*)/)?.[1]),
    attempts: parseAttempts(text.match(/尝试：([^；]*)/)?.[1]),
    result,
  };
}

// 解析 router 决策行，包括 [COMBO] 详情行和 [CHAT] 结果行。
export function parseRouterLine(line) {
  if (typeof line !== "string") return null;
  const detailMatch = line.match(/\[COMBO\]\s+router:\s*(\S+)\s+→\s*(\S+)\s+of\s+(\d+)\s+candidates(?:\s*\((.*?)\))?/);
  if (detailMatch) {
    const detail = detailMatch[4] || "";
    const confidence = detail.match(/conf\s+([\d.]+)/);
    const runnerUp = detail.match(/next\s+(\S+?)(?:\s+([\d.]+))?(?:,|$)/);
    return {
      comboName: null,
      routerModel: detailMatch[1],
      picked: detailMatch[2],
      candidateCount: Number(detailMatch[3]),
      confidence: confidence ? Number(confidence[1]) : null,
      runnerUp: runnerUp ? runnerUp[1] : null,
      runnerUpProbability: runnerUp?.[2] ? Number(runnerUp[2]) : null,
      status: "picked",
    };
  }
  // 未知 routerModel、无可用凭据、决策失败等都会输出 router: 但不会给出 →。
  if (/\[COMBO\]\s+router:/.test(line)) {
    return { comboName: null, picked: null, status: "degraded", confidence: null, runnerUp: null, routerModel: null };
  }
  const picked = line.match(/\[CHAT\]\s+Combo\s+"([^"]+)"\s+router\s+→\s+(\S+)/);
  if (picked) {
    return { comboName: picked[1], picked: picked[2], status: "picked", confidence: null, runnerUp: null, routerModel: null };
  }
  const degraded = line.match(/\[CHAT\]\s+Combo\s+"([^"]+)"\s+router\s+degraded/);
  if (degraded) {
    return { comboName: degraded[1], picked: null, status: "degraded", confidence: null, runnerUp: null, routerModel: null };
  }
  return null;
}

// 判断本次 router 决策是否真的作用到了实际尝试序列。
function resolveDecision(router, attempts) {
  if (router?.status === "picked") {
    return attempts[0]?.model === router.picked ? "applied" : "fallback";
  }
  if (router?.status === "degraded") return "degraded";
  return "none";
}

// 把 PREFILTER 轨迹与最近一次 router 决策合成为结构化摘要。
function mergeSummary(trace, router) {
  const attempts = trace.attempts || [];
  const primary = trace.primary || router?.picked || null;
  const secondary = trace.secondary || router?.runnerUp || null;
  return {
    ...trace,
    primary,
    secondary,
    router,
    decision: resolveDecision(router, attempts),
    finalModel: attempts[attempts.length - 1]?.model || null,
  };
}

// 从日志行中提取最近一次完整路由决策摘要；没有 PREFILTER 摘要时返回 null。
export function buildRoutingSummary(lines) {
  if (!Array.isArray(lines)) return null;
  let summary = null;
  let lastRouterDecision = null;
  let pendingRouterMeta = null;
  // 账号锁是独立一行只读标注，按 req 缓存后合并到同一次请求的摘要里。
  const pendingAccountLocks = new Map();
  for (const line of lines) {
    if (typeof line !== "string") continue;
    if (line.includes("[COMBO]") && line.includes("router:")) {
      const meta = parseRouterLine(line);
      if (meta) pendingRouterMeta = meta;
      continue;
    }
    if (line.includes("[CHAT]") && /\[CHAT\]\s+Combo\s+"/.test(line)) {
      const chat = parseRouterLine(line);
      if (chat) {
        lastRouterDecision = {
          ...chat,
          confidence: pendingRouterMeta?.confidence ?? null,
          runnerUp: pendingRouterMeta?.runnerUp ?? null,
          runnerUpProbability: pendingRouterMeta?.runnerUpProbability ?? null,
          routerModel: pendingRouterMeta?.routerModel ?? null,
        };
      } else {
        // router 降级后会继续打印普通 fallback 行；同一组合的降级结论必须保留。
        // 其它普通 fallback 请求会重置上一条 router 结论，避免张冠李戴。
        const comboName = line.match(/\[CHAT\]\s+Combo\s+"([^"]+)"/)?.[1];
        const keepDegraded = lastRouterDecision?.status === "degraded" && lastRouterDecision.comboName === comboName;
        if (!keepDegraded) lastRouterDecision = null;
      }
      pendingRouterMeta = null;
      continue;
    }
    if (line.includes("[PREFILTER]")) {
      const trace = parsePrefilterLine(line);
      if (!trace) continue;
      // 只带账号锁的补充行没有「模型：」段：先按 req 存起来，等真正的摘要行合并，
      // 避免它把上一条完整摘要（以及 router 结论）顶掉。
      if (!line.includes("模型：") && trace.accountLocks.length) {
        pendingAccountLocks.set(trace.reqId, trace.accountLocks);
        // 上限保护：异常情况下不保留过期条目。
        if (pendingAccountLocks.size > 20) {
          pendingAccountLocks.delete(pendingAccountLocks.keys().next().value);
        }
        continue;
      }
      const accountLocks = trace.accountLocks.length ? trace.accountLocks : (pendingAccountLocks.get(trace.reqId) || []);
      pendingAccountLocks.delete(trace.reqId);
      const router = lastRouterDecision && (!trace.comboName || !lastRouterDecision.comboName || trace.comboName === lastRouterDecision.comboName)
        ? lastRouterDecision
        : null;
      summary = mergeSummary({ ...trace, accountLocks }, router);
      // PREFILTER 代表一次请求结束，后续请求必须重新匹配自己的 router 行。
      lastRouterDecision = null;
      pendingRouterMeta = null;
    }
  }
  return summary;
}
