// Trae (SOLO remote agent) 上游约束 —— 集中一处，执行器与工具协议共用。
//
// #212：上游对 initial_message.query 的 content 有硬上限（社区实测 20000 字符，
// 超限返回 409 / 991210 operation_in_progress）。更麻烦的是**副作用不回滚**：
// 被拒的 POST 已经在上游落库了一个 status=1 的会话（僵尸），每次失败泄漏一个，
// 并发/重试会成倍放大，最终把账号的并发额度占死。
//
// 所以本地必须在发请求之前就把 query 压到上限以内 —— 泄漏源头在前置拦截，
// 不是事后清理能补的（被拒的 POST 根本不返回 chat_session_id，事后无从删）。
//
// 上游限的是 **Unicode 字符数**（不是字节数：20000 个中文字符实测照样通过），
// 且量的是 query 里 content 的长度（不是整个 query JSON 的长度）。留 200 字余量，
// 避免贴边时被上游按另一种口径判超。
export const TRAE_QUERY_MAX_CHARS = 19800;

// 中段被裁掉时写进 query 的标记。模型要能看懂「这里被省掉了」，否则会以为
// 对话本来就这么短。
export const TRAE_QUERY_TRIM_NOTE =
  "[... 10router trimmed older turns to fit Trae's 20000-character query limit ...]";

// 工具协议块（工具 schema + 调用格式声明）的独立预算。工具多的时候 schema
// JSON 本身就能撑到 30k 字符，直接按总量截会把「HOW TO CALL」格式声明切掉，
// 工具路径整个失效 —— 所以先按工具数把每个工具的 schema 切片压小，让声明
// 永远完整。
export const TRAE_TOOL_PROMPT_MAX_CHARS = 8000;

// 单个工具的参数 schema 字符上限（每个工具的参数 JSON 序列化后截断）。
export const TRAE_TOOL_SCHEMA_MAX_CHARS = 1500;

// 单个工具的描述字符上限。
export const TRAE_TOOL_DESC_MAX_CHARS = 500;

// 工具协议块再压一档时的备用预算（工具 schema 仍然完整，只是每个工具的
// 参数切片更短）。over-budget 时按序尝试。
export const TRAE_TOOL_PROMPT_FALLBACK_CHARS = [5000, 2500, 1200];

// 系统提示（宿主给的 system prompt）在 query 里的子预算。系统提示决定模型的
// 行为契约，优先于历史对话；超预算时头尾保留、中段裁掉。
export const TRAE_QUERY_SYSTEM_MAX_CHARS = 6000;
