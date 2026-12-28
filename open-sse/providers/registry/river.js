// River AI（river.ai / console.river.ai）开放平台。按量计费渠道：控制台 Billing
// 现金 + 赠送余额（$25 免费额度），余额卡由 CreditDaddy 网页会话线推送
// （external-quota display-only，source: river-{userId}）——本注册表只管推理路由，
// 不做额度查询（console API 只认 WorkOS 会话，rv_ key 看不到余额）。
//
// 文档 https://docs.river.ai/guides/inference-models.md + 实时价目
// https://console.river.ai/api/public/pricing（2026-12-28 同步）：
// base https://api.river.ai/v1，Bearer rv_ API key（console.river.ai/keys 创建）。
// dual-endpoint：Chat Completions 与 Responses 双活；OpenAI SDK 直连。
// 公共推理端点共 10 个模型（注：pricing 接口中的 Qwen/Qwen4-35B-A3B-FP8 在
// docs/guides/models.md 明示仅限训练/RL 采样，不开放公共 Chat/Responses 端点，故不录入）：
//   - deepseek-ai/DeepSeek-V4.1-Flash：1,048,576 / 393,216，$0.12 / $0.48（缓存 $0.0024）
//   - deepseek-ai/DeepSeek-V4.1-Flash-1017：1,048,576 / 393,216，$0.12 / $0.48（缓存 $0.0024）
//   - deepseek-ai/DeepSeek-V4.1-Flash-1214：1,048,576 / 393,216，$0.12 / $0.48（缓存 $0.0024）
//   - zai-org/GLM-5.3-Flash：1,048,576 / 131,072，$0.12 / $0.40（缓存 $0.024）
//   - GLM-5.3（纯文本）：1,048,576 / 131,072，$1.12 / $3.52（缓存 $0.13）
//   - zai-org/GLM-5.4：262,144 / 131,072，$1.12 / $3.52（缓存 $0.208）
//   - moonshotai/Kimi-K3.1-Pro：1,048,576 / 1,048,575，$2.00 / $10.00（缓存 $0.20）
//   - moonshotai/Kimi-K3：1,048,576 / 1,048,575，$3.00 / $15.00（缓存 $0.30）
//   - nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4：1,048,576 / 1,048,575，$0.15 / $0.45（缓存 $0.02）
//   - Qwen/Qwen3.8-27B-FP8：262,144 / 262,143，$0.10 / $2.00（缓存 $0.02）
// 推理 token 计入输出预算与计费；models[0] 保持已验证的 DeepSeek-V4.1-Flash。
export default {
  id: "river",
  priority: 68,
  alias: "river",
  aliases: ["rv"],
  display: {
    name: "River AI",
    icon: "bolt",
    color: "#2563EB",
    textIcon: "RV",
    website: "https://river.ai",
    notice: {
      apiKeyUrl: "https://console.river.ai/keys",
    },
  },
  category: "apikey",
  transport: {
    baseUrl: "https://api.river.ai/v1/chat/completions",
    validateUrl: "https://api.river.ai/v1/models",
  },
  // Multi-endpoint: pick the transport matching client sourceFormat to skip translation.
  transports: [
    {
      format: "openai",
      baseUrl: "https://api.river.ai/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "responses",
      baseUrl: "https://api.river.ai/v1/responses",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
  ],
  models: [
    // models[0] 保持已验证的 DeepSeek-V4.1-Flash；其余按官方 inference-models.md 顺序对齐。
    { id: "deepseek-ai/DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash", contextWindow: 1048576, maxOutput: 393216 },
    { id: "zai-org/GLM-5.3-Flash", name: "GLM 5.3 Flash", contextWindow: 1048576, maxOutput: 131072 },
    { id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", name: "DeepSeek V4.1 Flash 1017", contextWindow: 1048576, maxOutput: 393216 },
    { id: "deepseek-ai/DeepSeek-V4.1-Flash-1214", name: "DeepSeek V4.1 Flash 1214", contextWindow: 1048576, maxOutput: 393216 },
    { id: "moonshotai/Kimi-K3.1-Pro", name: "Kimi K3.1 Pro", contextWindow: 1048576, maxOutput: 1048575 },
    { id: "moonshotai/Kimi-K3", name: "Kimi K3", contextWindow: 1048576, maxOutput: 1048575 },
    { id: "nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4", name: "Nemotron 3.5 Super VL 120B", contextWindow: 1048576, maxOutput: 1048575 },
    { id: "Qwen/Qwen3.8-27B-FP8", name: "Qwen3.8 27B FP8", contextWindow: 262144, maxOutput: 262143 },
    { id: "GLM-5.3", name: "GLM 5.3", contextWindow: 1048576, maxOutput: 131072 },
    { id: "zai-org/GLM-5.4", name: "GLM 5.4", contextWindow: 262144, maxOutput: 131072 },
  ],
  // usage 卡 = 读 CreditDaddy 推送的本地余额快照（同名认领；rv_ key 本身查不到余额，
  // console 余额只认 WorkOS 会话）。未认领时卡面给改名指路文案，不再报 "not implemented"。
  features: {
    usage: true,
    usageApikey: true,
  },
};
