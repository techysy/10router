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

// 必需工具（读文件/列目录/搜索/执行命令）的 schema 保底预算。
// 工具很多时，普通工具可以摊薄，但这些工具的参数一旦被截断，模型就构造不出
// 正确的读取/执行参数；因此必需工具的参数 schema 至少保留这么多字符。
export const TRAE_ESSENTIAL_TOOL_SCHEMA_MIN_CHARS = 600;

// 必需工具的描述也不能被压成空；描述可以短，但要让模型知道工具用途。
export const TRAE_ESSENTIAL_TOOL_DESC_MIN_CHARS = 120;

// 工具协议块的总预算上限。默认 8000；工具数过多时允许按“必需工具保底 +
// 每工具固定开销”提高，但不超过这个上限，避免反过来挤掉对话。
export const TRAE_TOOL_PROMPT_MAX_CHARS_CEILING = 12000;

// 必需工具的识别名。MCP 前缀（mcp__filesystem__read_file）按后缀匹配。
export const TRAE_ESSENTIAL_TOOL_NAMES = [
  "read_file",
  "read",
  "read_text_file",
  "list_dir",
  "list_directory",
  "ls",
  "glob",
  "grep",
  "search",
  "search_files",
  "ripgrep",
  "bash",
  "shell",
  "exec",
  "run_command",
  "execute_command",
  "terminal",
  "cmd",
];

// 路径/执行参数永不截断：即使不是 required，也保留这些属性的 schema。
export const TRAE_PROTECTED_PARAM_NAMES = [
  "path",
  "file_path",
  "filepath",
  "filename",
  "dir",
  "directory",
  "cwd",
  "workdir",
  "root",
  "command",
  "cmd",
  "script",
  "pattern",
  "query",
  "q",
  "glob",
];

// 最近工具历史的保底条数。预算不足时优先保最近的 N 条完整工具结果；
// 剩余预算再按时间倒序补更早的历史。
export const TRAE_TOOL_HISTORY_MIN = 4;

// 工具历史被裁掉时写给模型的说明。与对话裁剪说明分开，便于日志/测试区分。
export const TRAE_TOOL_HISTORY_TRIM_NOTE =
  "[... 10router kept the most recent tool results and omitted older tool history to fit Trae's query limit ...]";

// system 提示里这些段落属于工作区锚点，裁剪时必须整段保留。
// 只收精确的锚点词："tool" / "工具" 这类词会命中编程 Agent 的几乎每一个 system
// 段落，等于把整块 system 当保护段。
export const TRAE_SYSTEM_PROTECTED_MARKERS = [
  "workspace",
  "working directory",
  "workdir",
  "cwd",
  "project root",
  "project directory",
  "工作区",
  "工作目录",
  "项目根",
  "项目目录",
];

// 保护段本身的字符上限：保护段再多也不能把整块 system 预算吃光，
// 超过时同样按头尾保留裁剪（见 TRAE_SYSTEM_PROTECTED_TRIM_NOTE）。
export const TRAE_SYSTEM_PROTECTED_MAX_CHARS = 3000;

// 保护段超限被裁剪时写给模型的说明。
export const TRAE_SYSTEM_PROTECTED_TRIM_NOTE =
  "[... 10router trimmed the middle of an oversized workspace block to fit the system prompt budget ...]";

// 系统提示（宿主给的 system prompt）在 query 里的子预算。系统提示决定模型的
// 行为契约，优先于历史对话；超预算时头尾保留、中段裁掉。
export const TRAE_QUERY_SYSTEM_MAX_CHARS = 6000;
