// 前置过滤视图的纯函数：把 prefilterTrace 的结构化记录整理成可渲染的卡片与行。
// 只读 trace 对象，不读取、不复制 consoleLogBuffer 的原始日志行。
import { describeOutcome } from "open-sse/services/prefilterTrace.js";

// 结果行与日志摘要共用同一实现，视图重新导出便于调用方按需引用。
export { describeOutcome };

// 规范化接口返回值：容忍数组、{traces} 包装和脏数据。
export function normalizeTraces(payload) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.traces) ? payload.traces : [];
  return list.filter((trace) => trace && typeof trace === "object" && trace.id);
}

// 按请求分组：一条 trace 就是一次请求，这里显式给出分组键，便于视图与测试共用。
export function groupTracesByRequest(payload) {
  return normalizeTraces(payload).map((trace) => ({
    // 分组键即短请求 id，保证并发请求不会串在一起。
    id: trace.id,
    comboName: trace.comboName || "",
    startedAt: trace.startedAt || 0,
    trace,
  }));
}

// 判断一条 trace 是否命中搜索词；搜索只作用于前置过滤视图本身。
export function matchesQuery(trace, query) {
  const keyword = String(query || "").trim().toLowerCase();
  if (!keyword) return true;
  const parts = [trace?.id, trace?.comboName, trace?.finalModel, ...(trace?.primary || []), ...(trace?.next || [])];
  for (const attempt of trace?.attempts || []) parts.push(attempt?.model);
  for (const entry of trace?.cooling || []) {
    parts.push(entry?.provider);
    parts.push(...(entry?.models || []));
  }
  for (const skip of trace?.skipped || []) parts.push(skip?.model);
  return parts.filter(Boolean).some((value) => String(value).toLowerCase().includes(keyword));
}

// 过滤分组列表；空搜索词返回全部。
export function selectGroups(groups, query) {
  const keyword = String(query || "").trim();
  if (!keyword) return groups;
  return groups.filter((group) => matchesQuery(group.trace, keyword));
}

// 默认展开最近一条（接口按新→旧返回）。
export function resolveInitialExpanded(groups) {
  return groups.length ? groups[0].id : null;
}

// 把毫秒时间格式化为 HH:MM:SS；非法值返回占位符。
export function formatClock(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "--:--:--";
  const date = new Date(value);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// 生成冷却行的可读文本；没有冷却时返回空串，由调用方决定是否渲染该行。
export function describeCooling(cooling = []) {
  const entries = cooling.filter((entry) => Array.isArray(entry?.models) && entry.models.length);
  if (!entries.length) return "";
  return entries
    .map((entry) => `${entry.models.join("、")} 到 ${formatClock(entry.expiresAt)}（原因 ${entry.lastStatus ?? 429}）`)
    .join("；");
}

// 生成尝试行的可读文本：跳过与真实尝试按发生顺序合并。
export function describeAttempts(trace = {}) {
  const steps = [];
  for (const skip of trace.skipped || []) steps.push(`${skip.model} 跳过（${skip.reason || "冷却中"}）`);
  (trace.attempts || []).forEach((attempt, index) => {
    steps.push(`第 ${index + 1} 个 ${attempt.model} → ${attempt.status ?? "?"}`);
  });
  return steps.join("；");
}

// 结果行：与日志摘要共用 describeOutcome，避免两处措辞不一致（见上方 re-export）。

// 生成卡片内的四行内容：模型 / 冷却 / 首选 / 尝试 / 结果（冷却无内容时省略）。
export function buildTraceRows(trace = {}) {
  const rows = [];
  const fallbackNote = trace.allCooling && trace.fallbackAllowed ? "（全部冷却，fail-open 恢复原顺序）" : "";
  rows.push({
    key: "models",
    label: "模型",
    value: `${trace.candidateCount || 0} 个候选 → ${trace.availableCount || 0} 个可用${fallbackNote}`,
  });
  const cooling = describeCooling(trace.cooling);
  if (cooling) rows.push({ key: "cooling", label: "冷却", value: cooling });
  const primary = trace.primary || [];
  const second = primary[1] || (trace.next || [])[0];
  rows.push({
    key: "primary",
    label: "首选",
    value: `${primary[0] || "（空）"}${second ? `；备选：${second}` : ""}`,
  });
  const attempts = describeAttempts(trace);
  if (attempts) rows.push({ key: "attempts", label: "尝试", value: attempts });
  rows.push({ key: "outcome", label: "结果", value: describeOutcome(trace) });
  return rows;
}

// 卡片标题：组合名 + 短 id + 时间 + 候选变化，一眼看出是哪次请求。
export function buildTraceTitle(trace = {}) {
  const combo = trace.comboName || "（未命名组合）";
  const shape = `${trace.candidateCount || 0}→${trace.availableCount || 0}`;
  return `${combo} · req=${trace.id} · ${formatClock(trace.startedAt)} · ${shape}`;
}

// 结果状态对应的展示语气，供卡片左侧色条使用。
export function traceTone(trace = {}) {
  if (trace.outcome === "served") return "ok";
  if (trace.outcome === "fast_fail" || trace.outcome === "unavailable") return "warn";
  if (trace.outcome === "failed_through") return "error";
  return "idle";
}
