// 从请求的结构化特征推断优化策略分组；只读取工具/响应格式等字段，不收集提示词正文。
export function getOptimizerRequestCapability(requiredCapabilities, body) {
  // 多模态输入优先于任务类型，确保视觉请求不会误落到纯代码规则。
  const modalities = requiredCapabilities instanceof Set ? [...requiredCapabilities] : Array.isArray(requiredCapabilities) ? requiredCapabilities : [];
  // 图片理解。
  if (modalities.includes("vision")) return "vision";
  // PDF 和音频输入分别分组。
  if (modalities.includes("pdf")) return "pdf";
  if (modalities.includes("audioInput")) return "audioInput";
  if (modalities.includes("videoInput")) return "videoInput";
  // 工具调用是明确的结构化能力需求。
  if (Array.isArray(body?.tools) && body.tools.length > 0) return "tool";
  // JSON Schema 响应格式归入结构化输出。
  if (body?.response_format?.type === "json_schema" || body?.text?.format?.type === "json_schema") return "structured";
  // 没有可靠信号时使用通用文本，不根据提示词内容猜测“代码”。
  return "text";
}
