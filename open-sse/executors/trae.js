import crypto from "crypto";
import { BaseExecutor } from "./base.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { PROVIDERS } from "../config/providers.js";
import {
  TRAE_QUERY_MAX_CHARS,
  TRAE_QUERY_TRIM_NOTE,
  TRAE_QUERY_SYSTEM_MAX_CHARS,
  TRAE_TOOL_PROMPT_MAX_CHARS,
} from "../config/traeConfig.js";
import {
  parseTraeToolCalls,
  TraeToolCallStreamRecover,
} from "./traeToolProtocol.js";
import { buildTraeQuery } from "./traeQuery.js";

// Trae executor — SOLO remote agent API.
//
// Flow:
//   1. POST {base}/chat_sessions          → { code:0, data:{ chat_session_id, message_id } }
//   2. GET  {base}/chat_sessions/{id}/events?reply_to_message_id={message_id}
//        → text/event-stream. Assistant text streams in `plan_item` events under
//          the `thought` field (cumulative per plan-item id). `token_usage` carries
//          usage; `done` ends the turn; `error` carries upstream errors.
//
// Auth: header `Authorization: Cloud-IDE-JWT <jwt>` (RS256, ~14-day lifetime).
// Identity fields for common_params live in credentials.providerSpecificData.

// 上游 SOLO 网关的业务错误码（#212）。这两个码是**确定性拒绝**，重试只会
// 在上游多造僵尸会话：
//   991210 operation_in_progress —— query 超长（20000 字符硬上限）或并发建会话
//        撞车。两种成因上游都**先落库会话再拒绝**，副作用不回滚。
//   991502 solo_agent_parallel_limit —— 并发运行数超限（Free 账号 = 2）。
//        它在**建会话之前**就拒，不产生僵尸，所以可以安全地快速失败、交给
//        combo 回退。
const TRAE_ERR_OPERATION_IN_PROGRESS = 991210;
const TRAE_ERR_PARALLEL_LIMIT = 991502;

// 从上游错误体里认出业务码（body 可能是 {code,error:{reason}} 或 {reason,...}）。
function traeErrorCode(text) {
  try {
    const parsed = JSON.parse(text);
    const code = parsed?.code ?? parsed?.error?.code;
    if (Number.isFinite(Number(code))) return Number(code);
  } catch { /* 非 JSON 体，按无业务码处理 */ }
  const m = String(text || "").match(/\b(99\d{4})\b/);
  return m ? Number(m[1]) : null;
}

// 从上游错误体解析 retry_after_seconds（991210 瞬时并发撞车时上游会带上）。
// 只认正数，且封顶 30s，避免异常大值把请求拖死。
function traeRetryAfterSeconds(text) {
  try {
    const parsed = JSON.parse(text);
    const s = parsed?.error?.retry_after_seconds ?? parsed?.retry_after_seconds;
    const n = Number(s);
    if (Number.isFinite(n) && n > 0) return Math.min(n, 30);
  } catch { /* 非 JSON 体，无重试提示 */ }
  return null;
}

function createSessionError(status, text) {
  const err = new Error(`[${status}] ${text}`);
  const code = traeErrorCode(text);
  if (code !== null) {
    err.traeCode = code;
    // 991210 分两种：带 retry_after_seconds 的是「并发建会话撞车」（瞬时态，
    // 上游明确要求稍后重试），不带的是「query 超长」（确定性拒绝）。只有后者
    // 才标记 deterministic——前者重试才有意义，判死反而把账号临时拥堵永久化。
    const retryAfter = traeRetryAfterSeconds(text);
    if (code === TRAE_ERR_OPERATION_IN_PROGRESS && retryAfter !== null) {
      err.traeRetryAfter = retryAfter;
    } else {
      err.traeDeterministic = code === TRAE_ERR_OPERATION_IN_PROGRESS;
    }
  }
  return err;
}

// 991210 分两种：带 retry_after_seconds 的是「并发建会话撞车」（瞬时态，账号
// 拥堵，重试可解），不带的是「query 超长」（确定性拒绝，与账号无关）。991502 =
// 并发运行数超限（Free 账号 = 2，建会话**之前**就拒，不产生僵尸）。
//
// 状态码的选择直接决定上层怎么处理：
//   991210 + 重试耗尽（带 traeRetryAfter）→ 429。账号当下拥堵——冷却一下、
//            换个账号/成员是对的，别把它当内容问题放走。
//   991210（无 traeRetryAfter，query 超长）→ 400。内容问题，不是账号问题——
//            不该锁账号，也不该让 combo 在这个成员上耗时间。checkFallbackError
//            把 4xx（非账号级）判为「不冷却、不换号」，正是这里要的语义。
//   991502 → 429。账号当下并发满了——冷却一下、换个账号/成员是对的。
function traeErrorStatus(err) {
  if (err?.traeCode === TRAE_ERR_PARALLEL_LIMIT) return 429;
  if (err?.traeCode === TRAE_ERR_OPERATION_IN_PROGRESS && err?.traeRetryAfter != null) return 429;
  if (err?.traeCode === TRAE_ERR_OPERATION_IN_PROGRESS) return 400;
  return 502;
}

function traeErrorMessage(err) {
  const raw = err?.message ? String(err.message) : String(err);
  if (err?.traeCode === TRAE_ERR_OPERATION_IN_PROGRESS && err?.traeRetryAfter != null) {
    return `trae rejected the request: the account hit a transient operation_in_progress collision and retries were exhausted. Retry later or use another account. ${raw}`;
  }
  if (err?.traeCode === TRAE_ERR_OPERATION_IN_PROGRESS) {
    return `trae rejected the request: the conversation exceeded the upstream query length limit (${TRAE_QUERY_MAX_CHARS} characters). The gateway trims older turns to fit; a session this long cannot be sent upstream. ${raw}`;
  }
  if (err?.traeCode === TRAE_ERR_PARALLEL_LIMIT) {
    return `trae rejected the request: the account hit its parallel session limit (${TRAE_ERR_PARALLEL_LIMIT}). Retry later or use another account. ${raw}`;
  }
  return raw;
}

const STREAM_TIMEOUT_MS = parseInt(process.env.TRAE_STREAM_TIMEOUT_MS || "300000", 10);

// #212：账号级建会话队列（见 TraeExecutor.withAccountCreateLock）。
const __traeCreateQueues = new Map();
const TRAE_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

// 国际站 core host 候选链（#99 情报二）：老账号在 core-normal.trae.ai 上仍可用，
// 新一代账号面已迁 traeapi.us / 区域生成域名（coresg-/coreva-）。createSession
// 失败按序换站重试，不写死任何单一域名。
const INTL_CORE_CANDIDATES = [
  "https://core-normal.trae.ai/api/remote/v1",
  "https://core-normal.traeapi.us/api/remote/v1",
  "https://coresg-normal.trae.ai/api/remote/v1",
  "https://coreva-normal.trae.ai/api/remote/v1",
];
const CN_CORE_CANDIDATES = ["https://trae-api-cn.mchost.guru/api/remote/v1"];

// 设备指纹按账号派生（#99 落地要点 4）：共享硬编码 device_id 是 4017 风控的
// 主要触发面（trae2api-hub v1.4.3 同款修法）。uid 取 psd.userId，缺了退邮箱/
// token 前缀——同一连接永远得到同一组稳定指纹。
function traeDeviceIdentity(psd = {}, accessToken = "") {
  const uidSource = String(psd.userId || psd.email || `tok:${String(accessToken).slice(0, 64)}` || "anonymous");
  const digest = crypto.createHash("sha256").update(`10router-trae:${uidSource}`).digest("hex");
  const deviceId = digest.slice(0, 16).replace(/\D/g, "").padEnd(16, "7");
  const machineId = [
    digest.slice(16, 24), digest.slice(24, 28), `4${digest.slice(28, 31)}`,
    [["8", "9", "a", "b"][parseInt(digest.slice(31, 32), 16) % 4], digest.slice(32, 35)].join(""),
    digest.slice(35, 47),
  ].join("-");
  return { deviceId, machineId };
}

// 工具协议块已迁往 traeToolProtocol.js（#108：marker 协议 + 结构化 tool_calls
// 出口恢复，参照 trae2api-hub 三层方案）。query 组装（含 #212 的长度上限裁剪）
// 迁往 traeQuery.js。

// Trae 标准模型名称映射（服务端的 chat_v3 / ConfigName 严格区分大小写，传错报 4001 config empty）
const CANONICAL_TRAE_MODELS = {
  "doubao-seed-code": "Doubao-Seed-Code",
  "doubao-seed-2.1-turbo": "Doubao-Seed-2.1-Turbo",
  "doubao-seed-2.1-pro": "Doubao-Seed-2.1-Pro",
  "doubao-seed-2.0-code": "Doubao-Seed-2.0-Code",
  "doubao-seed-evolving": "Doubao-Seed-Evolving",
  "deepseek-v4.1-flash": "DeepSeek-V4-Flash",
  "deepseek-v4-flash": "DeepSeek-V4-Flash",
  "deepseek-v4-pro": "DeepSeek-V4-Pro",
  "deepseek-v4-pro-official": "DeepSeek-V4-Pro-Official",
  // 2026-11-27 CN 目录对齐新增两行：ConfigName 大小写沿用**同族已实证**的写法
  // （glm 系一律首字母大写、kimi 系同），上游目录未 live 复核，故同时进 4001 降级链。
  // qwen4-max 不在此表：qwen 系实证写法就是小写原样透传（qwen3.8-flash / qwen3.8-max
  // 两行同形），加一条同名映射等于没加。
  "glm-5.4": "GLM-5.4",
  "kimi-k3.1-pro-highspeed": "Kimi-K3.1-Pro-Highspeed",
  "glm-5.3": "GLM-5.3",
  "glm-5.3-flash": "GLM-5.3-Flash",
  "glm-5.3-flashx": "GLM-5.3-FlashX",
  "kimi-k3.1-pro": "Kimi-K3.1-Pro",
  "kimi-k3": "Kimi-K3",
  "minimax-m3.1-flash": "MiniMax-M3.1-Flash",
  "minimax-m3": "MiniMax-M3",
  "step-5-preview": "Step-5-Preview",
  "qwen3.8-flash": "qwen3.8-flash",
  "qwen3.8-max": "qwen3.8-max",
  "mimo-v2.6-flash": "mimo-v2.6-flash",
  "mimo-v2.6-pro": "mimo-v2.6-pro",
};

export function canonicalTraeModel(model) {
  if (!model) return "";
  const key = String(model).trim().toLowerCase();
  return CANONICAL_TRAE_MODELS[key] || model;
}

// 4001 config-empty 降级链（#109）：上游 chat_v3 的 ConfigName 目录是社区人工
// 校对的静态表（issue #99 备注），新模型可能还没进表（实测 GLM-5.3-FlashX 4001）。
// 机械截段不行 —— tier 名是完整段（FlashX ≠ Flash + X），降级目标需显式声明：
//   FlashX → Flash → 基型；Pro-Official → Pro；2.1-Turbo → 2.1-Pro（同族降档）
// 表里没有的模型名返回 null（外层放弃降级，报原文错误）。命中即返回规范
// ConfigName，重试同一 base；降级在日志标注（回复可能不是请求指定的模型）。
const TRAE_CONFIG_DEGRADE = {
  "GLM-5.3-FlashX": "GLM-5.3-Flash",
  "DeepSeek-V4-Pro-Official": "DeepSeek-V4-Pro",
  "Doubao-Seed-2.1-Turbo": "Doubao-Seed-2.1-Pro",
  // 2026-11-27 CN 目录新增的两行：ConfigName 未能 live 复核（截图是客户端**显示名**，
  // 不是线上 ConfigName），一旦上游回 4001 就按同族降档，避免直接失败。
  "GLM-5.4": "GLM-5.3",
  "Kimi-K3.1-Pro-Highspeed": "Kimi-K3.1-Pro",
};
export function degradeTraeConfigName(configName) {
  const m = String(configName || "").trim();
  if (!m || m === "auto") return null;
  const next = TRAE_CONFIG_DEGRADE[m] || null;
  // 降级目标必须是目录已知名（或可继续降级的中间态）—— 防止降进未知名再 4001。
  const knownValues = new Set(Object.values(CANONICAL_TRAE_MODELS));
  return next && (knownValues.has(next) || TRAE_CONFIG_DEGRADE[next]) ? next : null;
}

// 判定是否为显式要求的 SOLO 沙箱模式
export function isSoloAgentMode(model = "") {
  const m = String(model).trim().toLowerCase();
  // 豆包系（doubao-*）：上游 chat 通道对豆包系也回落云端沙箱执行（#109 实测
  // 日志：agent_type:chat 下 Doubao-Seed-Code 返回 TRAE 沙箱环境自述）。与其
  // 走错通道拿错形态的回复，不如显式归位 SOLO 沙箱（As-Designed，#58 归档），
  // 卡面/文档即可如实标注「云端沙箱执行」。
  return m.includes("solo") || m.includes("work") || m.startsWith("agent-") || m.startsWith("doubao-");
}

// #99 拆线：同一执行器服务两条 registry 条目——
//   trae     → 国际站（默认 intl）
//   trae-cn  → 国内站（默认 cn）
// 连接落库的 psd.site 仍是最终权威（老连接 / 粘贴探测纠偏过的站点优先），
// 条目缺省只兜 psd 缺 site 的场景。
export default class TraeExecutor extends BaseExecutor {
  constructor(providerId = "trae") {
    super(providerId, PROVIDERS[providerId] || PROVIDERS.trae);
    this.defaultSite = providerId === "trae-cn" ? "cn" : "intl";
  }

  siteOf(psd = {}) {
    const declared = String(psd.site || "").toLowerCase();
    return declared === "cn" || declared === "intl" ? declared : this.defaultSite;
  }

  // SOLO 网关按站点分叉：国内站 (trae.cn) 与国际站 (trae.ai) 的 token 不能互用，
  // 网关也不互通。cn 侧数据面走国内 web remote 网关 trae-api-cn.mchost.guru
  // （core-normal.trae.cn 不解析；api.trae.com.cn 只承接 CloudIDE/OAuth/pay，#99 情报二）；
  // 若上游改域，改这里一处即可。
  base(psd = {}) {
    return this.baseCandidates(psd)[0];
  }

  // 候选链有序：registry/env 配置优先（显式指定 = 信任），其后补社区实测域名。
  baseCandidates(psd = {}) {
    const site = this.siteOf(psd);
    const configured = site === "cn"
      ? (this.config.soloBaseUrlCn || process.env.TRAE_SOLO_BASE_URL_CN)
      : (this.config.soloBaseUrl || this.config.baseUrl || process.env.TRAE_SOLO_BASE_URL);
    const tail = site === "cn" ? CN_CORE_CANDIDATES : INTL_CORE_CANDIDATES;
    return [configured, ...tail].filter(Boolean)
      .map((u) => String(u).replace(/\/$/, ""))
      .filter((u, i, arr) => arr.indexOf(u) === i);
  }

  buildHeaders(credentials, stream = true) {
    const token = credentials?.accessToken || "";
    const psd = credentials?.providerSpecificData || {};
    const isCn = this.siteOf(psd) === "cn";
    // 设备指纹按账号派生并随请求上送（社区在同款 web remote 端点的实测头组合）：
    // 共享硬编码设备号是 4017 风控的主要触发面。
    const { deviceId, machineId } = traeDeviceIdentity(psd, token);
    return {
      Authorization: `Cloud-IDE-JWT ${token}`,
      "Content-Type": "application/json",
      "X-Trae-Client-Type": "web",
      "X-Preferenced-Language": psd.appLanguage || (isCn ? "zh" : "en"),
      "x-user-region": psd.userRegion || (isCn ? "CN" : "US"),
      "x-uid": psd.userId || "",
      "x-device-id": deviceId,
      "x-machine-id": machineId,
      "x-request-id": crypto.randomUUID(),
      Referer: isCn ? "https://www.trae.cn/" : "https://solo.trae.ai/",
      "User-Agent": TRAE_UA,
      Accept: stream ? "text/event-stream" : "application/json",
    };
  }

  // SOLO session modes: "code" (model picker) vs "work" (fast auto lane).
  resolveMode(model) {
    const m = (model || "").trim().toLowerCase();
    if (m === "work" || m === "auto-work" || m === "solo-work") {
      return { mode: "work", strategy: "auto", modelName: "" };
    }
    const auto = !m || m === "auto";
    const mapped = canonicalTraeModel(model);
    return { mode: "code", strategy: auto ? "auto" : "manual", modelName: auto ? "" : mapped };
  }

  // common_params is a JSON-encoded string embedded inside initial_message.
  commonParams(psd, mode, sessionId) {
    const cp = {
      language: "en-us",
      app_language: psd.appLanguage || "en",
      quality: "stable",
      app_version: psd.appVersion || "1.0.0.1229",
      web_id: psd.webId || "",
      user_identity: psd.userIdentity || "Free",
      is_freshman: "0",
      biz_user_id: psd.bizUserId || "",
      user_unique_id: psd.userUniqueId || "",
      scope: psd.scope || "marscode-us",
      tenant: psd.tenant || "marscode",
      region: psd.region || "US-East",
      aiRegion: psd.aiRegion || psd.region || "US-East",
      is_privacy_mode: 0,
      privacy_mode: "off",
      solo_chat_mode: mode,
    };
    if (sessionId) cp.biz_session_id = sessionId;
    return JSON.stringify(cp);
  }

  // POST /chat_sessions — creates a session and submits the first turn on ONE base.
  // 区分直连非沙箱通道（agent_type: "chat", env: "local"）与 SOLO 沙箱通道（solo_agent_remote）：
  // 普通模型调用默认走轻量非沙箱通道，避免在远端分配容器沙箱及并发上限；
  // 只有明确指定 solo/work 任务模式时才启用云端沙箱。
  async createSessionOnBase(base, headers, query, model, psd, signal, configNameOverride = null) {
    const { mode, strategy, modelName: resolvedName } = this.resolveMode(model);
    // 4001 降级链的 ConfigName 覆盖优先于 resolveMode 的映射结果。
    const modelName = configNameOverride ?? resolvedName;
    const useSoloSandbox = isSoloAgentMode(model);
    const body = {
      mode,
      environment_id: "default",
      initial_message: {
        chat_session_id: "",
        content: [],
        query,
        model_name: modelName,
        agent_type: useSoloSandbox ? "solo_agent_remote" : "chat",
        model_selection_strategy: strategy,
        common_params: this.commonParams(psd, mode),
      },
      env: useSoloSandbox ? "remote" : "local",
      auto_create_project: false,
      origin: "web",
    };
    // 991210 瞬时并发撞车（带 retry_after_seconds）按上游提示退避后重试，最多 3 次。
    const MAX_ATTEMPTS = 3;
    for (let attempt = 0; ; attempt++) {
      // 同一个 base + 同一份 body 重发建会话请求（query 不变，重试才有意义）。
      const res = await proxyAwareFetch(`${base}/chat_sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal,
      }, null);
      // 先把响应体读成文本，再按 HTTP 状态分路解析。
      const text = await res.text();
      let json = null;
      let err = null;
      if (res.ok) {
        // HTTP 2xx 才尝试解 JSON；解析失败会像原来一样抛出。
        json = JSON.parse(text);
        // 业务码非 0 时同样按错误处理，body 里可能带 retry_after_seconds。
        if (json?.code !== 0) err = createSessionError(res.status, JSON.stringify(json));
      } else {
        // 非 2xx 直接按 HTTP 状态构造错误。
        err = createSessionError(res.status, text);
      }
      if (err) {
        // 只有「瞬时撞车 + 未达次数上限 + 未中止」才退避重试；否则抛出去。
        const canRetry = err?.traeRetryAfter && attempt + 1 < MAX_ATTEMPTS && !signal?.aborted;
        if (!canRetry) throw err;
        // 按上游给的秒数退避（traeRetryAfterSeconds 已封顶 30s）。
        await new Promise((r) => setTimeout(r, err.traeRetryAfter * 1000));
        continue;
      }
      return { sessionId: json.data.chat_session_id, messageId: json.data.message_id };
    }
  }

  // #212：同账号的建会话排成一条队（见 execute 里的调用点）。
  //
  // 键取账号身份（providerSpecificData 里的 userId / email），取不到就退回
  // token 摘要——不能把不同账号串成一条队（那会让一个慢账号拖住另一个）。
  // 队列挂在模块级 Map 上：执行器是全局单例，跨请求共享才对（并发是账号级的）。
  async withAccountCreateLock(credentials, fn) {
    const psd = credentials?.providerSpecificData || {};
    const identity = String(psd.userId || psd.email || credentials?.accessToken || "anon");
    const key = `${this.getProvider() || "trae"}|${identity}`;
    const prev = __traeCreateQueues.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    __traeCreateQueues.set(key, prev.then(() => gate));
    try {
      await prev;
    } catch { /* 前一个失败不该挡住下一个 */ }
    try {
      return await fn();
    } finally {
      release();
      // 队尾就是自己时清掉条目，别让 Map 无限长。
      if (__traeCreateQueues.get(key) === gate) __traeCreateQueues.delete(key);
    }
  }

  // #212：失败路径上把已建但没跑完的会话删掉。
  //
  // 上游的会话在「建了但这一轮没跑完」时留在 status=1 —— 同样占并发额度。
  // DELETE /chat_sessions/{id} 是唯一能真正删掉它的方式（POST /stop 对
  // status=1 的会话回 991201，无效）。正常完成的会话**不删**：那是用户自己在
  // Trae 网页端能看到的会话历史。
  async deleteSession(base, headers, sessionId) {
    if (!sessionId) return;
    try {
      await proxyAwareFetch(`${base}/chat_sessions/${sessionId}`, {
        method: "DELETE",
        headers,
      }, null);
    } catch { /* 清理是尽力而为，失败不影响本次请求的结论 */ }
  }

  // createSession 按候选链换站重试（#99 落地要点 3）：国际账号面域名已按区域
  // 生成，写死单一域名是直连线不可用的根因之一。首个 code:0 的 host 胜出。
  // 4001 降级重试（#109）：上游 ConfigName 目录是社区人工校对的静态表，新模型
  // （如 GLM-5.3-FlashX）可能未进表。命中 4001 时按 degradeTraeConfigName 降级
  // ConfigName 重试同一 base，逐级直到 auto；降级在日志标注（回复可能不是
  // 请求指定的那个模型）。
  //
  // #212：确定性拒绝（991210 且**无** retry_after_seconds，即 query 超长）
  // **不再换站重试**。上游对超长 query 的拒绝是先落库再拒，换 host 重试只会
  // 在每个 host 上各造一个僵尸会话——请求本身不会因为换个域名就变短。直接
  // 失败，让上层按内容问题处理。带 retry_after_seconds 的瞬时撞车已在
  // createSessionOnBase 里退避重试，不会走到这里。
  async createSession(headers, query, model, psd, signal) {
    let lastErr = new Error("no core host candidates");
    for (const base of this.baseCandidates(psd)) {
      let configName = this.resolveMode(model).modelName;
      for (;;) {
        try {
          const session = await this.createSessionOnBase(base, headers, query, model, psd, signal, configName);
          session.base = base;
          session.modelName = configName || "auto";
          return session;
        } catch (err) {
          if (signal?.aborted) throw err;
          if (err?.traeDeterministic) throw err;
          const is4001 = err?.message?.includes("4001") || err?.message?.includes("config item is empty");
          const next = is4001 ? degradeTraeConfigName(configName) : null;
          if (!next || next === configName) { lastErr = err; break; }
          lastErr = err;
          configName = next;
        }
      }
    }
    throw lastErr;
  }

  // GET /events SSE → invoke onEvent(eventType, dataObj) per frame.
  // Resolves when `done`/`error` arrives, the stream ends, or timeout fires.
  async streamEvents(base, headers, sessionId, replyTo, onEvent, signal) {
    const url = `${base}/chat_sessions/${sessionId}/events?reply_to_message_id=${encodeURIComponent(replyTo)}`;
    const ctrl = new AbortController();
    if (signal?.aborted) ctrl.abort();
    const timer = setTimeout(() => ctrl.abort(new Error("trae stream timeout")), STREAM_TIMEOUT_MS);
    const onAbort = () => ctrl.abort();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await proxyAwareFetch(url, { method: "GET", headers, signal: ctrl.signal }, null);
      if (!res.ok || !res.body) throw new Error(`[${res.status}] events stream failed`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let ev = null;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (line.startsWith("event:")) ev = line.slice(6).trim();
          else if (line.startsWith("data:")) {
            const payload = line.slice(5).trim();
            let data;
            try { data = JSON.parse(payload); } catch { data = { _raw: payload }; }
            if (onEvent(ev, data)) {
              await reader.cancel().catch(() => {});
              return;
            }
          } else if (line === "") ev = null;
        }
      }
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  async execute({ model, body, stream, credentials, signal }) {
    const headers = this.buildHeaders(credentials, stream !== false);
    const psd = credentials?.providerSpecificData || {};
    // 站点固定的 SOLO 网关。按请求取局部值——执行器是全局单例，存实例字段
    // 会让并发的国内站 / 国际站请求互相覆盖，token 打到错的一端。
    // base 只作展示兜底；实际 host 由 createSession 换站重试的胜出者决定。
    const base = this.base(psd);
    // #212：query 在发出去之前就压到上游长度上限以内——上游对超长 query 的拒绝
    // 会**在上游留下一个 status=1 的僵尸会话**（先落库再拒，副作用不回滚），
    // 所以拦截必须发生在本地，而不是失败之后善后。
    const { content: queryContent, allowedNames, trimmed } = buildTraeQuery(body?.messages || [], body?.tools || null);
    const query = JSON.stringify([{ type: "text", data: { content: queryContent } }]);
    if (trimmed) {
      console.warn(`[Trae] query trimmed to ${queryContent.length} chars (limit ${TRAE_QUERY_MAX_CHARS}) — older turns were dropped to stay under the upstream limit`);
    }
    // #108 工具协议三段之②：出口恢复器——把模型输出里的 marker 块转成标准
    // tool_calls（流式 = delta；非流式 = message.tool_calls）。无 tools 的请求
    // allowedNames 为空集，守卫直接 fail-open（原文透传，零开销）。
    const toolRecover = new TraeToolCallStreamRecover(allowedNames);
    const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
    const responseId = `chatcmpl-trae-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);

    const errResponse = (status, message) => new Response(
      JSON.stringify({ error: { message, type: "api_error", code: "" } }),
      { status, headers: { "Content-Type": "application/json" } }
    );

    let session;
    try {
      // #212：建会话按**账号**串行。上游的并发上限是「账号级」的（Free = 2），
      // 并发建会话撞车时上游回 991210，而它**先落库再拒**——每次撞车都在上游
      // 留一个 status=1 的僵尸会话，把账号的并发额度一点点占死。同账号的建会话
      // 排成一条队，撞车就不会发生（上游因此不再落库僵尸）。
      session = await this.withAccountCreateLock(credentials, () =>
        this.createSession(headers, query, model, psd, signal));
    } catch (err) {
      return { response: errResponse(traeErrorStatus(err), traeErrorMessage(err)), url: base, headers, transformedBody: body };
    }
    const usedBase = session.base || base;

    // Shared per-turn state: plan_item thoughts / content (cumulative, longest wins).
    const order = [];
    const thoughts = {};
    let sent = 0;
    let usage = null;
    let errorEvent = null;
    const renderNewText = (data) => {
      const pid = data.id || data.message_id || "default";
      if (!(pid in thoughts)) order.push(pid);
      // 提取回复文本：兼顾 SOLO 沙箱的 plan_item.thought 与直连 chat 的 content / delta / text
      const t = data.thought || data.content || data.delta?.content || data.text || "";
      if (t.length >= (thoughts[pid] || "").length) thoughts[pid] = t;
      const full = order.map((i) => thoughts[i]).join("");
      const piece = full.slice(sent);
      sent = full.length;
      return piece;
    };

    if (stream !== false) {
      const enc = new TextEncoder();
      const sse = new ReadableStream({
        start: async (controller) => {
          const emit = (obj) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
          emit({
            id: responseId,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
          });
          try {
            await this.streamEvents(usedBase, headers, session.sessionId, session.messageId, (ev, data) => {
              if (ev === "error") { errorEvent = data; return true; }
              if (ev === "token_usage" || ev === "notify_usage") usage = data;
              if (ev === "plan_item" || ev === "delta" || ev === "message" || ev === "content") {
                let piece = renderNewText(data);
                if (piece && hasTools) {
                  // #108 ②：文本 delta 过恢复器——正文原样透传，marker 块转
                  // tool_calls delta（OpenAI 流形态，SDK 客户端直接可用）。
                  //
                  // #214：**这里只能 feed，不能 flush**。flush() 的语义是「收尾」
                  // ——它把缓冲无条件吐成正文并复位 inCall。每段 delta 后都 flush
                  // 等于把刚 hold 住的 marker 前缀立刻冲掉，于是被切碎的
                  // <|FunctionCallBegin|> 永远拼不起来：tool_calls 不产出，
                  // finish_reason 恒为 stop，marker 原样流给客户端。
                  // 收尾的 flush 留在流结束处（下面那段）。
                  const chunks = toolRecover.feed(piece);
                  for (const ch of chunks) {
                    if (ch.tool_calls) {
                      emit({
                        id: responseId,
                        object: "chat.completion.chunk",
                        created,
                        model,
                        choices: [{ index: 0, delta: { tool_calls: ch.tool_calls }, finish_reason: null }],
                      });
                    } else if (ch.content) {
                      emit({
                        id: responseId,
                        object: "chat.completion.chunk",
                        created,
                        model,
                        choices: [{ index: 0, delta: { content: ch.content }, finish_reason: null }],
                      });
                    }
                  }
                  piece = "";
                }
                if (piece) {
                  emit({
                    id: responseId,
                    object: "chat.completion.chunk",
                    created,
                    model,
                    choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
                  });
                }
              }
              return ev === "done";
            }, signal);
            if (errorEvent) {
              // #212：这一轮没跑完 → 会话留在上游 status=1，占并发额度。删掉。
              await this.deleteSession(usedBase, headers, session.sessionId);
              emit({
                id: responseId,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [],
                error: { message: `trae ${errorEvent.code || ""}: ${errorEvent.message || ""}`, type: "api_error" },
              });
            } else {
              // #108 ②收尾：恢复器缓冲里可能还剩正文尾巴（无 marker 的正常尾段）
              if (hasTools) {
                for (const ch of toolRecover.flush()) {
                  if (ch.content) {
                    emit({
                      id: responseId,
                      object: "chat.completion.chunk",
                      created,
                      model,
                      choices: [{ index: 0, delta: { content: ch.content }, finish_reason: null }],
                    });
                  }
                }
              }
              const finish = hasTools && toolRecover.emitted > 0 ? "tool_calls" : "stop";
              emit({
                id: responseId,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: finish }],
              });
              if (usage) {
                emit({
                  id: responseId,
                  object: "chat.completion.chunk",
                  created,
                  model,
                  choices: [],
                  usage: {
                    prompt_tokens: usage.prompt_tokens || 0,
                    completion_tokens: usage.completion_tokens || 0,
                    total_tokens: usage.total_tokens || 0,
                  },
                });
              }
            }
            controller.enqueue(enc.encode("data: [DONE]\n\n"));
            controller.close();
          } catch (err) {
            // #212：流中途失败（网络/超时/客户端断开）→ 会话留在上游 status=1。
            await this.deleteSession(usedBase, headers, session.sessionId);
            controller.error(err);
          }
        },
      });
      return {
        response: new Response(sse, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
          },
        }),
        url: base,
        headers,
        transformedBody: body,
      };
    }

    // Non-streaming: drive to completion, return chat.completion JSON.
    try {
      await this.streamEvents(usedBase, headers, session.sessionId, session.messageId, (ev, data) => {
        if (ev === "error") { errorEvent = data; return true; }
        if (ev === "token_usage" || ev === "notify_usage") usage = data;
        if (ev === "plan_item" || ev === "delta" || ev === "message" || ev === "content") renderNewText(data);
        return ev === "done";
      }, signal);
    } catch (err) {
      // #212：流中途失败 → 会话留在上游 status=1，占并发额度。删掉。
      await this.deleteSession(usedBase, headers, session.sessionId);
      return { response: errResponse(502, err?.message ? String(err.message) : String(err)), url: base, headers, transformedBody: body };
    }
    if (errorEvent) {
      // #212：同上——上游报了错，这一轮没跑完。
      await this.deleteSession(usedBase, headers, session.sessionId);
      return { response: errResponse(502, `trae ${errorEvent.code || ""}: ${errorEvent.message || ""}`), url: base, headers, transformedBody: body };
    }
    const content = order.map((i) => thoughts[i]).join("");
    // #108 ②：非流式同样过恢复器——marker 块转 message.tool_calls
    let toolCalls = null;
    let cleanContent = content;
    if (hasTools) {
      const parsed = parseTraeToolCalls(content, toolRecover.allowed);
      cleanContent = parsed.content;
      if (parsed.calls.length) toolCalls = parsed.calls;
    }
    const message = { role: "assistant", content: cleanContent };
    if (toolCalls) message.tool_calls = toolCalls;
    const out = {
      id: responseId,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message, finish_reason: toolCalls ? "tool_calls" : "stop" }],
    };
    if (usage) {
      out.usage = {
        prompt_tokens: usage.prompt_tokens || 0,
        completion_tokens: usage.completion_tokens || 0,
        total_tokens: usage.total_tokens || 0,
      };
    }
    return {
      response: new Response(JSON.stringify(out), { status: 200, headers: { "Content-Type": "application/json" } }),
      url: base,
      headers,
      transformedBody: body,
    };
  }

  // Refresh hook placeholder — Cloud-IDE-JWT is long-lived (~14d); refresh via
  // ExchangeToken (refresh→access) is wired in services/tokenRefresh/providers.js.
  async refreshCredentials() {
    return null;
  }
}
