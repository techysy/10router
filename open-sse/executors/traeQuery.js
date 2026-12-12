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
//   2. system 提示 —— 宿主给的行为契约（环境/工具清单），独立子预算，超了
//      头尾保留、中间裁掉。
//   3. 对话正文 —— **头尾都保**：最老的几轮留着（原始任务往往在那里），最新的
//      几轮留着（模型当下要用的），中间整轮丢掉并插一条说明标记，让模型知道
//      这里被省过。
//   4. 工具历史回放（上一轮调了什么工具、结果是什么）—— 只用剩下的零头预算，
//      整轮保留，不裁半条（半条的工具调用 JSON 是坏的）。
//
// 消息的相对顺序与裁剪前完全一致（工具协议 → 工具历史 → 各条消息按原序），
// 只有被裁掉的条目会消失——不重排、不改写内容语义。
//
// 长度口径：按 UTF-16 长度计（比上游按 Unicode 码点计更保守——emoji 占两个
// 码元），所以任何一边口径下都不会超上游的上限。
import {
  TRAE_QUERY_MAX_CHARS,
  TRAE_QUERY_TRIM_NOTE,
  TRAE_QUERY_SYSTEM_MAX_CHARS,
  TRAE_TOOL_PROMPT_MAX_CHARS,
} from "../config/traeConfig.js";
import { buildTraeToolPrompt, serializeTraeToolHistory } from "./traeToolProtocol.js";

const JOIN = "\n\n";

// 头部/尾部保留、中间裁掉（不破坏代理对：按码点切）。
export function trimTraeText(text, maxChars) {
  const src = String(text || "");
  if (src.length <= maxChars) return src;
  if (maxChars <= 0) return "";
  const cps = Array.from(src);
  const noteLen = TRAE_QUERY_TRIM_NOTE.length;
  if (maxChars <= noteLen) return cps.slice(0, Math.max(0, maxChars)).join("");
  const budget = maxChars - noteLen - 2; // 两侧各留一个换行
  const headChars = Math.ceil(budget * 0.5);
  const tailChars = budget - headChars;
  const head = cps.slice(0, headChars).join("");
  const tail = tailChars > 0 ? cps.slice(cps.length - tailChars).join("") : "";
  return `${head}\n${TRAE_QUERY_TRIM_NOTE}\n${tail}`;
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
 * @returns {{ content: string, toolProtocol: string, allowedNames: Set<string>, trimmed: boolean }}
 */
export function buildTraeQuery(messages, tools = null) {
  const tool = buildTraeToolPrompt(tools, { maxChars: TRAE_TOOL_PROMPT_MAX_CHARS });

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
  const systemKept = systemJoined.length > TRAE_QUERY_SYSTEM_MAX_CHARS
    ? trimTraeText(systemJoined, TRAE_QUERY_SYSTEM_MAX_CHARS)
    : systemJoined;

  const historyBlocks = serializeTraeToolHistory(messages);
  // 对话条目（非 system），保持原序。
  const convo = msgTexts
    .map((text, idx) => ({ text, idx }))
    .filter((e) => !systemPositions.includes(e.idx));

  const headParts = tool.prompt ? [tool.prompt] : [];
  const fixedLen = joinedLen([...headParts, ...(systemKept ? [systemKept] : [])]);

  // 预算：先扣固定部分（工具协议 + system），剩下的给对话与工具历史。
  let budget = TRAE_QUERY_MAX_CHARS - fixedLen;
  if (budget < 0) budget = 0;

  // 对话优先（模型真正在读的东西）：先从最新往回取（尾部），再从最老往前往取
  // （头部——原始任务往往在最前面）。两段之间没取到的整轮丢掉。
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

  // 工具历史回放：用剩下的零头预算，整轮保留（半条工具调用 JSON 是坏的）。
  const histKept = [];
  for (const block of historyBlocks) {
    const cost = block.length + JOIN.length;
    if (cost > budget) break;
    histKept.push(block);
    budget -= cost;
  }

  // 中间被丢掉的轮次 → 插一条说明标记。
  const droppedMiddle = convo.some((e) => !convoKeptSet.has(e.idx));

  // 按原序发射：工具协议 → 工具历史 → 消息（system 合并块在第一条 system 处）。
  const parts = [];
  if (tool.prompt) parts.push(tool.prompt);
  parts.push(...histKept);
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
    const head = tool.prompt ? [tool.prompt] : [];
    const headLen = joinedLen(head);
    const tail = parts.slice(head.length).join(JOIN);
    content = [...head, trimTraeText(tail, Math.max(0, TRAE_QUERY_MAX_CHARS - headLen - JOIN.length))].join(JOIN);
    if (content.length > TRAE_QUERY_MAX_CHARS) {
      content = trimTraeText(content, TRAE_QUERY_MAX_CHARS);
    }
  }

  const trimmed = droppedMiddle || systemKept !== systemJoined;
  return { content, toolProtocol: tool.prompt, allowedNames: tool.allowedNames, trimmed };
}
