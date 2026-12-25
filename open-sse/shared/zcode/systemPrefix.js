// ZCode 4.2.1 客户端指纹（2026-12-25 实证）。
// zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages 对 GLM-5.4 实施双重硬校验：
//   1) User-Agent 版本号 >= 4.1.0（ZCode/unknown 或 >=4.1.0 缺新版 system 均 405 [3012]；
//      <= 4.0.99 回 HTTP 200 空信封软拒）。仅传 User-Agent 即可过校验，无需 X-ZCode-App-Version。
//   2) system[0..1] 必须精确匹配新版 ZCode 4.2.1 的两段通用系统提示词前缀
//      （旧版 "coding agent" 或截断 system[1] 均 405 [3012]）；用户自定义 system 追加在其后仍生效。
export const ZCODE_CLIENT_VERSION = "4.2.1";
export const ZCODE_USER_AGENT = `ZCode/${ZCODE_CLIENT_VERSION}`;

export const ZCODE_SYSTEM_PREFIX = Object.freeze([
  Object.freeze({"type":"text","text":"You are ZCode, an interactive agent"}),
  Object.freeze({"type":"text","text":"\nYou are an agent working with the user toward their goals, using your own judgment along the way.\n\nIMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.\n\n# Harness\n - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.\n - Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don't retry verbatim.\n - The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results. Hooks may intercept tool calls; treat hook output as user feedback.\n - Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.\n - Reference code as `file_path:line_number` — it's clickable."}),
]);

/**
 * 为 zcode-cn 请求体前置 ZCode 4.2.1 必需的双段 system 提示词前缀（幂等）。
 * 调用方原有的 string 或 array system 会原样保留在前缀之后。
 */
export function injectZcodeSystemPrefix(body) {
  if (!body || typeof body !== "object") return body;
  const existing = body.system;
  if (
    Array.isArray(existing) &&
    existing.length >= ZCODE_SYSTEM_PREFIX.length &&
    existing[0]?.type === "text" &&
    existing[0]?.text === ZCODE_SYSTEM_PREFIX[0].text &&
    existing[1]?.type === "text" &&
    existing[1]?.text === ZCODE_SYSTEM_PREFIX[1].text
  ) {
    return body;
  }
  const prefix = ZCODE_SYSTEM_PREFIX.map((b) => ({ ...b }));
  let rest = [];
  if (typeof existing === "string" && existing.length > 0) {
    rest = [{ type: "text", text: existing }];
  } else if (Array.isArray(existing)) {
    rest = existing.map((b) => (b && typeof b === "object" ? { ...b } : { type: "text", text: String(b ?? "") }));
  }
  return { ...body, system: [...prefix, ...rest] };
}
