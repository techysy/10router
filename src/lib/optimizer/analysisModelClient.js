// 分析模型客户端：单模型直连本机 OpenAI 兼容入口，支持 analysisModel.fallbackOrder 顺序降级。
// 不经过 SSE 聊天链，不复用用户对话上下文；所有依赖可注入便于测试。
import { buildInternalHeaders, getOptimizerBaseUrl } from "@/sse/services/optimizerInternal.js";

// 默认分析调用超时（毫秒）。
export const DEFAULT_ANALYSIS_TIMEOUT_MS = 20000;

// 解析分析模型候选顺序：主模型优先，其后为去重后的 fallbackOrder。
export function resolveAnalysisCandidates(config = {}, fallbackModel = "") {
  // 候选列表。
  const list = [];
  // 主模型依次取 analysisModel.model、analysisModel.routerModel、旧配置 routerModel。
  const primary = config?.model || config?.routerModel || fallbackModel;
  // 主模型存在时先加入。
  if (typeof primary === "string" && primary.trim()) list.push(primary.trim());
  // 追加 fallback 列表并去重。
  for (const item of Array.isArray(config?.fallbackOrder) ? config.fallbackOrder : []) {
    // 非字符串或空串跳过。
    if (typeof item !== "string" || !item.trim()) continue;
    // 已存在则不重复追加。
    if (!list.includes(item.trim())) list.push(item.trim());
  }
  // 返回候选顺序。
  return list;
}

// 从响应 JSON 中提取助手文本，兼容字符串与分片内容。
function extractContent(data) {
  // 读取第一个 choice 的 message.content。
  const content = data?.choices?.[0]?.message?.content;
  // 字符串直接返回。
  if (typeof content === "string") return content;
  // 分片内容只拼接文本片段。
  if (Array.isArray(content)) return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
  // 兼容 output_text 字段。
  return typeof data?.output_text === "string" ? data.output_text : "";
}

// 判断错误是否为超时/取消。
function isTimeoutError(error) {
  // AbortSignal.timeout 抛出 TimeoutError，外部取消抛出 AbortError。
  return error?.name === "TimeoutError" || error?.name === "AbortError";
}

// 调用分析模型：按候选顺序尝试，失败自动降级到下一个，全失败返回 ok:false。
export async function callAnalysisModel({ config = {}, messages = [], signal, maxTokens = 1500, timeoutMs, fetchImpl, deps = {} } = {}) {
  // 解析候选模型顺序。
  const candidates = resolveAnalysisCandidates(config);
  // 无可用模型直接失败。
  if (!candidates.length) return { ok: false, error: "no_analysis_model", attempts: [] };
  // 请求超时：显式参数 > 配置 > 环境变量 > 默认值。
  const timeout = Number(timeoutMs) || Number(config.timeoutMs) || Number(process.env.AUTO_OPTIMIZER_ANALYSIS_TIMEOUT_MS) || DEFAULT_ANALYSIS_TIMEOUT_MS;
  // 注入的 fetch 优先，生产使用全局 fetch。
  const request = fetchImpl || fetch;
  // 构造内部鉴权头（可注入）。
  const headers = await (deps.buildHeaders || buildInternalHeaders)();
  // 本机服务地址（可注入）。
  const baseUrl = String(deps.baseUrl || getOptimizerBaseUrl()).replace(/\/+$/, "");
  // 记录每次尝试结果，便于面板与日志排查。
  const attempts = [];
  // 按候选顺序逐个尝试。
  for (const model of candidates) {
    try {
      // 单次调用超时信号。
      const timeoutSignal = AbortSignal.timeout(timeout);
      // 合并外部取消信号与超时信号。
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      // 发起非流式聊天补全请求。
      const response = await request(`${baseUrl}/api/v1/chat/completions`, {
        method: "POST",
        headers,
        signal: combinedSignal,
        body: JSON.stringify({ model, stream: false, max_tokens: maxTokens, messages }),
      });
      // 读取响应文本。
      const raw = await response.text();
      // 非 2xx 记录状态并尝试下一个候选。
      if (!response.ok) {
        attempts.push({ model, ok: false, status: response.status, error: `http_${response.status}` });
        continue;
      }
      // 解析响应 JSON。
      let data = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        attempts.push({ model, ok: false, error: "invalid_json" });
        continue;
      }
      // 提取助手文本。
      const content = extractContent(data);
      // 空内容视为失败并尝试下一个候选。
      if (!String(content || "").trim()) {
        attempts.push({ model, ok: false, error: "empty_content" });
        continue;
      }
      // 成功记录。
      attempts.push({ model, ok: true });
      // 返回内容、用量与实际模型。
      return { ok: true, model, content, usage: data?.usage || null, attempts };
    } catch (error) {
      // 超时/取消归为 timeout，其余保留原始错误信息。
      const reason = isTimeoutError(error) ? "timeout" : (error?.message || "network_error");
      // 记录失败并继续降级。
      attempts.push({ model, ok: false, error: reason });
    }
  }
  // 全部候选失败，返回最后一次错误原因。
  return { ok: false, error: attempts[attempts.length - 1]?.error || "analysis_failed", attempts };
}

// 从配置或设置中解析分析模型配置：新字段 analysisModel 优先，回退旧 routerModel。
export function resolveAnalysisModelConfig(settings = {}) {
  // 新配置存在且为对象时优先使用。
  const analysis = settings?.analysisModel;
  // 新配置里合并主模型与 fallback 顺序。
  if (analysis && typeof analysis === "object") {
    return {
      model: analysis.model || settings.routerModel || "",
      fallbackOrder: Array.isArray(analysis.fallbackOrder) ? analysis.fallbackOrder : [],
      timeoutMs: Number(analysis.timeoutMs) || 0,
    };
  }
  // 仅有旧 routerModel 时作为单模型使用。
  return { model: settings?.routerModel || "", fallbackOrder: [], timeoutMs: 0 };
}
