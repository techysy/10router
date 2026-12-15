// 按需、串行、限量的模型能力探针；request 由调用方注入，便于完全 mock。

// 支持的评估维度。
export const PROBE_CAPABILITIES = ["text", "code", "tool", "vision"];

// 内置 1x1 红色 PNG，仅用于检查视觉输入和基本识别，不读取用户图片。
const RED_PIXEL_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=";

// 构造每个能力的固定请求体，所有内容均为测试数据。
export function buildProbeBody(capability) {
  // 文本只要求返回固定短语。
  if (capability === "text") {
    return { max_tokens: 32, messages: [{ role: "user", content: "Reply with exactly: OPTIMIZER_OK" }] };
  }
  // 代码探针要求返回固定函数名和结果，便于检查而非依赖 AI 评分。
  if (capability === "code") {
    return { max_tokens: 256, messages: [{ role: "user", content: "Write a JavaScript function named addTwo that returns a + b. Reply with code only." }] };
  }
  // 工具探针要求必须调用固定函数。
  if (capability === "tool") {
    return {
      max_tokens: 256,
      messages: [{ role: "user", content: "Call get_weather for city=Beijing. Do not answer in prose." }],
      tools: [{ type: "function", function: { name: "get_weather", description: "Get weather", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }],
      tool_choice: { type: "function", function: { name: "get_weather" } },
    };
  }
  // 视觉探针使用内置图片，要求回答看到的颜色。
  if (capability === "vision") {
    return { max_tokens: 64, messages: [{ role: "user", content: [{ type: "text", text: "What single color is this image? Answer with one word." }, { type: "image_url", image_url: { url: RED_PIXEL_PNG } }] }] };
  }
  // 未知能力不构造请求。
  throw new Error(`unsupported_probe_capability:${capability}`);
}

// 从响应中提取文本，仅用于当场断言，不返回给调用方持久化。
function responseText(data) {
  // 读取首个 choice 的内容。
  const content = data?.choices?.[0]?.message?.content;
  // 字符串直接返回。
  if (typeof content === "string") return content;
  // 多模态分片只拼接文本。
  if (Array.isArray(content)) return content.map((part) => typeof part?.text === "string" ? part.text : "").join(" ");
  // 兼容 output_text。
  return typeof data?.output_text === "string" ? data.output_text : "";
}

// 判断响应是否包含合法工具调用。
function hasToolCall(data) {
  // 读取首个消息。
  const message = data?.choices?.[0]?.message;
  // 标准 tool_calls 数组中至少一个带函数名或参数。
  if (Array.isArray(message?.tool_calls) && message.tool_calls.some((call) => call?.function?.name || call?.function?.arguments)) return true;
  // 兼容旧版 function_call 结构。
  return !!message?.function_call?.name;
}

// 根据 HTTP 和协议结果生成状态及安全证据。
export function classifyProbeResponse(capability, response, elapsedMs) {
  // HTTP 429 或带 retry-after 的响应归为限流。
  if (response?.status === 429 || response?.status === 403 && /rate|quota|limit/i.test(JSON.stringify(response?.data?.error || {}))) {
    return { status: "rate_limited", errorCategory: "rate_limit", evidence: { httpStatus: response.status } };
  }
  // 其他非 2xx 按上游状态分类，不保存错误正文。
  if (!response?.ok || response?.status < 200 || response?.status >= 300) {
    const category = response?.status === 401 || response?.status === 403 ? "forbidden" : response?.status >= 500 ? "server_error" : "request_rejected";
    return { status: "fail", errorCategory: category, evidence: { httpStatus: response?.status || null } };
  }
  // 工具能力必须出现合法调用，普通文本 OK 不算通过。
  if (capability === "tool") {
    return hasToolCall(response?.data)
      ? { status: "pass", errorCategory: null, evidence: { protocol: "tool_call" } }
      : { status: "fail", errorCategory: "tool_call_missing", evidence: { protocol: "tool_call" } };
  }
  // 提取文本用于本地断言。
  const text = responseText(response?.data);
  // 空回复视为失败而不是不支持。
  if (!text.trim()) return { status: "fail", errorCategory: "empty_response", evidence: { httpStatus: response?.status || 200 } };
  // 文本能力要求出现固定标记。
  if (capability === "text") {
    return /OPTIMIZER_OK/i.test(text)
      ? { status: "pass", errorCategory: null, evidence: { protocol: "text_marker", elapsedMs } }
      : { status: "fail", errorCategory: "marker_missing", evidence: { protocol: "text_marker" } };
  }
  // 代码能力检查函数名和参数，避免把任意 OK 当作代码能力。
  if (capability === "code") {
    return /addTwo/.test(text) && /a\s*\+\s*b/.test(text)
      ? { status: "pass", errorCategory: null, evidence: { protocol: "code_function" } }
      : { status: "fail", errorCategory: "code_assertion_failed", evidence: { protocol: "code_function" } };
  }
  // 视觉能力要求颜色词；纯 OK 或无法识别均不算通过。
  if (capability === "vision") {
    return /red|红/i.test(text)
      ? { status: "pass", errorCategory: null, evidence: { protocol: "vision_color" } }
      : { status: "fail", errorCategory: "vision_assertion_failed", evidence: { protocol: "vision_color" } };
  }
  // 未登记能力返回未知。
  return { status: "unknown", errorCategory: "unsupported_probe", evidence: {} };
}

// 执行一次模型的全部能力探针，严格串行。
export async function runModelProbes(options = {}) {
  // 读取模型列表并去重。
  const models = [...new Set((options.models || []).filter((model) => typeof model === "string" && model.trim()).map((model) => model.trim()))];
  // 读取设置，提供保守默认值。
  const settings = options.settings || {};
  // 限制单次模型数量。
  const maxModels = Math.max(1, Number(settings.probeMaxModelsPerRun) || 12);
  // 单批大小仅用于进度/分组，执行仍然串行。
  const batchSize = Math.max(1, Number(settings.probeBatchSize) || 3);
  // 连续限流停止阈值。
  const stopAfter = Math.max(1, Number(settings.probeStopAfterRateLimits) || 2);
  // 选择要评估的能力，默认四项。
  const capabilities = (options.capabilities || PROBE_CAPABILITIES).filter((capability) => PROBE_CAPABILITIES.includes(capability));
  // 保存所有结果。
  const results = [];
  // 保存被跳过的模型。
  const skipped = [];
  // 连续限流计数。
  let consecutiveRateLimits = 0;
  // 停止原因。
  let stoppedReason = null;
  // 逐个模型执行，绝不并发。
  for (let modelIndex = 0; modelIndex < models.length; modelIndex += 1) {
    // 固定当前模型，成功和异常分支都使用同一个显式值。
    const model = models[modelIndex];
    // 超过单次上限的模型不执行。
    if (modelIndex >= maxModels) {
      skipped.push(...models.slice(modelIndex).map((model) => ({ model, reason: "max_models_per_run" })));
      break;
    }
    // 外部取消或限流熔断时停止后续模型。
    if (options.signal?.aborted || stoppedReason) {
      skipped.push(...models.slice(modelIndex).map((model) => ({ model, reason: stoppedReason || "aborted" })));
      break;
    }
    // 每批边界只报告进度，不启动并行请求。
    if (modelIndex > 0 && modelIndex % batchSize === 0) options.onBatchBoundary?.({ completedModels: modelIndex, batchSize });
    // 逐个能力串行探测。
    for (const capability of capabilities) {
      // 外部取消时停止当前模型剩余能力。
      if (options.signal?.aborted) {
        stoppedReason = "aborted";
        break;
      }
      // 记录开始时间。
      const startedAt = Date.now();
      // 初始化结果。
      let result;
      try {
        // 调用注入的请求函数。
        const response = await options.request({ model, capability, body: buildProbeBody(capability), signal: options.signal, timeoutMs: settings.probeTimeoutMs });
        // 计算延迟。
        const latencyMs = Date.now() - startedAt;
        // 分类协议结果。
        const classified = classifyProbeResponse(capability, response, latencyMs);
        // 构造不含回答正文的评估记录。
        result = { model, capability, evidenceSource: "probe", latencyMs, assessedAt: new Date().toISOString(), ...classified };
      } catch (error) {
        // 计算失败耗时。
        const latencyMs = Date.now() - startedAt;
        // 超时和主动中止单独分类。
        const category = error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "transport";
        result = { model, capability, status: category === "timeout" ? "timeout" : "fail", evidenceSource: "probe", latencyMs, errorCategory: category, evidence: { protocol: capability } };
      }
      // 连续限流按模型维度累计，任何非限流结果都会清零。
      if (result.status === "rate_limited") consecutiveRateLimits += 1;
      else consecutiveRateLimits = 0;
      // 保存结果。
      results.push(result);
      // 通知调用方持久化单条结果。
      options.onResult?.(result);
      // 达到阈值时停止整个运行，避免继续撞击供应商。
      if (consecutiveRateLimits >= stopAfter) {
        stoppedReason = "rate_limit_circuit_open";
        break;
      }
    }
  }
  // 返回结果、跳过项和停止原因。
  return { results, skipped, stoppedReason };
}
