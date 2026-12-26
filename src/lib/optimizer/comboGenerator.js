// 证据化组合生成：只做内存计算，不读取数据库、不访问网络，也不写入组合。

// 复用统一的供应商和禁用模型身份判断。
import { isModelDisabled, modelLeafName, modelProviderName } from "./modelIdentity.js";
// 供应商别名归一化：屏蔽列表与候选 provider 可能是 alias，需统一到 registry id 再比较。
import { canonicalProviderId } from "./providerAliases.js";
// 复用统一评分口径：综合分为 text/code/tool 平均，图片与音频各取自身分数。
import { aggregateModelCapabilityScores, applyManualScoreOverrides, buildCapabilityScores, SCORE_CAPABILITY_GROUPS } from "./capabilityScore.js";
// 每个候选都带一个非空排序值；缺失评分时用默认分兜底。
import { capabilityToSortValue } from "./comboSort.js";
// 繁忙度慢变量：高繁忙模型在生成组合时降权并标注风险。
import { BUSYNESS_TUNING, busynessKey } from "./modelBusyness.js";
// 模型标签优先级：供组合候选排序按角色维度优先挑选。
import { resolveModelTag, modelTagPriority, isNegativeModelTag } from "./modelTags.js";

// 目标能力与现有探针、目录中常见别名的对应关系。
const CAPABILITY_GROUPS = {
  text: ["text", "chat", "completion", "text_completion"],
  code: ["code", "coding", "reasoning", "software_development"],
  tool: ["tool", "tools", "function", "functions", "function_call", "function_calling", "tool_call", "tool_calls", "tool_calling"],
  structured: ["structured", "json_schema", "json", "structured_output", "structured_outputs"],
  vision: ["vision", "image", "images", "image_input", "visual", "multimodal"],
  audio: ["audio", "audioInput", "audio_input", "speech", "speech_input"],
  pdf: ["pdf", "document", "documents", "document_input"],
  video: ["video", "videoInput", "video_input", "video_understanding"],
};

// 证据来源在摘要中的固定展示顺序。
const EVIDENCE_SOURCES = ["probe", "catalog", "traffic", "ai_inferred"];

// 分数维度到实际能力键的映射直接复用 capabilityScore.js 的分组口径，
// composite = text/code/tool 平均，vision 与 audio 各自独立，避免两处定义漂移。

// 分数维度到探针评估使用的代表能力，composite 取最基础的 text 探针。
const SCORE_DIMENSION_ASSESS_CAPABILITY = {
  composite: "text",
  vision: "vision",
  audio: "audio",
};

// 将任意输入规范化为受支持的分数维度，未知值回退到 composite。
function canonicalScoreDimension(value) {
  // 规范化输入后取小写。
  const normalized = normalizeCapability(value);
  // 命中受支持维度时返回。
  if (Object.prototype.hasOwnProperty.call(SCORE_CAPABILITY_GROUPS, normalized)) return normalized;
  // 兼容旧调用传入的 text/vision/audio 等能力名。
  if (Object.prototype.hasOwnProperty.call(SCORE_DIMENSION_ASSESS_CAPABILITY, normalized)) return normalized;
  // 未知维度统一按综合分处理。
  return "composite";
}

// 判断值是否为普通对象，避免把数组和 null 当作目录映射。
function isPlainObject(value) {
  // 普通对象或数据库 JSON 对象都可以继续读取字段。
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 将数组、Set 和单值统一转成数组。
function toArray(value) {
  // 空值表示没有条目。
  if (value === null || value === undefined) return [];
  // 数组可以直接使用。
  if (Array.isArray(value)) return value;
  // Set 常用于白名单和禁用集合。
  if (value instanceof Set) return Array.from(value);
  // 其余单值包装成数组。
  return [value];
}

// 读取可作为模型标识的字符串。
function cleanModelRef(value) {
  // 字符串去除首尾空白。
  if (typeof value === "string") return value.trim();
  // 有限数字也可作为模型标识。
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  // 其他类型不能安全地转换为模型名。
  return "";
}

// 规范化能力名称，消除大小写、空格和连字符差异。
function normalizeCapability(value) {
  // 空能力返回空字符串。
  if (value === null || value === undefined) return "";
  // 统一为小写，并把空白和连字符转换为下划线。
  return String(value).trim().toLowerCase().replace(/[\s-]+/g, "_");
}

// 建立别名到标准能力的映射。
const CAPABILITY_ALIASES = new Map();

// 逐个注册目标能力及其别名。
for (const [canonical, aliases] of Object.entries(CAPABILITY_GROUPS)) {
  // 标准名称自身也需要注册。
  CAPABILITY_ALIASES.set(canonical, canonical);
  // 注册该能力的所有常见写法。
  for (const alias of aliases) CAPABILITY_ALIASES.set(normalizeCapability(alias), canonical);
}

// 将任意能力别名转换为标准能力名称。
function canonicalCapability(value) {
  // 先规范化输入。
  const normalized = normalizeCapability(value);
  // 已知别名返回标准名称，未知能力保留规范化结果。
  return CAPABILITY_ALIASES.get(normalized) || normalized;
}

// 为字符串或模型对象生成用于匹配白名单、禁用表和评估行的别名集合。
function modelAliases(value, provider = "", extraRefs = []) {
  // 使用集合避免重复别名。
  const aliases = new Set();
  // 对象允许同时提供 id、model 和 name。
  if (isPlainObject(value)) {
    // 读取供应商字段。
    provider = provider || cleanModelRef(value.provider);
    // 将对象中的模型相关字段加入别名。
    for (const part of [value.id, value.model, value.name]) {
      // 清理单个模型标识。
      const ref = cleanModelRef(part);
      // 空标识没有匹配意义。
      if (ref) aliases.add(ref);
    }
  } else {
    // 字符串或数字直接作为模型标识。
    const ref = cleanModelRef(value);
    // 非空时加入集合。
    if (ref) aliases.add(ref);
  }
  // 追加调用方提供的其他标识。
  for (const part of extraRefs) {
    // 清理追加的标识。
    const ref = cleanModelRef(part);
    // 非空时加入集合。
    if (ref) aliases.add(ref);
  }
  // 如果存在供应商，则补充 provider|model 形式。
  if (provider) {
    // 逐个为已有标识生成带供应商前缀的别名。
    for (const ref of Array.from(aliases)) aliases.add(`${provider}|${ref}`);
  }
  // 返回别名集合。
  return aliases;
}

// 构造候选模型的统一内部结构。
function readCandidate(entry, originalIndex) {
  // 字符串候选直接作为路由模型名。
  if (!isPlainObject(entry)) {
    // 读取非空模型标识。
    const id = cleanModelRef(entry);
    // 返回字符串候选结构。
    return {
      id,
      name: id,
      provider: modelProviderName(id),
      leafName: modelLeafName(id),
      aliases: modelAliases(id),
      raw: null,
      originalIndex,
      routable: true,
    };
  }
  // 对象优先使用 id，其次使用 model。
  const id = cleanModelRef(entry.id) || cleanModelRef(entry.model);
  // name 只用于展示和匹配，不能替代缺失的路由标识。
  const name = cleanModelRef(entry.name) || id;
  // 读取可选供应商。
  const provider = cleanModelRef(entry.provider);
  // 显式标记不可路由或不可用的对象应被排除。
  const routable = entry.routable !== false && entry.available !== false;
  // 返回对象候选结构；供应商缺省时由完整 ID 前缀补全。
  return {
    id,
    name,
    provider: modelProviderName(id, provider),
    leafName: modelLeafName(id),
    aliases: modelAliases(entry),
    raw: entry,
    originalIndex,
    routable,
  };
}

// 把白名单或禁用列表转换为别名集合。
function buildReferenceSet(values) {
  // 创建空集合。
  const refs = new Set();
  // 逐项处理传入值。
  for (const value of toArray(values)) {
    // 将该项的所有别名加入集合。
    for (const alias of modelAliases(value)) refs.add(alias);
  }
  // 返回可用于快速判断的集合。
  return refs;
}

// 判断目录值是否明确表示支持。
function isPositiveCatalogValue(value) {
  // true 和数字 1 是明确支持。
  if (value === true || value === 1) return true;
  // 字符串支持多种常见目录写法。
  if (typeof value === "string") {
    // 清理并转小写后判断。
    const normalized = value.trim().toLowerCase();
    // 这些值表示明确支持。
    return ["true", "yes", "supported", "available", "enabled"].includes(normalized);
  }
  // 其他值不能证明支持。
  return false;
}

// 递归提取目录中的能力声明，限制深度并避免循环引用。
function collectCatalogCapabilities(value, result, seen = new Set(), depth = 0) {
  // 空值和过深结构直接结束。
  if (value === null || value === undefined || depth > 5) return result;
  // 字符串可能是单个能力或能力列表。
  if (typeof value === "string") {
    // 拆分逗号、分号和空白分隔的能力字符串。
    for (const part of value.split(/[,;\s]+/)) {
      // 清理非空能力名。
      const capability = canonicalCapability(part);
      // 只记录非空项。
      if (capability) result.add(capability);
    }
    // 返回当前结果。
    return result;
  }
  // 数组逐项递归处理。
  if (Array.isArray(value)) {
    // 数组中的每一项都可能是能力或能力对象。
    for (const item of value) collectCatalogCapabilities(item, result, seen, depth + 1);
    // 返回当前结果。
    return result;
  }
  // 非对象值没有可提取的字段。
  if (!isPlainObject(value)) return result;
  // 已处理过的对象不再递归，避免循环引用。
  if (seen.has(value)) return result;
  // 标记当前对象已访问。
  seen.add(value);
  // 能力条目可能直接带 name、capability 或 type。
  const explicitName = value.capability || value.name || value.type || value.modality;
  // 显式能力条目只有在未明确否定时才算声明。
  if (explicitName && value.supported !== false && value.available !== false) {
    // 加入该条目声明的标准能力。
    result.add(canonicalCapability(explicitName));
  }
  // 遍历对象字段，识别 { vision: true } 一类结构。
  for (const [key, child] of Object.entries(value)) {
    // 将字段名转换为标准能力。
    const capability = canonicalCapability(key);
    // 布尔或状态值明确支持时记录能力。
    if (isPositiveCatalogValue(child)) result.add(capability);
    // 兼容 { vision: { supported: true } } 形式的能力状态对象。
    if (child && typeof child === "object" && !Array.isArray(child)) {
      // 读取嵌套对象的 supported、available 或 enabled 状态。
      const nestedSupport = child.supported ?? child.available ?? child.enabled;
      // 只有明确肯定的状态才记录能力。
      if (isPositiveCatalogValue(nestedSupport)) result.add(capability);
      // 兼容 { vision: { modalities: ["image"] } } 形式的模态数组。
      const nestedModalities = child.modalities || child.input || child.inputModalities;
      // 模态列表包含对应目标或图片等别名时也视为目录声明。
      if (Array.isArray(nestedModalities) && nestedModalities.length > 0) result.add(capability);
    }
    // 非空数组形式的输入模态也可表示支持。
    if (CAPABILITY_ALIASES.has(normalizeCapability(key)) && Array.isArray(child) && child.length > 0) {
      result.add(capability);
    }
    // 对象和数组继续递归，以兼容 capabilities、modalities 和 input 等嵌套结构。
    if (child && typeof child === "object") collectCatalogCapabilities(child, result, seen, depth + 1);
  }
  // 返回提取出的能力集合。
  return result;
}

// 安全读取对象自有字段，兼容普通映射和 Map。
function readOwnValue(object, key) {
  // Map 使用 get 读取。
  if (object instanceof Map) return object.get(key);
  // 普通对象仅读取自有属性。
  if (isPlainObject(object) && Object.prototype.hasOwnProperty.call(object, key)) return object[key];
  // 不存在时返回 undefined。
  return undefined;
}

// 判断映射是否包含指定键。
function hasOwnKey(object, key) {
  // Map 使用 has 判断。
  if (object instanceof Map) return object.has(key);
  // 普通对象使用自有属性判断。
  return isPlainObject(object) && Object.prototype.hasOwnProperty.call(object, key);
}

// 提取某个候选模型自己的目录能力。
function readCatalogCapabilities(candidate, catalogCapabilities) {
  // 创建空的能力集合。
  const capabilities = new Set();
  // 先读取模型对象上的 catalogCapabilities 字段。
  if (candidate.raw && candidate.raw.catalogCapabilities) {
    collectCatalogCapabilities(candidate.raw.catalogCapabilities, capabilities);
  }
  // 全局目录可能按 models 字段分组。
  const containers = [catalogCapabilities];
  // 同时兼容 catalogCapabilities.models 映射。
  if (catalogCapabilities && typeof catalogCapabilities === "object" && catalogCapabilities.models) {
    containers.push(catalogCapabilities.models);
  }
  // 同时兼容按 provider 再按 model 嵌套的目录。
  if (candidate.provider && catalogCapabilities && typeof catalogCapabilities === "object") {
    // 读取当前供应商的目录分组。
    const providerCatalog = readOwnValue(catalogCapabilities, candidate.provider);
    // 供应商分组是对象时加入候选容器。
    if (providerCatalog && typeof providerCatalog === "object") containers.push(providerCatalog);
  }
  // 在每个模型映射容器中按候选别名查找目录。
  for (const container of containers) {
    // 空容器直接跳过。
    if (!container || typeof container !== "object") continue;
    // 逐个尝试模型标识别名。
    for (const alias of candidate.aliases) {
      // 只读取确实存在的字段。
      if (hasOwnKey(container, alias)) {
        // 提取该模型对应的能力声明。
        collectCatalogCapabilities(readOwnValue(container, alias), capabilities);
      }
    }
  }
  // 兼容 { vision: ["model-a"] } 形式的能力到模型反向索引，并汇总全部技能。
  if (catalogCapabilities && typeof catalogCapabilities === "object") {
    // 逐个检查标准能力及其常见别名。
    for (const [capability, aliases] of Object.entries(CAPABILITY_GROUPS)) {
      // 遍历该能力的所有目录字段名。
      for (const alias of aliases) {
        // 读取该能力下的模型列表。
        const indexedModels = readOwnValue(catalogCapabilities, alias);
        // 只处理数组形式的模型列表。
        if (!Array.isArray(indexedModels)) continue;
        // 列表中任一模型引用与候选匹配即视为目录声明。
        const matched = indexedModels.some((entry) => {
          // 计算列表项别名并检查交集。
          return Array.from(modelAliases(entry)).some((ref) => candidate.aliases.has(ref));
        });
        // 匹配成功时加入该能力。
        if (matched) capabilities.add(capability);
      }
    }
  }
  // 返回该模型的目录能力集合。
  return capabilities;
}

// 从评估行中读取模型引用并匹配内部候选。
function findCandidateForAssessment(row, candidateLookup) {
  // 非对象评估行无法使用。
  if (!isPlainObject(row)) return null;
  // 计算评估模型的所有别名。
  const aliases = modelAliases(row.model, cleanModelRef(row.provider));
  // 按别名查找第一个候选。
  for (const alias of aliases) {
    // 命中时立即返回候选。
    if (candidateLookup.has(alias)) return candidateLookup.get(alias);
  }
  // 未匹配时返回 null。
  return null;
}

// 比较两个评估时间，无法解析的时间按 0 处理。
function assessmentTime(row) {
  // 没有 assessedAt 时使用 0。
  if (!row.assessedAt) return 0;
  // 解析时间戳。
  const parsed = Date.parse(row.assessedAt);
  // 有效时间返回毫秒值，否则返回 0。
  return Number.isFinite(parsed) ? parsed : 0;
}

// 将评估按候选和标准能力分组，只保留每项能力最近一次结果。
function indexAssessments(rows, candidates) {
  // 建立模型别名到候选的查找表。
  const candidateLookup = new Map();
  // 逐个候选注册别名。
  for (const candidate of candidates) {
    // 每个别名只绑定第一个候选，避免重复模型互相覆盖。
    for (const alias of candidate.aliases) {
      if (!candidateLookup.has(alias)) candidateLookup.set(alias, candidate);
    }
  }
  // 为每个候选初始化最近评估映射。
  for (const candidate of candidates) candidate.latestAssessments = new Map();
  // 按输入顺序处理评估行。
  for (const row of toArray(rows)) {
    // 查找评估所属候选。
    const candidate = findCandidateForAssessment(row, candidateLookup);
    // 忽略未知模型或已排除模型的评估。
    if (!candidate) continue;
    // 如果双方都有供应商，则供应商不同的同名模型不能直接当作本供应商实测。
    if (candidate.provider && row.provider && candidate.provider !== cleanModelRef(row.provider)) continue;
    // 规范化评估能力。
    const capability = canonicalCapability(row.capability);
    // 空能力无法参与生成。
    if (!capability) continue;
    // 读取该能力当前最近的评估。
    const previous = candidate.latestAssessments.get(capability);
    // 计算当前行时间。
    const currentTime = assessmentTime(row);
    // 计算上一行时间。
    const previousTime = previous ? assessmentTime(previous) : -1;
    // 同时间或更晚的记录覆盖旧记录，保持输入顺序下的确定性。
    if (!previous || currentTime >= previousTime) candidate.latestAssessments.set(capability, row);
  }
  // 建立“供应商内模型名 -> 能力 -> 最近一次真实探针通过记录”的全局索引。
  const passesByName = new Map();
  // 历史评估可能包含当前候选范围之外的供应商，这些通过记录仍可作为同名能力参考。
  for (const row of toArray(rows)) {
    // 非对象记录没有模型身份。
    if (!isPlainObject(row)) continue;
    // 只复用真实探针的明确通过结果。
    if (normalizeCapability(row.status || "unknown") !== "pass") continue;
    // 非 probe 来源不能作为实测能力复用。
    if (cleanModelRef(row.evidenceSource).toLowerCase() !== "probe") continue;
    // 读取供应商内小写模型名。
    const leafName = modelLeafName(row.model);
    // 没有名称时无法安全匹配。
    if (!leafName) continue;
    // 规范化能力。
    const capability = canonicalCapability(row.capability);
    // 空能力不进入索引。
    if (!capability) continue;
    // 获取或创建该模型名的能力表。
    const capabilityRows = passesByName.get(leafName) || new Map();
    // 读取此前的通过记录。
    const previous = capabilityRows.get(capability);
    // 同时间或更新的记录覆盖旧记录，保持输入顺序下的确定性。
    if (!previous || assessmentTime(row) >= assessmentTime(previous)) capabilityRows.set(capability, row);
    // 写回模型名索引。
    passesByName.set(leafName, capabilityRows);
  }
  // 同名模型只复用“通过”证据，不继承另一个供应商的失败、限流或网络状态。
  for (const candidate of candidates) {
    // 没有供应商内模型名时无法安全匹配同名模型。
    if (!candidate.leafName) continue;
    // 读取同名通过记录。
    const capabilityRows = passesByName.get(candidate.leafName);
    // 没有任何同名通过记录时保持本供应商的直接评估状态。
    if (!capabilityRows) continue;
    // 逐项复制能力参考。
    for (const [capability, row] of capabilityRows) {
      // 本供应商已有直接记录时绝不覆盖，包括失败和 unknown。
      if (candidate.latestAssessments.has(capability)) continue;
      // 复制记录并标注真实来源，避免在界面上冒充本供应商实测。
      candidate.latestAssessments.set(capability, { ...row, reusedFrom: row.model });
    }
  }
}

// 从多个可能字段中读取有限数值。
function readFiniteNumber(row, keys, allowPercent = false) {
  // 非对象行没有可读字段。
  if (!isPlainObject(row)) return null;
  // 按优先级遍历字段名。
  for (const key of keys) {
    // 读取字段值。
    const value = row[key];
    // 数字直接使用。
    if (typeof value === "number" && Number.isFinite(value)) return value;
    // 非空字符串尝试转换，兼容 SQLite 或 API 的数字文本。
    if (typeof value === "string" && value.trim()) {
      // 百分比字符串只有在明确允许时才移除百分号。
      const normalized = allowPercent && value.trim().endsWith("%") ? value.trim().slice(0, -1) : value.trim();
      // 转换为数字。
      const parsed = Number(normalized);
      // 有限数字才返回。
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  // 所有字段都没有有效数值。
  return null;
}

// 将近期成功率转换为可比较的 0 到 1 区间。
function comparableSuccessRate(value) {
  // 非有限数字不参与排序。
  if (!Number.isFinite(value)) return null;
  // 0 到 1 视为比例。
  if (value >= 0 && value <= 1) return value;
  // 大于 1 且不超过 100 视为百分数。
  if (value > 1 && value <= 100) return value / 100;
  // 其他值超出合理范围，不能用于排序。
  return null;
}

// 规范化流量统计，只使用真实传入的数据。
function normalizeTrafficStats(row) {
  // 空行返回不可用结果。
  if (!isPlainObject(row)) {
    return {
      successRate: null,
      comparableRate: null,
      latencyMs: null,
      requests: null,
      available: false,
    };
  }
  // 读取直接提供的成功率字段。
  let successRate = readFiniteNumber(row, ["successRate", "recentSuccessRate", "success_ratio", "successRatio"], true);
  // 读取请求总数，便于从真实成功数计算成功率。
  const requests = readFiniteNumber(row, ["requests", "totalRequests", "requestCount", "total", "sampleCount"]);
  // 如果没有直接成功率，则尝试用成功数除以请求数。
  if (successRate === null && requests !== null && requests > 0) {
    // 读取成功请求数。
    const successes = readFiniteNumber(row, ["successes", "successfulRequests", "successCount", "success"]);
    // 成功数有效时才计算，避免把缺失值当成零。
    if (successes !== null && successes >= 0) successRate = successes / requests;
  }
  // 读取近期延迟字段。
  let latencyMs = readFiniteNumber(row, ["latencyMs", "avgLatencyMs", "averageLatencyMs", "p50LatencyMs"]);
  // 负延迟无效。
  if (latencyMs !== null && latencyMs < 0) latencyMs = null;
  // 请求数不能为负。
  const validRequests = requests !== null && requests >= 0 ? requests : null;
  // 只要有任一真实统计字段，就可以作为辅助证据。
  const available = successRate !== null || latencyMs !== null || validRequests !== null;
  // 返回规范化结果，成功率保留原始数值。
  return {
    successRate,
    comparableRate: comparableSuccessRate(successRate),
    latencyMs,
    requests: validRequests,
    available,
  };
}

// 将一条流量统计加入模型别名索引。
function indexTrafficRow(index, row, fallbackKey = "") {
  // 非对象统计行直接忽略。
  if (!isPlainObject(row)) return;
  // 没有任何有效统计值时不建立索引。
  if (!normalizeTrafficStats(row).available) return;
  // 优先使用行内模型字段，其次使用映射键。
  const modelRef = row.model || row.modelId || row.name || fallbackKey;
  // 计算该行的模型别名。
  const aliases = modelAliases(modelRef, cleanModelRef(row.provider), [fallbackKey]);
  // 将所有别名绑定到同一行。
  for (const alias of aliases) {
    // 不覆盖先出现的统计，保持输入顺序稳定。
    if (!index.has(alias)) index.set(alias, row);
  }
}

// 建立流量统计索引，支持数组和按模型名映射的对象。
function indexTrafficStats(trafficStats) {
  // 创建别名索引。
  const index = new Map();
  // 数组逐行登记。
  if (Array.isArray(trafficStats)) {
    // 处理每个统计行。
    for (const row of trafficStats) indexTrafficRow(index, row);
    // 返回索引。
    return index;
  }
  // Map 按条目逐项登记。
  if (trafficStats instanceof Map) {
    // 遍历映射条目。
    for (const [key, row] of trafficStats) indexTrafficRow(index, row, key);
    // 返回索引。
    return index;
  }
  // 普通对象按模型键登记。
  if (isPlainObject(trafficStats)) {
    // 遍历顶层字段。
    for (const [key, row] of Object.entries(trafficStats)) {
      // 兼容 { models: { "A": {...} } } 的嵌套结构。
      if (key === "models" && isPlainObject(row)) {
        // 逐个登记嵌套模型统计。
        for (const [modelKey, modelRow] of Object.entries(row)) indexTrafficRow(index, modelRow, modelKey);
      } else {
        // 登记当前模型统计。
        indexTrafficRow(index, row, key);
      }
    }
  }
  // 返回建立完成的索引。
  return index;
}

// 读取候选在指定分数维度下的聚合分数；缺失时返回 null，不按状态派生分数。
// 口径直接复用 capabilityScore.js：综合分取 text/code/tool 平均，图片与音频取自身。
function readDimensionScore(candidate, dimension, scoreMap) {
  // 构造候选的评分结构，缺失分组在无 provider 时为 null。
  const scores = buildCapabilityScores(scoreMap, candidate.id, candidate.provider);
  // 维度分值可能为 null，保持缺失语义。
  return scores[dimension] ?? null;
}

// 从繁忙度索引读取候选的繁忙度条目，索引支持 Map 与普通对象。
function readBusynessEntry(candidate, busyness) {
  // 空索引返回 null。
  if (!busyness) return null;
  // 候选别名键集合：完整 ID、模型段、provider|modelPart。
  const keys = [candidate.id, busynessKey(candidate.id), ...(candidate.aliases || [])].filter(Boolean);
  // 逐个尝试命中。
  for (const key of keys) {
    // Map 形态直接读取。
    if (busyness instanceof Map && busyness.has(key)) return busyness.get(key);
    // 普通对象按键读取。
    if (busyness && typeof busyness === "object" && Object.prototype.hasOwnProperty.call(busyness, key)) return busyness[key];
  }
  // 未命中返回 null。
  return null;
}

// 读取候选的目标能力证据、流量和排序分。
// targetCapability 决定强证据/目录/缺失能力；scoreDimension 非空时额外决定排序分。
function evaluateCandidate(candidate, targetCapability, scoreDimension, trafficIndex, scoreMap, busynessIndex = null, modelTags = null) {
  // 读取目标能力最近评估，没有记录时使用 null。
  const assessment = candidate.latestAssessments.get(targetCapability) || null;
  // 评估状态统一为小写，缺省为 unknown。
  const status = assessment ? normalizeCapability(assessment.status || "unknown") : "unknown";
  // 证据来源统一为小写。
  const source = assessment ? cleanModelRef(assessment.evidenceSource).toLowerCase() : "";
  // 只有当前供应商自己的探针实测 pass 才算强证据。
  const probePass = status === "pass" && source === "probe" && !assessment?.reusedFrom;
  // 同名模型的通过记录只能作为能力参考，不能冒充当前供应商实测。
  const reusedProbePass = status === "pass" && source === "probe" && !!assessment?.reusedFrom;
  // 判断目录是否声明目标能力；分数维度不改变能力证据口径。
  const catalogSupported = candidate.catalogCapabilities.has(targetCapability);
  // 判断最近评估是否明确失败或不支持。
  const negativeStatus = status === "fail" || status === "failed" || status === "unsupported";
  // 非探针 pass 只能作为弱评估信息。
  const otherPass = status === "pass" && !probePass;
  // 分数维度模式读取综合/图片/音频聚合分；旧能力模式读取该能力原始分。
  const score = scoreDimension
    ? readDimensionScore(candidate, scoreDimension, scoreMap)
    : (assessment ? readFiniteNumber(assessment, ["score"]) : null);
  // 读取代表能力评估延迟。
  let latencyMs = assessment ? readFiniteNumber(assessment, ["latencyMs"]) : null;
  // 负延迟视为无效。
  if (latencyMs !== null && latencyMs < 0) latencyMs = null;
  // 按候选别名查找流量行。
  let trafficRow = null;
  // 逐个尝试候选别名。
  for (const alias of candidate.aliases) {
    // 命中后停止查找。
    if (trafficIndex.has(alias)) {
      trafficRow = trafficIndex.get(alias);
      break;
    }
  }
  // 规范化流量数据。
  const traffic = normalizeTrafficStats(trafficRow);
  // 目标评估没有延迟时，可用真实流量延迟补充排序信息。
  if (latencyMs === null) latencyMs = traffic.latencyMs;
  // 证据等级只由实际评估来源和目录声明决定。
  let evidenceRank = 3;
  // 实测通过的候选优先。
  if (probePass) evidenceRank = 0;
  // 当前供应商目录声明优先于无能力证据，但最近明确失败时需要降级并提示冲突。
  if (!probePass && catalogSupported && !negativeStatus) evidenceRank = 1;
  // 同名通过说明模型家族可能具备能力，但仍排在当前供应商目录声明之后。
  if (!probePass && reusedProbePass && !catalogSupported && !negativeStatus) evidenceRank = 2;
  // 其他 pass 或目录与失败状态冲突时排在其后。
  if (!probePass && !reusedProbePass && (otherPass || (catalogSupported && negativeStatus))) evidenceRank = 2;
  // 明确失败或不支持且没有目录声明时排在未知候选之后。
  if (!probePass && !catalogSupported && negativeStatus) evidenceRank = 4;
  // 读取候选繁忙度条目。
  const busyEntry = readBusynessEntry(candidate, busynessIndex);
  // 繁忙分夹取到 0-1。
  const busyScore = Math.min(1, Math.max(0, Number(busyEntry?.score) || 0));
  // 繁忙级别：优先使用条目级别，缺失时按阈值推导。
  const busyLevel = busyEntry?.level || (busyScore >= BUSYNESS_TUNING.highThreshold ? "high" : busyScore >= BUSYNESS_TUNING.mediumThreshold ? "medium" : "low");
  // 排序惩罚：高档繁忙降一档，中档繁忙轻度降权；无繁忙数据时为 0。
  const busyPenalty = busyLevel === "high" ? BUSYNESS_TUNING.sortPenaltyHigh : busyLevel === "medium" ? BUSYNESS_TUNING.sortPenaltyMedium : 0;
  // 参与排序的有效分：能力分减去繁忙惩罚（同供应商代表挑选时“分高者优先”），无能力分时保持 null。
  const rankScore = typeof score === "number" && Number.isFinite(score) ? score - busyPenalty : null;
  // 预览/保存顺序按 sortValue 升序（小=靠前，见 comboSort.js 的语义），
  // 所以把高繁忙模型后置要“加”到排序值上（BUSYNESS_TUNING 注释里的“高档繁忙加 20”）；
  // 若从分数里减掉再当排序值，惩罚反而会把繁忙模型提前。无评分模型保持无分哨兵。
  const busySortValue = typeof score === "number" && Number.isFinite(score)
    ? capabilityToSortValue(score) + busyPenalty
    : capabilityToSortValue(null);
  // 模型标签优先级：role 主导，price 次导；未打标为中性（3），不因缺标签被压到末尾。
  const resolvedTag = resolveModelTag(candidate.id, modelTags);
  const tagPriority = modelTagPriority(resolvedTag);
  // 合成 tagRank：roleRank * 100 + priceRank，让 role 维度主导排序。
  const tagRank = tagPriority.roleRank * 100 + tagPriority.priceRank;
  // 负面标签标记：存在其它候选时组合生成应避让（严控 / 高耗费 / 不推荐）。
  const negativeTag = isNegativeModelTag(resolvedTag);
  // 保存排序和解释所需的内部结果。
  candidate.evaluation = {
    assessment,
    status,
    source,
    probePass,
    reusedProbePass,
    reusedFrom: assessment?.reusedFrom || null,
    catalogSupported,
    negativeStatus,
    score,
    // 有效排序分：展示仍用原始能力分，排序使用扣减繁忙惩罚后的分数。
    rankScore,
    // 繁忙度信息：只做排序降权与风险标注，不做硬排除。
    busyness: {
      score: Number(busyScore.toFixed(4)),
      level: busyLevel,
      count1h: Number(busyEntry?.count1h) || 0,
      count24h: Number(busyEntry?.count24h) || 0,
      cooldownRatio1h: Number(busyEntry?.cooldownRatio1h) || 0,
      cooling: busyEntry?.cooling === true,
      lastCategory: busyEntry?.lastCategory || null,
    },
    busyLevel,
    // 排序值：能力分 + 繁忙惩罚（升序排列时高繁忙模型靠后）；无评分模型为无分哨兵。
    sortValue: busySortValue,
    // 标记是否启用分数优先排序，供比较函数使用。
    scoreFirst: Boolean(scoreDimension),
    latencyMs,
    traffic,
    evidenceRank,
    // 模型标签优先级（role 主导）：小=优先，未打标为中性（3），负面标签排最后。
    tagRank,
    // 负面标签标记：存在其它候选时避让。
    negativeTag,
  };
}

// 比较两个候选；分数维度模式先按标签优先级（role 主导）再按分值优先，其余保持证据等级优先。
function compareCandidates(left, right) {
  // 读取是否启用了独立分数排序模式。
  const scoreFirst = left.evaluation.scoreFirst;
  if (scoreFirst) {
    // 先比较标签优先级（role 主导），同档位标签再比较分数。
    if (left.evaluation.tagRank !== right.evaluation.tagRank) return left.evaluation.tagRank - right.evaluation.tagRank;
    // 首选比较所选分数维度的有效分（能力分扣减繁忙惩罚），分高者优先。
    const leftScore = left.evaluation.rankScore ?? left.evaluation.score;
    const rightScore = right.evaluation.rankScore ?? right.evaluation.score;
    // 双方分数都存在且不同，分高者排前。
    if (leftScore != null && rightScore != null && leftScore !== rightScore) return rightScore - leftScore;
    // 单方有分数时，有分数者排前（两个方向都必须成立，否则比较器不满足反对称性，
    // 无评分模型会因为排序输入顺序不同抢占已评分模型的供应商代表名额）。
    if (leftScore == null && rightScore != null) return 1;
    if (leftScore != null && rightScore == null) return -1;
  }
  // 分数缺失或旧能力模式下，比较目标能力证据等级。
  if (left.evaluation.evidenceRank !== right.evaluation.evidenceRank) {
    return left.evaluation.evidenceRank - right.evaluation.evidenceRank;
  }
  // 仅当双方都有有效成功率时才比较，避免把缺失数据当成零。
  const leftRate = left.evaluation.traffic.comparableRate;
  const rightRate = right.evaluation.traffic.comparableRate;
  // 双方成功率都存在且不同，成功率高者优先。
  if (leftRate !== null && rightRate !== null && leftRate !== rightRate) return rightRate - leftRate;
  // 仅当双方都有延迟时才比较，避免无延迟模型受到额外惩罚。
  const leftLatency = left.evaluation.latencyMs;
  const rightLatency = right.evaluation.latencyMs;
  // 双方延迟都存在且不同，延迟低者优先。
  if (leftLatency !== null && rightLatency !== null && leftLatency !== rightLatency) return leftLatency - rightLatency;
  // 最后使用原始索引保证稳定排序。
  return left.originalIndex - right.originalIndex;
}

// 汇总模型所有可展示的技能标签，只纳入有通过或目录证据的能力。
function collectCandidateSkills(candidate) {
  // 保存技能标签。
  const skills = [];
  // 按固定能力顺序生成标签，避免对象遍历顺序造成界面和测试不稳定。
  for (const capability of Object.keys(CAPABILITY_GROUPS)) {
    // 读取该能力最近一次评估。
    const row = candidate.latestAssessments.get(capability);
    // 评估通过时区分本供应商实测和同名参考。
    if (row && normalizeCapability(row.status || "unknown") === "pass") {
      // 同名复用记录单独标注来源。
      if (row.reusedFrom) skills.push({ capability, level: "reused", sourceModel: row.reusedFrom });
      // 非探针通过不能写成实测擅长。
      else if (cleanModelRef(row.evidenceSource).toLowerCase() === "probe") skills.push({ capability, level: "verified", sourceModel: candidate.id });
      // 其他来源的 pass 仅作为评估参考。
      else skills.push({ capability, level: "assessment", sourceModel: candidate.id });
    }
    // 没有评估通过但目录明确声明时，标记为目录支持。
    else if (candidate.catalogCapabilities.has(capability)) skills.push({ capability, level: "catalog", sourceModel: candidate.id });
  }
  // 返回技能列表。
  return skills;
}

// 生成单个候选的证据来源、状态和可读理由。
function buildReason(candidate, targetCapability, rank) {
  // 读取评估结果。
  const evaluation = candidate.evaluation;
  // 证据来源只记录实际存在的评估、目录和流量来源。
  const sourceSet = new Set();
  // 最近目标评估有来源时如实记录，包括 unknown、fail 和 ai_inferred。
  if (evaluation.source) sourceSet.add(evaluation.source);
  // 目录声明单独标记为 catalog。
  if (evaluation.catalogSupported) sourceSet.add("catalog");
  // 有真实流量统计时加入辅助来源。
  if (evaluation.traffic.available) sourceSet.add("traffic");
  // 按固定顺序输出已知来源，并保留未知的自定义来源。
  const evidenceSources = Array.from(sourceSet).sort((left, right) => {
    // 获取左侧来源顺序，未知来源排在最后。
    const leftIndex = EVIDENCE_SOURCES.indexOf(left);
    // 获取右侧来源顺序，未知来源排在最后。
    const rightIndex = EVIDENCE_SOURCES.indexOf(right);
    // 计算左侧排序位置。
    const leftOrder = leftIndex === -1 ? EVIDENCE_SOURCES.length : leftIndex;
    // 计算右侧排序位置。
    const rightOrder = rightIndex === -1 ? EVIDENCE_SOURCES.length : rightIndex;
    // 先按固定顺序，再按来源名称排序。
    return leftOrder - rightOrder || left.localeCompare(right);
  });
  // 复制该模型所有最近能力状态，并确保目标能力始终有明确状态。
  const capabilityStatuses = {};
  // 逐个写入最近评估状态。
  for (const [capability, row] of candidate.latestAssessments) {
    capabilityStatuses[capability] = normalizeCapability(row.status || "unknown") || "unknown";
  }
  // 没有目标能力评估时显式返回 unknown。
  if (!Object.prototype.hasOwnProperty.call(capabilityStatuses, targetCapability)) {
    capabilityStatuses[targetCapability] = "unknown";
  }
  // 根据实际证据生成理由，不把目录、流量或 unknown 写成实测强项。
  let rationale = `${candidate.id} 暂无 ${targetCapability} 的实测通过或目录支持证据，不视为已验证强项。`;
  // 实测通过时才使用强证据表述。
  if (evaluation.probePass) rationale = `${candidate.id} 的 ${targetCapability} 能力有实测通过证据。`;
  // 目录支持但没有实测通过时必须明确标注 catalog。
  if (!evaluation.probePass && evaluation.catalogSupported) {
    rationale = `${candidate.id} 的 ${targetCapability} 能力仅有 catalog 目录声明，尚无实测通过证据。`;
  }
  // 最近评估失败或不支持时补充边界，不能外推为永久无能力。
  if (evaluation.negativeStatus) {
    rationale = `${candidate.id} 的 ${targetCapability} 最近状态为 ${evaluation.status}，该次结果不能证明永久不具备能力。`;
  }
  // 非探针 pass 不能冒充实测强证据。
  if (!evaluation.probePass && evaluation.status === "pass" && !evaluation.catalogSupported) {
    rationale = `${candidate.id} 的 ${targetCapability} 评估来源为 ${evaluation.source || "unknown"}，不能作为实测强项。`;
  }
  // 同名通过需要明确不是当前供应商的实测结论。
  if (evaluation.reusedProbePass) {
    rationale = `${candidate.id} 的同名模型 ${evaluation.reusedFrom || "其他供应商"} 曾通过 ${targetCapability} 实测；这只是能力参考，不代表当前供应商已实测。`;
  }
  // 有流量数据时追加辅助证据说明。
  if (evaluation.traffic.available) rationale += " 近期流量仅作为辅助参考。";
  // 汇总该模型所有可展示的技能标签。
  const skills = collectCandidateSkills(candidate);
  // 返回符合预览契约的理由对象。
  return {
    model: candidate.id,
    provider: candidate.provider,
    leafName: candidate.leafName,
    rank,
    score: evaluation.score,
    // 每个候选都暴露非空排序值，供表格排序和生成顺序复用。
    sortValue: evaluation.sortValue,
    evidenceSources,
    capabilityStatuses,
    skills,
    strongEvidence: evaluation.probePass,
    reusedEvidence: evaluation.reusedProbePass,
    evidenceLevel: evaluation.probePass ? "strong" : evaluation.reusedProbePass ? "reused_name" : evaluation.catalogSupported ? "catalog" : evaluation.source ? "assessment" : evaluation.traffic.available ? "traffic_auxiliary" : "none",
    latencyMs: evaluation.latencyMs,
    successRate: evaluation.traffic.successRate,
    // 档位内没有评分（例如探针因限流熔断被跳过）的候选保留展示并标注。
    unscored: Boolean(evaluation.unscored),
    // 最近一次评估被上游限流：只用于排序提示和标注，不参与排除。
    rateLimited: evaluation.status === "rate_limited",
    // 繁忙度信息：供界面标注与排序解释。
    busyness: evaluation.busyness || null,
    // 繁忙级别：high / medium / low。
    busyLevel: evaluation.busyLevel || "low",
    rationale,
    selectionReason: "",
  };
}

// 规范化组合成员数量策略；额外名额是供应商代表之外的备用模型数。
function readSelectionPolicy(input, providerCount, candidateCount) {
  // 默认约 8 个成员的软预算；供应商超过预算时仍保留每个供应商的代表。
  const decisionBudget = Math.max(1, Math.floor(Number(input.decisionBudget) || 8));
  // 兼容旧调用：未传数量策略时默认每个供应商一个代表，再加两个不同名备用。
  const rawExtra = input.extraMembers ?? input.backupCount ?? 2;
  // 只有用户显式选择 all 才放开全部候选，非法值不会隐式变成全量。
  if (rawExtra === "all") return { extraMembers: candidateCount, requestedExtra: "all", mode: "all", providerCount, targetCount: candidateCount, decisionBudget: null, budgetLimited: false };
  // 将输入转换为数字，非法值使用默认值而不是放开全部候选。
  const parsedExtra = Number(rawExtra);
  // 额外备用限制在 0 到 12，避免误输入导致决策列表重新膨胀。
  const requestedExtra = Number.isFinite(parsedExtra) ? Math.min(12, Math.max(0, Math.floor(parsedExtra))) : 2;
  // 供应商代表必须全部保留；只有剩余预算可用于额外备用。
  const availableExtraBudget = Math.max(0, decisionBudget - providerCount);
  // 实际额外数同时受用户选择和总预算约束。
  const extraMembers = Math.min(requestedExtra, availableExtraBudget);
  // 供应商覆盖数由实际合格候选决定，不能为了满足硬上限悄悄丢掉某个供应商。
  return {
    extraMembers,
    requestedExtra,
    mode: extraMembersToMode(requestedExtra),
    providerCount,
    targetCount: providerCount + extraMembers,
    decisionBudget,
    budgetLimited: extraMembers < requestedExtra,
  };
}

// 按供应商覆盖、模型去重和额外名额选择最终成员。
function selectComboMembers(candidates, input) {
  // 档位模式判断：scoreTier 是 fast/advanced/auto 时视为档位模式，
  // 档位筛选后同档候选的供应商数本来就少，需要放大参数避免每供应商只出 1 个模型。
  const tierMode = typeof input.scoreTier === "string"
    && ["fast", "advanced", "auto"].includes(input.scoreTier.toLowerCase());
  // 按供应商分组，排序沿用候选证据和流量比较结果。
  const groups = new Map();
  // 逐个候选加入对应供应商组。
  for (const candidate of candidates) {
    // 有明确供应商时合并同组；裸 ID 无法证明供应商，按独立身份保留以兼容旧调用。
    const provider = candidate.provider || `__unscoped__:${candidate.id}`;
    // 首次出现时创建数组。
    if (!groups.has(provider)) groups.set(provider, []);
    // 加入当前候选。
    groups.get(provider).push(candidate);
  }
  // 档位模式参数放大：档位筛选后同档候选的供应商数本来就少，
  // 如果还用默认的 extraMembers=2 和 maxPerProvider=0，会导致每供应商只出 1 个模型。
  // 以下放大仅在用户未显式传入对应参数时生效，不覆盖手动设置。
  // 档位模式时，若用户未显式设置每供应商上限，默认设为 2，保证每供应商至少能出 2 个同档候选。
  if (tierMode && input.maxPerProvider === undefined) {
    input.maxPerProvider = 2;
  }
  // 档位模式时，若用户未显式设置额外名额，设为供应商数，让每供应商至少能有一个备用名额。
  if (tierMode && input.extraMembers === undefined && input.backupCount === undefined) {
    input.extraMembers = groups.size;
  }
  // 档位模式时，若决策预算还够，放大到供应商数 * 2，配合 maxPerProvider=2 使用。
  if (tierMode && input.decisionBudget === undefined) {
    input.decisionBudget = Math.max(8, groups.size * 2);
  }
  // 读取可选的生成标准；0 表示不启用对应限制，保持旧调用行为不变。
  let maxPerProvider = Math.max(0, Math.floor(Number(input.maxPerProvider) || 0));
  let maxTotalModels = Math.max(0, Math.floor(Number(input.maxTotalModels) || 0));
  // 联动：只在 maxTotalModels 是"未显式设置"时才自动放开，尊重用户显式小值。
  // 判断"未显式设置"：input.maxTotalModels === undefined 或显式传 0（无限制）。
  // 用户显式传了 maxTotalModels（比如想硬夹到 1）时，保持用户意图，不自动放大。
  const totalNotExplicit = input.maxTotalModels === undefined
    || Number(input.maxTotalModels) === 0
    || !Number.isFinite(Number(input.maxTotalModels));
  if (maxPerProvider > 0 && totalNotExplicit) {
    // 用户调大每供应商上限后，自动放开总数上限，避免 silent clamp。
    // 比如 maxPerProvider=123 × 5 供应商 = 615，总数上限需要至少 615。
    const minimumTotal = groups.size * maxPerProvider;
    if (maxTotalModels < minimumTotal) {
      maxTotalModels = Math.max(maxTotalModels, Math.ceil(minimumTotal * 1.2));
    }
  }
  // 读取数量策略。
  const policy = readSelectionPolicy(input, groups.size, candidates.length);
  // 保存最终入选模型。
  const selected = [];
  // 记录已入选完整模型 ID，防止重复。
  const selectedIds = new Set();
  // 记录每个供应商已入选数量，用于每供应商限制。
  const selectedPerProvider = new Map();
  // 通用入选逻辑：同时检查每供应商上限和组合总上限。
  const trySelect = (candidate, reason) => {
    // 已入选的模型不重复处理。
    if (selectedIds.has(candidate.id)) return false;
    // 组合总数达到上限后不再加入。
    if (maxTotalModels > 0 && selected.length >= maxTotalModels) {
      candidate.selectionReason = `组合总模型数上限为 ${maxTotalModels}，该模型未入选。`;
      return false;
    }
    // 当前供应商达到上限后不再加入。
    const providerKey = candidate.provider || `__unscoped__:${candidate.id}`;
    if (maxPerProvider > 0 && (selectedPerProvider.get(providerKey) || 0) >= maxPerProvider) {
      candidate.selectionReason = `供应商 ${providerKey} 已达到每供应商 ${maxPerProvider} 个模型的上限。`;
      return false;
    }
    // 标记入选原因。
    candidate.selectionReason = reason;
    // 加入结果并登记身份。
    selected.push(candidate);
    selectedIds.add(candidate.id);
    selectedPerProvider.set(providerKey, (selectedPerProvider.get(providerKey) || 0) + 1);
    return true;
  };
  // 全量模式仍先选供应商代表，再按原排序加入其余模型；显式限制仍然生效。
  if (policy.mode === "all") {
    // 直接按当前证据排序选择，供应商代表会自然排在各组其他成员之前。
    for (const candidate of candidates) {
      // 标记全量模式，不伪造成本裁剪原因。
      trySelect(candidate, "用户显式选择全部候选，不执行数量裁剪。");
    }
  }
  // 精简模式先保证每个供应商至少一个成员。
  else {
    // 第一轮保证每个供应商至少有一个可路由成员。
    for (const [provider, members] of groups) {
      // 存在非负面候选时优先选非负面代表（该供应商当前排序下的最佳非负面模型），
      // 全部为负面时才允许用负面模型兜底，避免"严控/高耗费"模型占据供应商代表名额。
      const representative = members.find((member) => !member.evaluation?.negativeTag) || members[0];
      // 标记入选原因。
      trySelect(representative, `供应商 ${provider} 的优先代表，用于保留该供应商覆盖和故障转移。`);
    }
  }
  // 记录额外阶段已经使用的模型名，优先选择不同模型。
  const selectedNames = new Set(selected.map((candidate) => candidate.leafName).filter(Boolean));
  // 计算还能增加多少备用成员；全量模式已完成选择，剩余名额为 0。
  // 设置每供应商上限时，备用名额按每供应商补齐到上限计算，而不是全局固定额外数，
  // 避免供应商一多时每个供应商只剩最低限度的 1 个代表。
  let remainingSlots = policy.mode === "all"
    ? 0
    : maxPerProvider > 0
      ? Math.max(0, groups.size * (maxPerProvider - 1))
      : Math.max(0, policy.targetCount - selected.length);
  // 第二轮遍历顺序：auto 档按分数档交错，先补中档(70–79)再补高档(80+)，
  // 避免每供应商上限截断后只留下最高分模型，违背自动档高中低覆盖原则。
  const scoreTier = typeof input.scoreTier === "string" ? input.scoreTier.toLowerCase() : "";
  // 记录候选在证据排序中的位置，用于档内稳定排序。
  const evidenceIndex = new Map(candidates.map((candidate, index) => [candidate.id, index]));
  // 计算候选分数档：中档 70–79 排前，高档 80+ 次之，无分或低分最后。
  const bandRank = (candidate) => {
    const score = candidate.evaluation && candidate.evaluation.score;
    if (typeof score !== "number" || !Number.isFinite(score)) return 2;
    if (score >= 80) return 1;
    if (score >= 70) return 0;
    return 2;
  };
  // auto 档使用档位交错的备用遍历顺序，其余档保持证据/分数顺序不变。
  const fillCandidates = scoreTier === "auto"
    ? [...candidates].sort((left, right) => {
        const leftBand = bandRank(left);
        const rightBand = bandRank(right);
        if (leftBand !== rightBand) return leftBand - rightBand;
        return evidenceIndex.get(left.id) - evidenceIndex.get(right.id);
      })
    : candidates;
  // 负面标签避让：稳定划分候选，非负面候选保持原顺序在前，负面候选在后。
  // 这样存在其它候选时，备用名额优先给非负面模型；全部为负面时才用负面兜底。
  const nonNegativeFill = [];
  const negativeFill = [];
  for (const candidate of fillCandidates) {
    // 负面候选单独收集，其余保持相对顺序。
    if (candidate.evaluation?.negativeTag) negativeFill.push(candidate);
    else nonNegativeFill.push(candidate);
  }
  const orderedFill = [...nonNegativeFill, ...negativeFill];
  // 第二轮按备用遍历顺序增加备用，直到名额用完。
  for (const candidate of orderedFill) {
    // 名额用完后停止，剩余候选统一记录为成本裁剪。
    if (remainingSlots <= 0) break;
    // 供应商代表已经入选，跳过。
    if (selectedIds.has(candidate.id)) continue;
    // 额外名额不重复加入同一模型名的其他供应商副本，除非用户显式要求全量。
    if (candidate.leafName && selectedNames.has(candidate.leafName)) {
      candidate.selectionReason = `与已入选模型 ${candidate.leafName} 同名，额外名额优先留给不同模型。`;
      continue;
    }
    // 标记备用入选原因，并受每供应商和总数上限约束。
    if (!trySelect(candidate, "作为不同模型的额外备用入选，用于增加故障转移选择。")) continue;
    // 登记模型名。
    if (candidate.leafName) selectedNames.add(candidate.leafName);
    // 消耗一个额外名额。
    remainingSlots -= 1;
  }
  // 记录选择前的证据排序位置，覆盖和名额确定后仍按该顺序输出最终成员。
  const evidenceOrder = new Map(candidates.map((candidate, index) => [candidate.id, index]));
  // 按证据顺序排列入选名单，避免供应商分组循环把较弱代表机械置顶。
  selected.sort((left, right) => evidenceOrder.get(left.id) - evidenceOrder.get(right.id));
  // 名额耗尽后仍未标记原因的候选统一说明为预算裁剪。
  for (const candidate of candidates) {
    // 只处理未入选且没有同名重复原因的候选。
    if (!selectedIds.has(candidate.id) && !candidate.selectionReason) {
      candidate.selectionReason = "未进入本次成员名额；可提高备用数量或改为全量候选。";
    }
  }
  // 未入选候选单独返回，便于用户理解为什么没有一味加入全部模型。
  const omittedByCost = candidates.filter((candidate) => !selectedIds.has(candidate.id)).map((candidate) => ({
    model: candidate.id,
    provider: candidate.provider,
    leafName: candidate.leafName,
    // 未入选候选也保留非空排序值，便于表格和日志统一展示。
    sortValue: candidate.evaluation?.sortValue ?? capabilityToSortValue(null),
    reason: candidate.selectionReason,
  }));
  // 计算仅供界面展示的相对决策开销，不虚构 token 或金额。
  const decisionCostLevel = selected.length <= 4 ? "low" : selected.length <= 8 ? "medium" : "high";
  // 全量模式与精简模式使用不同的说明，避免“全部入选”仍显示名额裁剪文案。
  const budgetNote = policy.budgetLimited ? ` 供应商代表已占满 ${policy.decisionBudget} 个成员的软预算，因此本次没有用完请求的额外备用名额。` : "";
  // 组合生成标准的限制说明，便于用户理解为什么没有加入更多模型。
  const limitNote = [
    maxPerProvider > 0 ? `每供应商最多 ${maxPerProvider} 个模型` : "",
    maxTotalModels > 0 ? `组合总数最多 ${maxTotalModels} 个模型` : "",
  ].filter(Boolean).join("，");
  const note = policy.mode === "all"
    ? `已按你的明确选择加入 ${selected.length} 个合格候选${limitNote ? `（${limitNote}）` : "，未执行数量裁剪"}。候选越多，router 决策请求中的模型资料和选择复杂度越高。`
    : maxPerProvider > 0
      ? `先保留 ${policy.providerCount} 个供应商代表，再按每供应商上限 ${maxPerProvider} 补齐备用；实际入选 ${selected.length} 个${limitNote ? `（${limitNote}）` : ""}。候选越多，router 决策请求中的模型资料和选择复杂度越高。`
      : `先保留 ${policy.providerCount} 个供应商代表，再最多增加 ${policy.extraMembers} 个不同名备用；实际入选 ${selected.length} 个${limitNote ? `（${limitNote}）` : ""}。${budgetNote} 候选越多，router 决策请求中的模型资料和选择复杂度越高。`;
  // 返回选择结果和可追溯的数量说明。
  return {
    selected,
    omittedByCost,
    policy: {
      mode: policy.mode,
      providerCount: policy.providerCount,
      requestedExtra: policy.requestedExtra,
      extraMembers: policy.extraMembers,
      decisionBudget: policy.decisionBudget,
      budgetLimited: policy.budgetLimited,
      maxPerProvider,
      maxTotalModels,
      targetCount: policy.targetCount,
      selectedCount: selected.length,
      omittedCount: omittedByCost.length,
      decisionCostLevel,
      note,
    },
  };
}

// 将额外名额转换为界面可读的策略名称。
function extraMembersToMode(extraMembers) {
  // 0 为仅供应商代表。
  if (extraMembers === 0) return "compact";
  // 1 到 3 为均衡备用。
  if (extraMembers <= 3) return "balanced";
  // 其余为充分备用。
  return "extended";
}

// 校验生成组合名称，返回统一的 valid/error 结构。
export function validateGeneratedComboName(name, existingNames = []) {
  // 名称必须是字符串。
  if (typeof name !== "string") return { valid: false, error: "组合名称必须是字符串" };
  // 去除首尾空白后校验。
  const trimmed = name.trim();
  // 空白名称不合法。
  if (!trimmed) return { valid: false, error: "组合名称不能为空" };
  // 按 Unicode 字符数限制为 1 到 80。
  if (Array.from(trimmed).length > 80) return { valid: false, error: "组合名称长度必须为 1-80 个字符" };
  // 禁止 C0 和 C1 控制字符。
  if (/[\p{Cc}]/u.test(trimmed)) return { valid: false, error: "组合名称不能包含控制字符" };
  // 逐个检查已有名称，兼容字符串和组合对象。
  for (const existing of toArray(existingNames)) {
    // 对象只读取 name 字段。
    const existingName = isPlainObject(existing) ? cleanModelRef(existing.name) : cleanModelRef(existing);
    // 重名时返回明确错误，由调用方决定是否显式更新。
    if (existingName && existingName === trimmed) return { valid: false, error: "组合名称已存在" };
  }
  // 校验通过。
  return { valid: true, error: null };
}

// 生成证据化组合预览；所有异常输入都收敛为空候选或字段错误，不向调用方抛出。
export function generateComboPreview(options = {}) {
  // 非对象参数按空配置处理。
  const input = isPlainObject(options) ? options : {};
  // 规范化目标能力，默认文本；旧入口的 text/code/tool/vision 等语义保持不变。
  const targetCapability = canonicalCapability(input.targetCapability === undefined ? "text" : input.targetCapability);
  // 分数维度是可选项；只有显式传入 composite/vision/audio 时才按分数优先排序。
  const normalizedScoreDimension = input.scoreDimension === undefined || input.scoreDimension === null || input.scoreDimension === ""
    ? ""
    : canonicalScoreDimension(input.scoreDimension);
  // 判断目标是否属于支持的能力，未知能力必须保留风险提示。
  const targetSupported = Object.prototype.hasOwnProperty.call(CAPABILITY_GROUPS, targetCapability);
  // 读取原始模型列表。
  const rawModels = input.models;
  // 读取评估行。
  const assessments = input.assessments;
  // 读取目录映射。
  const catalogCapabilities = input.catalogCapabilities;
  // allowedModels 为 null 或未传时表示不额外限制，空数组则不允许任何模型。
  const allowedProvided = input.allowedModels !== null && input.allowedModels !== undefined;
  // 将授权范围转换为别名集合。
  const allowedRefs = allowedProvided ? buildReferenceSet(input.allowedModels) : null;
  // 将手动禁用列表转换为别名集合。
  const disabledRefs = buildReferenceSet(input.manuallyDisabled);
  // 被屏蔽的供应商集合：统一归一化为 registry id，避免 alias 与 id 写法不同导致漏判。
  const shieldedProviders = new Set(toArray(input.shieldedProviders).map((provider) => canonicalProviderId(String(provider))).filter(Boolean));
  // 保存通过范围过滤的候选。
  const candidates = [];
  // 保存所有被排除条目及机器可读原因。
  const excluded = [];
  // 记录已出现的模型标识，保证输出无重复。
  const seenModels = new Set();
  // 遍历原始模型列表，原始索引用于最终稳定排序。
  toArray(rawModels).forEach((entry, originalIndex) => {
    // 统一读取候选标识和别名。
    const candidate = readCandidate(entry, originalIndex);
    // 空模型不能进入组合。
    if (!candidate.id) {
      excluded.push({ model: candidate.name || "", reason: "empty_model" });
      return;
    }
    // 重复模型只保留第一次出现的条目。
    if (seenModels.has(candidate.id)) {
      excluded.push({ model: candidate.id, reason: "duplicate_model" });
      return;
    }
    // 将当前标识标记为已出现，包括随后被范围过滤的条目。
    seenModels.add(candidate.id);
    // 同时识别 provider/model、provider|model、裸模型名和禁用数组等存储形式。
    const manuallyDisabled = isModelDisabled(input.manuallyDisabled, candidate.id, candidate.provider)
      || Array.from(candidate.aliases).some((alias) => disabledRefs.has(alias));
    // 记录手动禁用原因并排除。
    if (manuallyDisabled) {
      excluded.push({ model: candidate.id, reason: "manually_disabled" });
      return;
    }
    // 组合内软禁用的成员也不参与新组合推荐；它们仍保留在原组合中，不会被删除。
    if (isModelDisabled(input.comboDisabledModels, candidate.id, candidate.provider)) {
      excluded.push({ model: candidate.id, reason: "combo_disabled" });
      return;
    }
    // 用户勾选屏蔽的供应商不参与生成，直接排除并记录原因；候选 provider 可能是 alias，先归一化。
    if (shieldedProviders.has(canonicalProviderId(String(candidate.provider)))) {
      excluded.push({ model: candidate.id, reason: "provider_shielded" });
      return;
    }
    // 提供了 allowedModels 时，候选必须命中授权范围。
    const outsideAllowed = allowedProvided && !Array.from(candidate.aliases).some((alias) => allowedRefs.has(alias));
    // 越界模型不能进入生成结果。
    if (outsideAllowed) {
      excluded.push({ model: candidate.id, reason: "outside_allowed_models" });
      return;
    }
    // 显式不可路由或不可用的模型也不能进入结果。
    if (!candidate.routable) {
      excluded.push({ model: candidate.id, reason: "not_routable" });
      return;
    }
    // 保存通过过滤的候选。
    candidates.push(candidate);
  });
  // 按候选建立最近评估索引。
  indexAssessments(assessments, candidates);
  // 过滤：排除有「直接 text 能力评估」且最近明确失败的不可用模型。
  // text 是最基础的可用性探针——能过 text probe 就证明路由可达。
  // 只排除 fail/failed/unsupported（模型不存在、鉴权错误等永久问题）；
  // 不排除 rate_limited/timeout（临时问题）、不排除只有 reusedFrom/目录声明的新模型。
  const availableCandidates = [];
  for (const candidate of candidates) {
    // 读取 text 能力最近评估。
    const textRow = candidate.latestAssessments.get("text");
    // 没有 text 评估或只有复用记录 → 不排除（保守，让目录声明的新模型有机会）。
    if (!textRow || textRow.reusedFrom) {
      availableCandidates.push(candidate);
      continue;
    }
    // 读取状态。
    const textStatus = normalizeCapability(textRow.status || "unknown");
    // 明确失败且是直接评估 → 排除。
    // 覆盖的状态：fail/failed（探针明确失败）、unsupported（能力不支持）、error（异常错误）。
    // 保留的状态：pass（通过）、unknown（不确定）、rate_limited（临时限流）、timeout（临时超时）。
    if (textStatus === "fail" || textStatus === "failed" || textStatus === "unsupported" || textStatus === "error") {
      excluded.push({ model: candidate.id, reason: "unavailable_failed_probe" });
      continue;
    }
    // 通过（pass）、限流（rate_limited）、超时（timeout）等 → 保留。
    availableCandidates.push(candidate);
  }
  // 用过滤后的候选列表继续后续流程。
  candidates.length = 0;
  for (const candidate of availableCandidates) candidates.push(candidate);
  // 建立近期流量索引。
  const trafficIndex = indexTrafficStats(input.trafficStats);
  // 读取调用方注入的繁忙度索引（Map 或普通对象）。
  const busynessIndex = input.busyness || null;
  // 把评估行聚合为 (model|capability) → 分数映射，供各维度统一取分。
  const scoreMap = aggregateModelCapabilityScores(toArray(assessments));
  // 面板里手动编辑的评分优先于评估记录和默认评分表。
  applyManualScoreOverrides(scoreMap, input.scoreOverrides);
  // 逐个读取目录能力并计算证据等级。
  for (const candidate of candidates) {
    // 提取并保存该候选的目录声明。
    candidate.catalogCapabilities = readCatalogCapabilities(candidate, catalogCapabilities);
    // 计算目标能力证据、排序分、延迟、流量和标签优先级。
    evaluateCandidate(candidate, targetCapability, normalizedScoreDimension, trafficIndex, scoreMap, busynessIndex, input.modelTags);
  }
  // 按证据、成功率、延迟和原始顺序排序；sort 只作用于新建候选数组。
  candidates.sort(compareCandidates);
  // 分数档位是唯一的分数过滤：fast 只收 70–79，advanced 只收 80+，auto 收 70+（高分优先）。
  // 无评分的模型不再整条剔除：探针可能因上游限流熔断被跳过而没有分数，
  // 把“暂时没有分”当成“不可用”会让限流模型从所有档位永久消失。只标注并排在末尾。
  const tierRanges = { fast: [70, 80], advanced: [80, Infinity], auto: [70, Infinity] };
  const tier = typeof input.scoreTier === "string" ? input.scoreTier.toLowerCase() : "";
  if (Object.prototype.hasOwnProperty.call(tierRanges, tier)) {
    // 读取当前档位的闭开区间。
    const [tierMin, tierMax] = tierRanges[tier];
    // 保存达到档位分数的候选。
    const inTier = [];
    for (const candidate of candidates) {
      // 分数统一取当前维度的评分；综合维度下就是综合分。
      const score = candidate.evaluation.score;
      // 没有分数记录的模型保留为候选并打标，不参与分数区间过滤。
      if (typeof score !== "number" || !Number.isFinite(score)) {
        candidate.evaluation.unscored = true;
        inTier.push(candidate);
        continue;
      }
      // 低于 70 或高于快速档上限的模型不进入该档。
      if (score < tierMin || score >= tierMax) {
        excluded.push({ model: candidate.id, reason: score < tierMin ? "below_tier_min" : "above_tier_max" });
        continue;
      }
      // 保留符合档位区间的候选。
      inTier.push(candidate);
    }
    // 用档位过滤后的候选继续选择。
    candidates.length = 0;
    for (const candidate of inTier) candidates.push(candidate);
  }
  // 根据供应商覆盖和决策成本选择最终成员，而不是默认加入全部候选。
  const selection = selectComboMembers(candidates, input);
  // 按分数生成组合时，预览与最终保存顺序统一按排序值从小到大（分小=低分在前）；
  // 无评分模型使用排序哨兵，自然排在所有已评分模型之后。
  // 同分按原始索引保持稳定。未启用分数维度的旧调用保留原有证据顺序。
  if (normalizedScoreDimension) {
    selection.selected.sort((left, right) => {
      // 升序：sortValue 小（低分模型）排前，与 comboSort 的“从低分到高分”一致。
      const scoreDiff = left.evaluation.sortValue - right.evaluation.sortValue;
      if (scoreDiff) return scoreDiff;
      if (left.originalIndex !== right.originalIndex) return left.originalIndex - right.originalIndex;
      return left.id.localeCompare(right.id);
    });
  }
  // 最终入选 ID 集合用于给完整理由列表标记是否进入组合。
  const selectedIdSet = new Set(selection.selected.map((candidate) => candidate.id));
  // 将入选原因合并到对应理由，保留未入选候选的证据供用户比较。
  const reasons = candidates.map((candidate, index) => ({
    ...buildReason(candidate, targetCapability, index + 1),
    selected: selectedIdSet.has(candidate.id),
    selectionReason: candidate.selectionReason || "member_budget",
  }));
  // 判断组合层面是否至少有实测通过、同名参考或目录支持。
  const hasCapabilityEvidence = targetSupported && selection.selected.some((candidate) => candidate.evaluation.probePass || candidate.evaluation.reusedProbePass || candidate.evaluation.catalogSupported);
  // 没有任何能力支持证据时保留缺失目标，空候选也会走这里。
  const missingCapabilities = hasCapabilityEvidence ? [] : [targetCapability || "unknown"];
  // 创建风险标签集合，避免重复。
  const riskTags = new Set();
  // 不支持的目标能力需要明确提示。
  if (!targetSupported) riskTags.add("unsupported_target_capability");
  // 没有合格候选时返回空 models，同时给出明确风险。
  if (candidates.length === 0) riskTags.add("no_eligible_models");
  // 有候选但没有任何实测通过证据时提示不能视为已验证组合。
  if (candidates.length > 0 && !candidates.some((candidate) => candidate.evaluation.probePass)) {
    riskTags.add("no_strong_evidence");
  }
  // 缺少目标能力支持证据时添加通用风险标签。
  if (missingCapabilities.length > 0 && candidates.length > 0) riskTags.add("unverified_target_capability");
  // 按排序后的候选逐个补充风险标签。
  for (const candidate of candidates) {
    // 读取评估结果。
    const evaluation = candidate.evaluation;
    // 只有目录声明且没有实测通过时，同时提供通用和模型级标签。
    if (evaluation.catalogSupported && !evaluation.probePass) {
      riskTags.add("catalog_only");
      riskTags.add(`catalog_only:${candidate.id}`);
    }
    // 没有目录和实测支持时标记未验证，而不是低质量或不擅长。
    if (!evaluation.catalogSupported && !evaluation.probePass && (!evaluation.assessment || evaluation.status === "unknown")) {
      riskTags.add("unverified");
      riskTags.add(`unverified:${candidate.id}`);
    }
    // 流量只作为辅助证据，不代表目标能力通过。
    if (evaluation.traffic.available) riskTags.add(`traffic_auxiliary:${candidate.id}`);
    // 明确失败或不支持的最近结果保留模型级风险。
    if (evaluation.negativeStatus) riskTags.add(`${evaluation.status}:${candidate.id}`);
    // 目录与最近失败状态冲突时提示用户复核。
    if (evaluation.catalogSupported && evaluation.negativeStatus) riskTags.add(`catalog_assessment_conflict:${candidate.id}`);
    // 限流和超时不解释为永久无能力，但需要进入风险提示。
    if (["rate_limited", "timeout"].includes(evaluation.status)) riskTags.add(`${evaluation.status}:${candidate.id}`);
    // 经常繁忙的模型保留候选资格但标注风险，提醒可能频繁回退。
    if (evaluation.busyLevel === "high") riskTags.add(`high_busy:${candidate.id}`);
    else if (evaluation.busyLevel === "medium") riskTags.add(`busy:${candidate.id}`);
    // 没有评分的候选保留在档位里，但需要明确标注，避免被误读为“已评分且合格”。
    if (evaluation.unscored) riskTags.add(`unscored:${candidate.id}`);
  }
  // 生成默认名称，optimizer 前缀用于识别自动生成组合。
  const targetNamePart = (targetCapability || "combo").replace(/[^a-zA-Z0-9_-]+/g, "-") || "combo";
  // 默认名称保持确定性，避免预览因时间或随机数而变化。
  const defaultName = `optimizer-${targetNamePart}-preview`;
  // 未传 name 时使用默认名称；显式空字符串仍按非法名称处理。
  const requestedName = input.name === undefined ? defaultName : input.name;
  // 校验名称及重名，不在此处自动覆盖已有组合。
  const nameValidation = validateGeneratedComboName(requestedName, input.existingNames);
  // 返回去除首尾空白的名称，非字符串名称保持空字符串。
  const normalizedName = typeof requestedName === "string" ? requestedName.trim() : "";
  // 统计目标能力最近状态，所有数字均来自实际评估状态。
  const statusCounts = {};
  // 按排序后的候选统计状态。
  for (const candidate of candidates) {
    // 读取目标状态，缺省为 unknown。
    const status = candidate.evaluation.status;
    // 累加对应状态数量。
    statusCounts[status] = (statusCounts[status] || 0) + 1;
  }
  // 构建只包含真实证据分类的摘要。
  const evidenceSummary = {
    targetCapability,
    scoreTier: tier || null,
    eligibleModels: candidates.length,
    selectedModels: selection.selected.map((candidate) => candidate.id),
    strongModels: candidates.filter((candidate) => candidate.evaluation.probePass).map((candidate) => candidate.id),
    reusedNameModels: candidates.filter((candidate) => candidate.evaluation.reusedProbePass).map((candidate) => candidate.id),
    catalogOnlyModels: candidates.filter((candidate) => candidate.evaluation.catalogSupported && !candidate.evaluation.probePass && !candidate.evaluation.reusedProbePass).map((candidate) => candidate.id),
    trafficAssistedModels: candidates.filter((candidate) => candidate.evaluation.traffic.available).map((candidate) => candidate.id),
    unknownModels: candidates.filter((candidate) => !candidate.evaluation.probePass && !candidate.evaluation.catalogSupported && candidate.evaluation.status === "unknown").map((candidate) => candidate.id),
    // 档位内无评分与被限流的候选单独暴露，供界面标注而不是隐性剔除。
    unscoredModels: candidates.filter((candidate) => candidate.evaluation.unscored).map((candidate) => candidate.id),
    rateLimitedModels: candidates.filter((candidate) => candidate.evaluation.status === "rate_limited").map((candidate) => candidate.id),
    // 高繁忙候选单独暴露，提示这些模型可能频繁触发回退。
    busyModels: candidates.filter((candidate) => candidate.evaluation.busyLevel === "high").map((candidate) => candidate.id),
    statusCounts,
    excludedCount: excluded.length,
  };
  // 返回完整预览；nameError 供 API 和表单直接展示，不影响其他预览字段。
  return {
    name: normalizedName,
    nameError: nameValidation.valid ? null : nameValidation.error,
    targetCapability,
    // 回显实际使用的分数维度，未启用时为 null。
    scoreDimension: normalizedScoreDimension || null,
    // 回显本次生成使用的档位；未指定时为 null。
    scoreTier: tier || null,
    models: selection.selected.map((candidate) => candidate.id),
    reasons,
    omittedByCost: selection.omittedByCost,
    selectionPolicy: selection.policy,
    missingCapabilities,
    riskTags: Array.from(riskTags),
    excluded,
    evidenceSummary,
  };
}
