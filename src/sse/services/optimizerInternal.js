// 优化器内部调用：复用本机 OpenAI 兼容入口，并防止请求递归触发优化任务。
import { getApiKeys } from "@/lib/localDb";
import { CLI_TOKEN_HEADER, readCliToken } from "@/lib/auth/authHeaders";
import { safeEqual } from "@/lib/auth/safeEqual";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { UPDATER_CONFIG } from "@/shared/constants/config";

// 防递归请求头常量，聊天入口只把它视为内部优化器流量。
export const OPTIMIZER_INTERNAL_HEADER = "x-10r-internal-optimizer";
// 本机 CLI token 的盐与现有模型测试探针保持一致。
const CLI_TOKEN_SALT = "9r-cli-auth";

// 验证内部请求来源；仅伪造专用头但没有本机 CLI token 的请求按普通客户端处理。
export async function isVerifiedOptimizerRequest(request) {
  // 没有内部声明时不读取机器标识。
  if (request?.headers?.get?.(OPTIMIZER_INTERNAL_HEADER) !== "1") return false;
  // 读取新旧 CLI 请求头。
  const token = readCliToken(request);
  if (!token) return false;
  try {
    // 常量时间比较，异常时失败关闭为普通请求。
    return safeEqual(token, await getConsistentMachineId(CLI_TOKEN_SALT));
  } catch {
    return false;
  }
}

// 构造本机服务地址，兼容 standalone 注入端口和默认端口。
export function getOptimizerBaseUrl() {
  // 优先使用显式内部地址，其次使用当前端口。
  const base = process.env.AUTO_OPTIMIZER_BASE_URL || `http://127.0.0.1:${process.env.PORT || UPDATER_CONFIG.appPort}`;
  // 去掉末尾斜杠，避免拼接出双斜杠。
  return base.replace(/\/+$/, "");
}

// 生成内部请求头；API Key 存在时使用活动 Key，CLI token 用于本机鉴权。
export async function buildInternalHeaders() {
  // 读取活动 API Key，失败时仍可尝试 CLI token。
  let apiKey = null;
  try {
    const keys = await getApiKeys();
    apiKey = keys.find((key) => key.isActive !== false)?.key || null;
  } catch {}
  // 构造 JSON 请求头。
  const headers = { "Content-Type": "application/json", [OPTIMIZER_INTERNAL_HEADER]: "1" };
  // 有 Key 时加入标准 Authorization。
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  // 加入本机 CLI 鉴权头。
  headers[CLI_TOKEN_HEADER] = await getConsistentMachineId(CLI_TOKEN_SALT);
  // 返回请求头。
  return headers;
}

// 从聊天补全响应中提取文本，兼容 message.content 的字符串和分片形式。
function extractChatText(data) {
  // 读取第一个 choice 的消息内容。
  const content = data?.choices?.[0]?.message?.content;
  // 字符串内容直接返回。
  if (typeof content === "string") return content;
  // 分片内容只拼接文本片段，忽略图片等非文本数据。
  if (Array.isArray(content)) return content.map((part) => typeof part?.text === "string" ? part.text : "").join("");
  // 兼容少数提供商的 output_text 字段。
  return typeof data?.output_text === "string" ? data.output_text : "";
}

// 从可能包含 Markdown 代码块的文本中提取 JSON 对象。
export function parseOptimizerJson(text) {
  // 非字符串无法解析。
  if (typeof text !== "string") throw new Error("AI 返回为空");
  // 去除代码块围栏。
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  // 先尝试整体解析。
  try {
    return JSON.parse(cleaned);
  } catch {}
  // 再提取第一个完整对象区间，忽略模型前后的解释文字。
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  // 没有有效区间时抛错，由分析服务降级。
  if (start < 0 || end <= start) throw new Error("AI 未返回 JSON");
  // 解析对象子串。
  return JSON.parse(cleaned.slice(start, end + 1));
}

// 调用决策模型分析脱敏统计，只接受受限 JSON 建议。
export async function callOptimizerAi({ model, payload, signal, timeoutMs }) {
  // 构造内部鉴权头。
  const headers = await buildInternalHeaders();
  // 使用环境变量或默认 20 秒超时。
  const timeout = timeoutMs || Number(process.env.AUTO_OPTIMIZER_DECISION_TIMEOUT_MS) || 20000;
  // 合并调用方取消信号与超时信号；任一触发都会中止请求。
  const timeoutSignal = AbortSignal.timeout(timeout);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  // 发送固定系统指令和聚合数据，不包含对话正文。
  const response = await fetch(`${getOptimizerBaseUrl()}/api/v1/chat/completions`, {
    method: "POST",
    headers,
    signal: combinedSignal,
    body: JSON.stringify({
      model,
      stream: false,
      max_tokens: 1200,
      messages: [
        { role: "system", content: "你是供应商限流分析器。只依据给定聚合统计判断，不虚构事实。必须返回 JSON：{\"summary\":\"简短中文\",\"suggestions\":[{\"type\":\"pause_model|reorder_model|add_model|none\",\"model\":\"provider/model\",\"durationSeconds\":300,\"priority\":20,\"reason\":\"中文原因\",\"confidence\":0到1,\"evidenceKeys\":[]}]}。reorder_model 的 priority 为 0 到 100 的提前强度：越大表示越应在组合请求顺序中靠前，默认 20。不要输出 comboName，由系统按授权组合展开。不要输出 Markdown。" },
        { role: "user", content: JSON.stringify(payload) },
      ],
    }),
  });
  // 读取响应文本。
  const raw = await response.text();
  // 非 2xx 抛出脱敏错误类别，不把上游正文写入摘要。
  if (!response.ok) throw new Error(`optimizer_ai_http_${response.status}`);
  // 解析响应 JSON。
  const data = JSON.parse(raw);
  // 提取模型文本。
  const text = extractChatText(data);
  // 解析并返回建议对象。
  return parseOptimizerJson(text);
}

// 执行一次固定能力探针；请求内容由 probes.js 生成，不携带用户对话。
export async function requestOptimizerProbe({ model, capability, body, signal, timeoutMs }) {
  // 构造内部鉴权和防递归头。
  const headers = await buildInternalHeaders();
  // 使用配置超时或调用方超时。
  const timeout = timeoutMs || 90000;
  // 发送到现有聊天入口，确保评估覆盖真实网关协议。
  const response = await fetch(`${getOptimizerBaseUrl()}/api/v1/chat/completions`, {
    method: "POST",
    headers,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    body: JSON.stringify({ ...body, model, stream: false }),
  });
  // 读取原始响应用于协议断言，但不持久化正文。
  const rawText = await response.text();
  // 尝试解析 JSON。
  let data = null;
  try { data = rawText ? JSON.parse(rawText) : null; } catch {}
  // 返回统一响应结构。
  return { status: response.status, ok: response.ok, data, headers: Object.fromEntries(response.headers.entries()) };
}
