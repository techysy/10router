// 按需、串行、限量的模型能力探针；request 由调用方注入，便于完全 mock。
// 引入繁忙度慢变量：高繁忙模型探测顺序后置，并按供应商交叉调度避免连续撞击同一家。
import { getModelBusyness, BUSYNESS_TUNING } from "./modelBusyness.js";

// 实际启用的评估维度：目前只有 text 标记探针。
// code/tool/vision 的请求体与断言保留在下方，但不在白名单内，runModelProbes 与
// /api/optimizer/evaluate 的白名单过滤会让这些分支不可达——文档与面板不得宣称已支持。
export const PROBE_CAPABILITIES = ["text"];

// 单模型超时与整体预算的兜底值：即使调用方没有注入超时，探针也不会无限等待。
export const PROBE_TIMEOUT_FALLBACK_MS = 90000;
export const PROBE_RUN_BUDGET_FALLBACK_MS = 600000;
// 允许范围与设置层保持一致，防止旧配置或调用方传入异常值。
const PROBE_TIMEOUT_MIN_MS = 5000;
const PROBE_TIMEOUT_MAX_MS = 300000;
const PROBE_BUDGET_MIN_MS = 10000;
const PROBE_BUDGET_MAX_MS = 7200000;

// 构造超时错误，错误名与 fetch 的 AbortSignal.timeout 保持一致。
function probeTimeoutError() {
  return Object.assign(new Error("probe_timeout"), { name: "TimeoutError" });
}

// 给任意注入的请求函数加独立超时：调用方不实现超时也不会把整批任务卡死。
async function requestWithTimeout(request, args, timeoutMs, outerSignal) {
  // 已经取消时不再发起新请求，避免取消后仍然打到上游。
  if (outerSignal?.aborted) throw Object.assign(new Error("probe_aborted"), { name: "AbortError" });
  const controller = new AbortController();
  let timer = null;
  let onOuterAbort = null;
  const aborted = new Promise((_, reject) => {
    const fail = (error) => {
      if (controller.signal.aborted) return;
      controller.abort();
      reject(error);
    };
    timer = setTimeout(() => fail(probeTimeoutError()), timeoutMs);
    onOuterAbort = () => fail(Object.assign(new Error("probe_aborted"), { name: "AbortError" }));
    if (outerSignal) {
      if (outerSignal.aborted) onOuterAbort();
      else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  });
  try {
    return await Promise.race([
      // 用 then 包一层，同步抛错也会进入同一超时/取消竞态。
      Promise.resolve().then(() => request({ ...args, signal: controller.signal, timeoutMs })),
      aborted,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (outerSignal && onOuterAbort) outerSignal.removeEventListener("abort", onOuterAbort);
  }
}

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

// 默认调度种子：固定值让同一批模型得到可复现的组内随机顺序。
export const PROBE_SCHEDULE_SEED = 0x5f3759df;

// mulberry32：小而稳定的可播种伪随机数，避免依赖 Math.random 造成不可复现。
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// 原地洗牌，返回同一个数组便于链式使用。
function shuffleInPlace(list, random) {
  for (let index = list.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [list[index], list[swap]] = [list[swap], list[index]];
  }
  return list;
}

// 繁忙分档：直接复用繁忙度模块的高/中阈值，避免两套口径漂移。
function busyTier(score) {
  const value = Number(score) || 0;
  if (value >= BUSYNESS_TUNING.highThreshold) return 2;
  if (value >= BUSYNESS_TUNING.mediumThreshold) return 1;
  return 0;
}

// 构造探针调度顺序：按供应商轮转交叉，组内按繁忙档 + 固定种子随机。
export function buildProbeSchedule(models = [], options = {}) {
  // 当前时间。
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  // 固定种子：显式传入优先，未传时使用模块常量，保证可复现。
  const seed = Number.isFinite(Number(options.seed)) ? Math.trunc(Number(options.seed)) : PROBE_SCHEDULE_SEED;
  // 供应商解析函数：优先使用调用方映射，否则按斜杠前缀。
  const providerOf = typeof options.providerOf === "function"
    ? options.providerOf
    : (model) => String(model).split("/")[0] || "";
  // 每个供应商各自持有一条随机流，避免组之间的洗牌互相影响。
  const randomByProvider = new Map();
  // 读取每个模型的繁忙分并保留原始索引。
  const entries = (Array.isArray(models) ? models : []).map((model, index) => ({
    model,
    index,
    provider: providerOf(model) || "__unknown__",
    busyScore: getModelBusyness(model, { nowMs, includeCooldown: false }).score,
  }));
  // 按供应商分组，并记录组首次出现的顺序。
  const groups = new Map();
  for (const entry of entries) {
    if (!groups.has(entry.provider)) {
      groups.set(entry.provider, { provider: entry.provider, firstIndex: entry.index, entries: [], lastPick: -1, taken: 0 });
      randomByProvider.set(entry.provider, seededRandom(seed));
    }
    groups.get(entry.provider).entries.push(entry);
  }
  // 组内排序：先按繁忙档升序，再在同一档内用固定种子洗牌；高档模型因此仍然后置。
  for (const group of groups.values()) {
    const tiers = [[], [], []];
    for (const entry of group.entries) tiers[busyTier(entry.busyScore)].push(entry);
    const random = randomByProvider.get(group.provider);
    group.entries = tiers.flatMap((tier) => shuffleInPlace(tier, random));
  }
  // 轮转输出列表。
  const schedule = [];
  // 上一次选中的供应商，用于避免相邻两个模型来自同一家。
  let lastProvider = null;
  // 每次挑选后递增，作为“最近使用”的序号。
  let pickClock = 0;
  // 直到所有模型取完。
  while (schedule.length < entries.length) {
    // 仍有剩余模型的供应商组。
    const candidates = [...groups.values()].filter((group) => group.taken < group.entries.length);
    // 没有候选说明已经取完。
    if (!candidates.length) break;
    // 优先排除上一次的供应商；只剩它时无可避免地连续。
    const preferred = candidates.length > 1 ? candidates.filter((group) => group.provider !== lastProvider) : candidates;
    // 选择最久未被使用的组（lastPick 最小）；同一时刻按组首次出现顺序稳定决胜。
    preferred.sort((left, right) => left.lastPick - right.lastPick || left.firstIndex - right.firstIndex);
    const chosen = preferred[0];
    // 取组内下一个模型。
    schedule.push(chosen.entries[chosen.taken].model);
    // 更新该组游标与最近使用时间。
    chosen.taken += 1;
    chosen.lastPick = pickClock;
    pickClock += 1;
    lastProvider = chosen.provider;
  }
  // 返回调度顺序。
  return schedule;
}

// 执行一次模型的全部能力探针；单个模型内部严格串行，可按并发度并行多个模型。
export async function runModelProbes(options = {}) {
  // 读取模型列表并去重。
  let models = [...new Set((options.models || []).filter((model) => typeof model === "string" && model.trim()).map((model) => model.trim()))];
  // 读取设置，提供保守默认值。
  const settings = options.settings || {};
  // 判断某个 provider 是否需要跳过。
  const skipProviders = new Set((options.skipProviders || []).filter((provider) => typeof provider === "string" && provider.trim()).map((provider) => provider.trim()));
  // 提供 modelId → provider 映射的回调；不传时跳过 provider 过滤。
  const modelProviderOf = typeof options.modelProviderOf === "function" ? options.modelProviderOf : null;
  // 跳过的模型集合，用于记录跳过原因。
  const skipped = [];
  // 如果有跳过配置，从模型列表里过滤掉对应 provider 的模型。
  if (skipProviders.size > 0 && modelProviderOf) {
    const filtered = models.filter((modelId) => {
      const provider = modelProviderOf(modelId);
      if (provider && skipProviders.has(provider)) {
        skipped.push({ model: modelId, reason: "provider_cooling", provider });
        return false;
      }
      return true;
    });
    models = filtered;
    // 如果所有模型都被冷却跳过，直接返回空结果。
    if (!models.length) {
      return { results: [], skipped, stoppedReason: "all_providers_cooling" };
    }
  }
  // 限制单次模型数量。
  const maxModels = Math.max(1, Number(settings.probeMaxModelsPerRun) || 12);
  // 单批大小仅用于进度/分组。
  const batchSize = Math.max(1, Number(settings.probeBatchSize) || 3);
  // 连续限流停止阈值。
  const stopAfter = Math.max(1, Number(settings.probeStopAfterRateLimits) || 2);
  // 并发度限制在 1-4；默认 1 保持单探测串行，全部探测可显式提高。
  const concurrency = Math.min(4, Math.max(1, Number(options.concurrency ?? settings.probeConcurrency) || 1));
  // 瞬时失败重试次数限制在 0-3。
  const retries = Math.min(3, Math.max(0, Number(options.retries ?? settings.probeRetries) || 0));
  // 单模型超时：限制在 5 秒到 5 分钟，调用方未实现超时时由这里兜底。
  const timeoutMs = Math.min(PROBE_TIMEOUT_MAX_MS, Math.max(PROBE_TIMEOUT_MIN_MS, Number(options.timeoutMs ?? settings.probeTimeoutMs) || PROBE_TIMEOUT_FALLBACK_MS));
  // 整批预算：限制在 10 秒到 2 小时，避免一次探测永远跑不完。
  const budgetMs = Math.min(PROBE_BUDGET_MAX_MS, Math.max(PROBE_BUDGET_MIN_MS, Number(options.budgetMs ?? settings.probeRunBudgetMs) || PROBE_RUN_BUDGET_FALLBACK_MS));
  // 预算截止时间；所有 worker 共享。
  const deadline = Date.now() + budgetMs;
  // 判断整批预算是否已经耗尽。
  const budgetExhausted = () => Date.now() >= deadline;
  // 选择要评估的能力，默认四项。
  const capabilities = (options.capabilities || PROBE_CAPABILITIES).filter((capability) => PROBE_CAPABILITIES.includes(capability));
  // 保存所有结果。
  const results = [];
  // skipped 已在上方声明（含 provider_cooling 预跳过项）。
  // 连续限流计数。
  let consecutiveRateLimits = 0;
  // 停止原因。
  let stoppedReason = null;
  // 超出单次上限的模型不执行，先统一记录跳过。
  const runnable = models.slice(0, maxModels);
  if (models.length > maxModels) {
    skipped.push(...models.slice(maxModels).map((model) => ({ model, reason: "max_models_per_run" })));
  }
  // 探针实际调度顺序：高繁忙模型后置，并按供应商交叉轮转。
  const probeQueue = buildProbeSchedule(runnable, { nowMs: options.nowMs, providerOf: modelProviderOf, seed: options.seed });
  // 共享游标，保证每个模型只被一个 worker 取得。
  let cursor = 0;
  // 已完成模型数，用于进度回调。
  let completedModels = 0;
  // 总模型数，用于进度回调。
  const total = runnable.length;
  // 探测单个模型的全部能力。
  const probeModel = async (model) => {
    // 逐个能力串行探测。
    for (const capability of capabilities) {
      // 外部取消或熔断时停止当前模型剩余能力。
      if (options.signal?.aborted) {
        stoppedReason = stoppedReason || "aborted";
        return;
      }
      if (stoppedReason) return;
      // 整体预算耗尽后不再发起下一个能力请求。
      if (budgetExhausted()) {
        stoppedReason = stoppedReason || "run_budget_exceeded";
        return;
      }
      // 记录开始时间。
      const startedAt = Date.now();
      // 初始化结果。
      let result;
      // 瞬时错误的重试计数。
      let attempt = 0;
      while (true) {
        try {
          // 单次请求超时不能超过整批剩余预算，保证预算耗尽时一定收尾。
          const attemptTimeoutMs = Math.max(1000, Math.min(timeoutMs, deadline - Date.now()));
          // 调用注入的请求函数；超时、取消和同步抛错都在这里收敛。
          const response = await requestWithTimeout(options.request, { model, capability, body: buildProbeBody(capability) }, attemptTimeoutMs, options.signal);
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
        // 只对超时和传输错误重试；协议失败不重试，避免重复计费。
        const transient = result.errorCategory === "timeout" || result.errorCategory === "transport";
        if (!transient || attempt >= retries || options.signal?.aborted || budgetExhausted()) break;
        attempt += 1;
      }
      // 连续限流按模型维度累计，任何非限流结果都会清零。
      if (result.status === "rate_limited") consecutiveRateLimits += 1;
      else consecutiveRateLimits = 0;
      // 保存结果。
      results.push(result);
      // 通知调用方持久化单条结果。
      options.onResult?.(result);
      // 预算在请求期间耗尽时，保存当前结果后停止后续模型。
      if (budgetExhausted()) {
        stoppedReason = stoppedReason || "run_budget_exceeded";
        return;
      }
      // 达到阈值时停止整个运行，避免继续撞击供应商。
      if (consecutiveRateLimits >= stopAfter) {
        stoppedReason = "rate_limit_circuit_open";
        return;
      }
    }
  };
  // worker 循环取下一个模型，直到游标耗尽或外部停止。
  const worker = async () => {
    while (true) {
      // 外部取消时停止。
      if (options.signal?.aborted) {
        stoppedReason = stoppedReason || "aborted";
        return;
      }
      // 暂停时不再领取新模型，等待在途模型自然完成并落库。
      if (options.shouldPause?.()) {
        stoppedReason = stoppedReason || "paused";
        return;
      }
      // 熔断后不再领取新模型。
      if (stoppedReason) return;
      // 整体预算耗尽时不再领取新模型，未领取的模型统一记为跳过。
      if (budgetExhausted()) {
        stoppedReason = stoppedReason || "run_budget_exceeded";
        return;
      }
      // 领取下一个模型。
      const index = cursor;
      cursor += 1;
      // 没有更多模型时结束。
      if (index >= runnable.length) return;
      // 串行模式保留原有批边界回调。
      if (concurrency === 1 && index > 0 && index % batchSize === 0) options.onBatchBoundary?.({ completedModels: index, batchSize });
      // 探测当前模型（按繁忙度与供应商交叉后的调度顺序）。
      await probeModel(probeQueue[index]);
      // 更新完成数和进度。
      completedModels += 1;
      options.onProgress?.({ completed: completedModels, total });
    }
  };
  // 按并发度启动 worker；单探测时等价于原有串行循环。
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, runnable.length)) }, worker));
  // 停止或中止时，未领取的模型统一记录跳过原因。
  if (stoppedReason && cursor < runnable.length) {
    skipped.push(...probeQueue.slice(cursor).map((model) => ({ model, reason: stoppedReason })));
  }
  // 按原始模型顺序返回结果，保证调用方展示稳定。
  const order = new Map(runnable.map((model, index) => [model, index]));
  results.sort((left, right) => (order.get(left.model) ?? 0) - (order.get(right.model) ?? 0));
  // 返回结果、跳过项和停止原因。
  return { results, skipped, stoppedReason };
}
