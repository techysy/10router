/**
 * Usage Fetcher - Get usage data from provider APIs
 */

import { getGitHubUsage } from "./usage/github.js";
import { getGeminiUsage, getAntigravityUsage } from "./usage/google.js";
import { getClaudeUsage, consumeClaudeResetGrant } from "./usage/claude.js";
import { getCodexUsage, consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits } from "./usage/codex.js";

export { consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits, consumeClaudeResetGrant };
import { getKiroUsage } from "./usage/kiro.js";
import { getMiniMaxUsage } from "./usage/minimax.js";
import { getCodeBuddyCnUsage, getCodeBuddyIntlUsage } from "./usage/codebuddy-cn.js";
import { getGrokCliUsage } from "./usage/grok-cli.js";
import { getKimiUsage } from "./usage/kimi.js";
import { getDeepseekUsage } from "./usage/deepseek.js";
import { getMeooUsage } from "./usage/meoo.js";
import { getQwenWorkUsage } from "./usage/qwenwork.js";
import { getDeepaiUsage } from "./usage/deepai.js";
import { getLoomyUsage } from "./usage/loomy.js";
import { getDumateUsage } from "./usage/dumate.js";
import { getLingxiUsage } from "./usage/lingxi.js";
import { getOpencodeGoUsage } from "./usage/opencode-go.js";
import { getOpenCodeZenUsage } from "./usage/opencode-zen.js";
import { getXiaomiMimoUsage, getXiaomiTokenPlanUsage } from "./usage/xiaomi-mimo.js";
import { getStepfunUsage, STEPFUN_ACCOUNTS_HOSTS } from "./usage/stepfun.js";
import { resolveQoderCredentials } from "./qoderModels.js";
import {
  getIflowUsage,
  getOllamaUsage,
  getVercelAiGatewayUsage,
  getQoderUsage,
  getAlibabaTokenPlanUsage,
} from "./usage/misc.js";
import { getGlmUsage } from "./usage/glm.js";
import { getZcodeCnUsage } from "./usage/zcode-cn.js";
import { getCommandCodeUsage } from "./usage/commandcode.js";
import { getMiniMaxCodeUsage } from "./usage/minimax-code.js";
import { getCursorUsage } from "./usage/cursor.js";
import { getAutoclawUsage } from "./usage/autoclaw.js";
import { getClixadUsage } from "./usage/clixad.js";
import { getFreePiUsage } from "./usage/freepi.js";
import { getLobsterAIUsage } from "./usage/lobsterai.js";
import { getAtomCodeUsage } from "./usage/atomcode.js";
import { getPhanthyCodeUsage } from "./usage/phanthycode.js";
import { getTraeUsage } from "./usage/trae.js";
import { getQuworkUsage } from "./usage/quwork.js";
import { getXiaohuanxiongUsage } from "./usage/xiaohuanxiong.js";
import { extractEarliestPackageExpiry } from "./usage/expiryExtractor.js";

/**
 * Get usage data for a provider connection
 * @param {Object} connection - Provider connection with accessToken
 * @returns {Object} Usage data with quotas
 */
// provider → usage handler (ctx carries every arg each handler needs)
const USAGE_HANDLERS = {
  github: (c) => getGitHubUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  "gemini-cli": (c) => getGeminiUsage(c.accessToken, c.providerDataWithProjectId, c.proxyOptions),
  antigravity: (c) => getAntigravityUsage(c.accessToken, c.providerSpecificData, c.proxyOptions, { force: c.force }),
  claude: (c) => getClaudeUsage(c.accessToken, c.proxyOptions, { force: c.force }),
  codex: (c) => getCodexUsage(c.accessToken, c.proxyOptions),
  kiro: (c) => getKiroUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  qoder: async (c) => {
    // PAT (pt-...) connections must be exchanged to a job token before the
    // quota endpoint accepts them.
    const resolved = await resolveQoderCredentials(c, c.proxyOptions).catch(() => null);
    return getQoderUsage(resolved?.accessToken || c.accessToken, c.proxyOptions, "qoder", c.providerSpecificData);
  },
  "qoder-cn": async (c) => {
    const resolved = await resolveQoderCredentials(c, c.proxyOptions).catch(() => null);
    return getQoderUsage(resolved?.accessToken || c.accessToken, c.proxyOptions, "qoder-cn", c.providerSpecificData);
  },
  // QwenWork: plan + credit quota from the account-context endpoint,
  // read with the device token directly (no exchange layer).
  qwenwork: (c) => getQwenWorkUsage(c.accessToken, "qwenwork", c.proxyOptions),
  "qwenwork-cn": (c) => getQwenWorkUsage(c.accessToken, "qwenwork-cn", c.proxyOptions),
  iflow: (c) => getIflowUsage(c.accessToken),
  ollama: (c) => getOllamaUsage(c.apiKey, c.providerSpecificData, c.proxyOptions),
  // GLM 双认证：粘贴 apikey 或 OAuth 登录（coding-plan key 存在 accessToken 上）
  glm: (c) => getGlmUsage(c.apiKey || c.accessToken, c.provider, c.proxyOptions, c.providerSpecificData),
  "glm-cn": (c) => getGlmUsage(c.apiKey || c.accessToken, c.provider, c.proxyOptions, c.providerSpecificData),
  // ZCode 国内线：plan JWT 存 accessToken（OAuth 登录直发，无 apikey 形态）
  "zcode-cn": (c) => getZcodeCnUsage(c.accessToken, c.proxyOptions, c.providerSpecificData),
  minimax: (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions),
  "minimax-cn": (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions),
  "vercel-ai-gateway": (c) => getVercelAiGatewayUsage(c.apiKey, c.proxyOptions),
  "codebuddy-cn": (c) => getCodeBuddyCnUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  "codebuddy-intl": (c) => getCodeBuddyIntlUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  "grok-cli": (c) => getGrokCliUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  kimi: (c) => getKimiUsage(c.accessToken, c.apiKey, c.proxyOptions, c.providerSpecificData),
  deepseek: (c) => getDeepseekUsage(c.apiKey, c.proxyOptions),
  // DeepAI Code's Theos ledger sits on the same API host as inference and
  // reads with the connection's desktop account API key (Api-Key header).
  deepai: (c) => getDeepaiUsage(c.apiKey, c.proxyOptions),
  // Meoo's points ledger sits on the control plane: OAuth access token
  // first, stored control key (psd.meooControlKey) as the fallback inside
  // the handler — the project AK in c.apiKey cannot read it.
  meoo: (c) => getMeooUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  loomy: (c) => getLoomyUsage(c.apiKey, c.proxyOptions),
  // DuMate 的配额在百度控制台（console.bce.baidu.com），凭据是连接上的 Cookie。
  // 会话失效时 handler 内部复用 tokenFor() 做纯 HTTP 静默续期，续期后的 Cookie
  // 经 onRenewed 回到调用方持久化（与聊天链路同一套通行证保活）。
  dumate: (c) =>
    getDumateUsage({
      apiKey: c.apiKey,
      proxyOptions: c.proxyOptions,
      onRenewed: c.onRenewed,
    }),
  // 灵犀的智点账本在 lingxi.kdocs.cn（公开 API，无签名），凭据是连接上的 WPS
  // Cookie 罐（自捕获/CD 同步同一形状）。到期桶见 usage/lingxi.js。
  // apiKey || accessToken：#129 之前 CD transfer 同步的存量行把 Cookie 罐落在
  // accessToken（oauth 形态），与 executor 的读取口径保持一致。
  lingxi: (c) => getLingxiUsage({ apiKey: c.apiKey || c.accessToken, proxyOptions: c.proxyOptions }),
  "opencode-go": (c) => getOpencodeGoUsage(c.apiKey, c.proxyOptions),
  "opencode-zen": (c) => getOpenCodeZenUsage(c.apiKey, c.proxyOptions),
  // The cloud card bills through the plan / API at formal rates and owns NO
  // Desktop surface, so it reports no quota at all: no session read (that is how
  // it advertised a "Desktop session" it never had) and no key probe (whose 401
  // fallback printed a weekly-quota notice it also does not own). The handler
  // short-circuits to an empty result on this flag.
  "xiaomi-mimo": (c) =>
    getXiaomiMimoUsage(c.accessToken, c.providerSpecificData, c.proxyOptions, { allowMachineSession: false }),
  // The Desktop card, split out of xiaomi-mimo. It reads the SAME weekly allowance
  // through the account session — and its connection is the one that actually
  // carries mimoPassToken. Without this entry the card fell through to "Usage API
  // not implemented for mimo-desktop" and showed no quota at all, while the cloud
  // card showed one. Missed when the three-card split added the id.
  // Machine-session fallback stays enabled: a Desktop row with no stored passToken
  // reads the running Desktop's own cookie store, exactly like the executor does.
  "mimo-desktop": (c) => getXiaomiMimoUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  // Token Plan keys (tp-) live on a cluster with no quota endpoint at all — the
  // handler exists so the row can explain that instead of falling through to
  // "Usage API not implemented for xiaomi-tokenplan".
  "xiaomi-tokenplan": (c) => getXiaomiTokenPlanUsage(c.apiKey, c.providerSpecificData, c.proxyOptions),
  stepfun: (c) => getStepfunUsage(c.apiKey, c.proxyOptions, STEPFUN_ACCOUNTS_HOSTS.stepfun),
  "stepfun-cn": (c) => getStepfunUsage(c.apiKey, c.proxyOptions, STEPFUN_ACCOUNTS_HOSTS["stepfun-cn"]),
  commandcode: (c) => getCommandCodeUsage(c.apiKey, c.proxyOptions),
  "minimax-code": (c) => getMiniMaxCodeUsage(c.accessToken, "minimax-code", c.proxyOptions, c.providerSpecificData),
  "minimax-code-global": (c) => getMiniMaxCodeUsage(c.accessToken, "minimax-code-global", c.proxyOptions, c.providerSpecificData),
  // Alibaba Token Plan（credit 订阅 key）：没有任何公开额度接口，handler 只返回
  // 一条指向百炼控制台的说明，避免漏成 "Usage API not implemented"（见 misc.js）。
  "alitp-intl": (c) => getAlibabaTokenPlanUsage("alitp-intl"),
  "alitp-cn": (c) => getAlibabaTokenPlanUsage("alitp-cn"),
  cursor: (c) => getCursorUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  // Trae 国内站：权益包（ug 签到发的 150 分/7 天包逐包归并）+ 套餐名。
  // trae-cn 条目直接命中；trae 条目（国际站为主）只有 psd.site=cn 的存量连接
  // 才有国内产品面。intl 线的 Dollar Usage（$1/月 Free 额度）实测不在 agent 线
  // ——api.trae.ai 的 pay 端点 404（TLB 网关层不存在），数据只在官网 dashboard
  // 前端（网页会话线，未考古）。intl 连接给指路文案而不是空 "not implemented"。
  "trae-cn": (c) => getTraeUsage(c.accessToken, c.proxyOptions),
  quwork: (c) => getQuworkUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  // AutoClaw（智谱澳龙）积分钱包 + 每日签到状态；域按 token 的 JWT source_id 走。
  autoclaw: (c) => getAutoclawUsage("autoclaw", c, c.proxyOptions),
  "autoclaw-cn": (c) => getAutoclawUsage("autoclaw-cn", c, c.proxyOptions),
  // Clixad：网关钱包 /v1/wallet 的 free_tier（每日额度 + 剩余）。
  clixad: (c) => getClixadUsage(c.accessToken, c.proxyOptions),
  // FreePi：/me 的每日 credits（allowance/remaining）+ refill_at 刷新时间。
  freepi: (c) => getFreePiUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  // LobsterAI（有道龙虾）：/api/user/quota 的积分（免费 300 分带到期日 / 月度 / 团队）。
  lobsterai: (c) => getLobsterAIUsage(c.accessToken, c.proxyOptions),
  // AtomCode：CodingPlan status-v2 的滚动请求窗口（5h）+ 套餐到期日。
  atomcode: (c) => getAtomCodeUsage(c.accessToken, c.proxyOptions),
  // PhanthyCode: quota read needs the full connection (device psd for
  // signed requests), so the whole record rides as the third argument.
  phanthycode: (c) => getPhanthyCodeUsage(c.accessToken, c.proxyOptions, c.connection),
  // 小浣熊：积分任务制（无签到/claim 端点），balance+tasks 两接口拼配额行。
  xiaohuanxiong: (c) => getXiaohuanxiongUsage(c.accessToken, c.proxyOptions),
  trae: (c) =>
    String(c.providerSpecificData?.site || "").toLowerCase() === "cn"
      ? getTraeUsage(c.accessToken, c.proxyOptions)
      : {
          message:
            "Trae 国际线的 Dollar Usage（$1/月 Free 额度）暂无 API 口径：数据只在 trae.ai 官网 dashboard 的 Usage 页（pay 端点在国际网关上不存在）。额度可在官网 Usage 页查看，消耗不影响路由。",
        },
};

export async function getUsageForProvider(connection, proxyOptions = null, options = {}) {
  const { provider, accessToken, apiKey, providerSpecificData, projectId } = connection;
  const providerDataWithProjectId = {
    ...(providerSpecificData || {}),
    ...(projectId ? { projectId } : {}),
  };

  const handler = USAGE_HANDLERS[provider];
  if (!handler) return { message: `Usage API not implemented for ${provider}` };
  return await handler({
    provider,
    accessToken,
    apiKey,
    providerSpecificData,
    providerDataWithProjectId,
    proxyOptions,
    force: options.force === true,
    // Cookie 型 provider 的静默续期可能轮换凭据（dumate）：连接 id 与写回回调
    // 由调用方提供，缺省时 handler 只读不写，功能不受影响。
    connectionId: connection.id,
    onRenewed: options.onRenewed,
    // Full record for handlers that need more than the flattened ctx
    // (phanthycode device-signed quota reads).
    connection,
  });
}

export { extractEarliestPackageExpiry };
