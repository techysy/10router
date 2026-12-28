// Trae query 组装 —— 把 messages + tools 拼成上游那条唯一的 query 字符串。
//
// #212：上游对 initial_message.query 的 content 有硬上限（社区实测 20000 字符），
// 超限返回 409 / 991210 operation_in_progress。**副作用不回滚**：被拒的 POST
// 已经在上游落库了一个 status=1 的会话（僵尸），每次失败泄漏一个，并发/重试
// 还会成倍放大，最终把账号的并发额度占死、账号不再自愈。
//
// 所以这里必须在**发请求之前**就把 query 压到上限以内——泄漏源头只能在前置
// 拦截，事后清理补不回来（被拒的 POST 根本不返回 chat_session_id）。
//
// 裁剪优先级（贵的先保）：
//   1. 工具协议块（schema + HOW TO CALL 声明）—— 它有独立预算，schema 按工具
//      数摊薄，声明文字永远完整；裁了工具路径整个失效。
//   2. system 提示 —— 宿主给的行为契约（环境/工具清单），独立子预算；工作区/
//      cwd 锚点段落整段保护（但保护段也有独立上限），其余头尾保留、中间裁掉。
//   3. 最近 N 条工具历史（assistant.tool_calls + role:"tool" 结果）—— 先保
//      最近的完整结果，避免长对话把上一轮读到的项目文件挤掉；N 默认 4，可用
//      options.toolHistoryMin 覆盖。
//   4. 对话正文 —— 头尾都保：最老的几轮留着（原始任务往往在那里），最新的
//      几轮留着（模型当下要用的），中间整轮丢掉并插一条说明标记。
//   5. 更早的工具历史 —— 对话之后仍有预算时按时间倒序补，整块保留。
//
// 消息的相对顺序与裁剪前完全一致（工具协议 → 工具历史 → 各条消息按原序），
// 只有被裁掉的条目会消失——不重排、不改写内容语义。任何裁剪都会写入
// trimReasons，不再静默丢弃。
//
// 长度口径：按 UTF-16 长度计（比上游按 Unicode 码点计更保守——emoji 占两个
// 码元），所以任何一边口径下都不会超上游的上限。
import {
  TRAE_QUERY_MAX_CHARS,
  TRAE_QUERY_TRIM_NOTE,
  TRAE_QUERY_SYSTEM_MAX_CHARS,
  TRAE_TOOL_PROMPT_MAX_CHARS,
  TRAE_TOOL_HISTORY_MIN,
  TRAE_TOOL_HISTORY_TRIM_NOTE,
  TRAE_SYSTEM_PROTECTED_MARKERS,
  TRAE_SYSTEM_PROTECTED_MAX_CHARS,
  TRAE_SYSTEM_PROTECTED_TRIM_NOTE,
} from "../config/traeConfig.js";
import { TRAE_TOOL_BEGIN, buildTraeToolPrompt, serializeTraeToolHistory } from "./traeToolProtocol.js";

const JOIN = "\n\n";

// 头部/尾部保留、中间裁掉（不破坏代理对：按码点切）。
export function trimTraeText(text, maxChars, note = TRAE_QUERY_TRIM_NOTE) {
  const src = String(text || "");
  if (src.length <= maxChars) return src;
  if (maxChars <= 0) return "";
  const cps = Array.from(src);
  const noteLen = note.length;
  if (maxChars <= noteLen) return cps.slice(0, Math.max(0, maxChars)).join("");
  const budget = maxChars - noteLen - 2; // 两侧各留一个换行
  const headChars = Math.ceil(budget * 0.5);
  const tailChars = budget - headChars;
  const head = cps.slice(0, headChars).join("");
  const tail = tailChars > 0 ? cps.slice(cps.length - tailChars).join("") : "";
  return `${head}\n${note}\n${tail}`;
}

// system 里的工作区/cwd 锚点段落不拦腰截断。
function isProtectedSystemBlock(block) {
  const lower = String(block || "").toLowerCase();
  return TRAE_SYSTEM_PROTECTED_MARKERS.some((marker) => lower.includes(String(marker).toLowerCase()));
}

function trimSystemText(text, maxChars) {
  const src = String(text || "");
  if (src.length <= maxChars) return src;
  const blocks = src.split(/\n{2,}/);
  const protectedBlocks = blocks.filter(isProtectedSystemBlock);
  if (!protectedBlocks.length) return trimTraeText(src, maxChars);
  const protectedText = protectedBlocks.join(JOIN);
  const rest = blocks.filter((block) => !isProtectedSystemBlock(block)).join(JOIN);
  // 保护段也有上限：超过时不拦腰砍断而是头尾保留，给其余 system 段落留预算。
  const protectedBudget = Math.max(0, Math.min(maxChars, TRAE_SYSTEM_PROTECTED_MAX_CHARS));
  const keptProtected = protectedText.length > protectedBudget
    ? trimTraeText(protectedText, protectedBudget, TRAE_SYSTEM_PROTECTED_TRIM_NOTE)
    : protectedText;
  const room = maxChars - keptProtected.length - JOIN.length;
  if (room <= 0) return keptProtected;
  return [keptProtected, trimTraeText(rest, room)].filter(Boolean).join(JOIN);
}

function isToolResultBlock(block) {
  return String(block || "").startsWith("[Tool Result");
}

function isAssistantCallBlock(block) {
  const text = String(block || "");
  return text.startsWith("[Assistant]") && text.includes(TRAE_TOOL_BEGIN);
}

function messageText(m) {
  if (typeof m?.content === "string") return m.content;
  if (Array.isArray(m?.content)) {
    return m.content
      .map((p) => {
        if (typeof p === "string") return p;
        if (p && typeof p === "object") return String(p.text ?? "");
        return "";
      })
      .join("");
  }
  return "";
}

// 文本在成品里的长度（含与相邻段落之间的分隔符）。
function joinedLen(texts) {
  if (!texts.length) return 0;
  return texts.reduce((n, t) => n + t.length, 0) + JOIN.length * (texts.length - 1);
}

/**
 * 组装 Trae 的 query。
 * @param {Array} messages
 * @param {Array|null} tools
 * @param {{ toolHistoryMin?: number }} [options]
 * @returns {{ content: string, toolProtocol: string, allowedNames: Set<string>, trimmed: boolean, trimReasons: string[] }}
 */
export function buildTraeQuery(messages, tools = null, options = {}) {
  const tool = buildTraeToolPrompt(tools, { maxChars: TRAE_TOOL_PROMPT_MAX_CHARS });
  const trimReasons = new Set();

  // 消息按原序编号；system 单独标记（它是行为契约，永远保）。
  const msgTexts = [];
  const systemPositions = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    const raw = messageText(m);
    if (m?.role === "system") {
      msgTexts.push(`[System]\n${raw}`);
      systemPositions.push(msgTexts.length - 1);
    } else if (m?.role === "assistant") {
      msgTexts.push(`[Assistant]\n${raw}`);
    } else {
      msgTexts.push(raw);
    }
  }
  // 多条 system 合并成一块（罕见），挂在第一条 system 的位置。
  const systemJoined = systemPositions.map((i) => msgTexts[i]).join(JOIN);
  const systemKept = trimSystemText(systemJoined, TRAE_QUERY_SYSTEM_MAX_CHARS);
  if (systemKept !== systemJoined) trimReasons.add("system_truncated");

  const historyBlocks = serializeTraeToolHistory(messages);
  // 对话条目（非 system），保持原序。
  const convo = msgTexts
    .map((text, idx) => ({ text, idx }))
    .filter((e) => !systemPositions.includes(e.idx));

  const headParts = tool.prompt ? [tool.prompt] : [];
  const fixedLen = joinedLen([...headParts, ...(systemKept ? [systemKept] : [])]);

  // 预算：先扣固定部分（工具协议 + system），剩下的给工具历史和对话。
  let budget = TRAE_QUERY_MAX_CHARS - fixedLen;
  if (budget < 0) budget = 0;

  // 工具历史优先：先保最近 N 条完整工具结果（N 可配，默认 4），
  // 再保对话，最后才用剩余预算补更早的工具历史。这样长对话不会把
  // 上一轮 read_file 的结果静默挤掉。
  const selectedHistory = new Set();
  const takeHistory = (index) => {
    const block = historyBlocks[index];
    if (!block || selectedHistory.has(index)) return false;
    const cost = block.length + JOIN.length;
    if (cost > budget) return false;
    selectedHistory.add(index);
    budget -= cost;
    return true;
  };
  const minHistory = Number.isFinite(options.toolHistoryMin)
    ? Math.max(0, Math.floor(options.toolHistoryMin))
    : TRAE_TOOL_HISTORY_MIN;
  let keptResults = 0;
  for (let i = historyBlocks.length - 1; i >= 0 && keptResults < minHistory; i--) {
    if (!isToolResultBlock(historyBlocks[i])) continue;
    if (!takeHistory(i)) break;
    keptResults += 1;
    // 保留工具结果前面最近的 assistant tool_calls 块，模型才能看到调用参数。
    const previous = i - 1;
    if (previous >= 0 && isAssistantCallBlock(historyBlocks[previous])) takeHistory(previous);
  }
  // 没有 tool 结果、只有 assistant tool_calls 时，至少保最近 N 条历史块。
  if (keptResults === 0 && minHistory > 0) {
    for (let i = historyBlocks.length - 1; i >= 0 && selectedHistory.size < minHistory; i--) {
      if (!takeHistory(i)) break;
    }
  }

  // 对话：先从最新往回取（尾部），再从最老往前往取（头部）。
  const convoKeptSet = new Set();
  const convoText = new Map(); // idx → 实际入 query 的文本（可能被裁短）

  // 装不下的那一条：整轮丢掉，还是裁短保留？
  // 整轮丢掉会把「用户这一轮到底要什么」也丢掉——那正是模型最该看到的东西。
  // 所以只有在**已经有别的轮次占住预算**时才整轮丢；一条都还没保住时，裁短
  // 保留这一条（头尾各留一半）。
  const takeEntry = (entry, allowTrim) => {
    const cost = entry.text.length + JOIN.length;
    if (cost <= budget) {
      convoKeptSet.add(entry.idx);
      convoText.set(entry.idx, entry.text);
      budget -= cost;
      return true;
    }
    if (!allowTrim || budget <= 0) return false;
    const room = budget - JOIN.length;
    const shortened = trimTraeText(entry.text, room);
    if (!shortened) return false;
    convoKeptSet.add(entry.idx);
    convoText.set(entry.idx, shortened);
    budget = 0;
    return true;
  };

  // 尾部：从最新一条开始往回取。
  for (let i = convo.length - 1; i >= 0; i--) {
    if (budget <= 0) break;
    if (!takeEntry(convo[i], convoKeptSet.size === 0)) break;
  }
  const tailCount = convoKeptSet.size;
  // 头部：从最老一条开始往前往取（不与尾部重叠）。
  for (let i = 0; i < convo.length - tailCount; i++) {
    if (budget <= 0) break;
    if (!takeEntry(convo[i], false)) break;
  }

  // 更早的工具历史：对话之后仍有预算时按时间倒序补，整块保留。
  for (let i = historyBlocks.length - 1; i >= 0; i--) {
    if (budget <= 0) break;
    takeHistory(i);
  }
  const histKept = historyBlocks.filter((_, index) => selectedHistory.has(index));
  if (histKept.length < historyBlocks.length) trimReasons.add("tool_history_truncated");

  // 中间被丢掉的轮次 → 插一条说明标记。
  const droppedMiddle = convo.some((e) => !convoKeptSet.has(e.idx));
  if (droppedMiddle) trimReasons.add("conversation_truncated");

  // 按原序发射：工具协议 → 工具历史 → 消息（system 合并块在第一条 system 处）。
  const parts = [];
  if (tool.prompt) parts.push(tool.prompt);
  parts.push(...histKept);
  if (histKept.length < historyBlocks.length) parts.push(TRAE_TOOL_HISTORY_TRIM_NOTE);
  let systemEmitted = false;
  let noteEmitted = false;
  for (let i = 0; i < msgTexts.length; i++) {
    if (systemPositions.includes(i)) {
      if (!systemEmitted) {
        parts.push(systemKept);
        systemEmitted = true;
      }
      continue;
    }
    if (!convoKeptSet.has(i)) {
      // 被丢掉的那一轮 → 在这里留标记（只留一次）。
      if (droppedMiddle && !noteEmitted) {
        parts.push(TRAE_QUERY_TRIM_NOTE);
        noteEmitted = true;
      }
      continue;
    }
    parts.push(convoText.get(i) ?? msgTexts[i]);
  }
  if (droppedMiddle && !noteEmitted) parts.push(TRAE_QUERY_TRIM_NOTE);

  let content = parts.join(JOIN);

  // 兜底：算式与实际拼装有偏差时，成品仍必须落在上限内。工具协议块在头、对话
  // 在尾，所以先裁对话侧（保住工具声明），最后才整块裁。
  if (content.length > TRAE_QUERY_MAX_CHARS) {
    trimReasons.add("content_truncated");
    const head = tool.prompt ? [tool.prompt] : [];
    const headLen = joinedLen(head);
    const tail = parts.slice(head.length).join(JOIN);
    content = [...head, trimTraeText(tail, Math.max(0, TRAE_QUERY_MAX_CHARS - headLen - JOIN.length))].join(JOIN);
    if (content.length > TRAE_QUERY_MAX_CHARS) {
      content = trimTraeText(content, TRAE_QUERY_MAX_CHARS);
    }
  }

  if (trimReasons.size > 0) {
    // 不再静默：运行时也能看到具体丢了什么（tool_history/conversation/system）。
    console.warn(`[Trae] query trim reasons: ${[...trimReasons].join(",")}`);
  }

  return {
    content,
    toolProtocol: tool.prompt,
    allowedNames: tool.allowedNames,
    trimmed: trimReasons.size > 0,
    trimReasons: [...trimReasons],
  };
}
