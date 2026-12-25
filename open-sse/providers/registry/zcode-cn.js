// ZCode 国内线（zcode.z.ai，Start Plan / 活动额度，不经 CreditDaddy）。
// OAuth = ZCode CLI 轮询流程的 zai_cn 分支（同 glm.js 的协议，provider "zai_cn"）：
//   1) POST /api/v1/oauth/cli/init  {"provider":"zai_cn"} → authorize_url(zchat.z.ai 授权页，
//      +86 验证码/密码/微信扫码都在官方页内) + pollToken
//   2) GET /api/v1/oauth/cli/poll/<flow_id> → status:"ready"
// zai_cn 线只发 plan JWT（204 字符 HS256，claims user_id/token_version/sub/iat，无 exp），
// 不发 oauth access/refresh 对——连接 accessToken = plan JWT，无 refresh，被吊销就重登
// （比 glm 国际线还少一步换 key 链）。2026-11-29 真实登录实测闭环（T-209）。
//
// 补全直连 POST /api/v1/zcode-plan/anthropic/v1/messages（Anthropic 形态，Bearer plan JWT，
// 零验证码参数——上游 captcha.skip_model_request:true）。指纹硬墙：
//   - 2026-11-29：UA 必须含 "ZCode/" 子串，否则 405/3012。
//   - 2026-12-25 实证（GLM-5.4 生效后）：zcode-plan 对 GLM-5.4 启用双重硬校验：
//     1) User-Agent 版本号 >= 4.1.0（ZCode/unknown → 405/3012；<=4.0.99 → 200 空信封软拒）；
//        仅传 User-Agent 即可过校验，无需 X-ZCode-App-Version。
//     2) system[0..1] 必须精确匹配新版 ZCode 4.2.1 双段提示词前缀（由 DefaultExecutor 幂等注入，
//        详见 open-sse/shared/zcode/systemPrefix.js）；用户原 system 保留在后仍生效。
import { CLAUDE_API_HEADERS } from "../shared.js";
import { ZCODE_USER_AGENT } from "../../shared/zcode/systemPrefix.js";

export default {
  id: "zcode-cn",
  priority: 55,
  alias: "zcode-cn",
  uiAlias: "zcode-cn",
  display: {
    name: "ZCode CN",
    icon: "smart_toy",
    color: "#0EA5E9",
    textIcon: "ZC",
    website: "https://zcode.z.ai",
  },
  category: "oauth",
  authType: "oauth",
  hasOAuth: true,
  authModes: ["oauth"],
  oauth: {
    providerId: "zai_cn",
    cliInitUrl: "https://zcode.z.ai/api/v1/oauth/cli/init",
    cliPollUrl: "https://zcode.z.ai/api/v1/oauth/cli/poll",
    planBaseUrl: "https://zcode.z.ai/api/v1/zcode-plan",
  },
  transport: {
    baseUrl: "https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages",
    format: "claude",
    headers: { ...CLAUDE_API_HEADERS, "User-Agent": ZCODE_USER_AGENT },
    auth: { combined: true, header: "Authorization", scheme: "bearer" },
    usage: {
      url: "https://zcode.z.ai/api/v1/zcode-plan/billing/current",
    },
  },
  models: [
    // Start Plan 模型面 = 官方 CLI builtin:zai-start-plan 目录（2026-11-29 本机
    // config.json + billing entitlements capabilities 双源一致）：GLM-5.3（纯文本）
    // + GLM-5.3-Flash（text/image/video）。能力走 canonical 行（glm-5.3 /
    // glm-5.3-flash / glm-5.4），1M 窗口 / vision 同 glm 家族。
    // 实测（2026-11-30 NAS 凭据复测）：glm-5.3-flash 出字 200；glm-5.4 回
    // {"code":1005,"msg":"exceed quota limit"}＝模型存在但 Start Plan 权益外
    // （更高订阅档可用，用户口径「万一有订阅用户呢」）；glm-5.4-flash 回 3006
    // "model not allowed"＝上游不认这个 id，不编造变体。权益外行不挡登记——
    // 官方 CLI 也全量登记。
    // 2026-12-25 活动补记（ZCODE WEEKEND BUILD 截图）：GLM-5.4 赠送 1亿 Tokens，
    // 2026-12-25 23:00 生效至 2026-12-28 09:00（+08:00），生效后切 Start Plan 可用。
    // ⚠️ 登记时未到生效时间，未现网复核 23:00 后的真实出字；zcode-cn 为逐包 token
    // 池供应商（无积分倍率体系），不设虚假 rateMultiplier: 0，仅以 promoFree* 留档。
    { id: "glm-5.3", name: "GLM 5.3" },
    { id: "glm-5.4", name: "GLM 5.4", promoFreeUntil: "2026-12-28T09:00:00+08:00", promoFreeNote: "ZCODE WEEKEND BUILD 1亿 Tokens（2026-12-25 23:00 生效至 2026-12-28 09:00，Start Plan）" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash (Vision)" },
  ],
  features: {
    usage: true,
  },
};
