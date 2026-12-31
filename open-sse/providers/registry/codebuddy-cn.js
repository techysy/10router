export default {
  id: "codebuddy-cn",
  // Short model prefix (cbcn/glm-5.2). "cbcn" = CodeBuddy CN; reserve "cbai"
  // for a future codebuddy-ai (intl) provider. The full id still resolves.
  alias: "cbcn",
  uiAlias: "cbcn",
  hidden: false,
  priority: 90,
  display: {
    name: "CodeBuddy CN",
    icon: "smart_toy",
    color: "#006EFF",
    website: "https://copilot.tencent.com",
    notice: {
      signupUrl: "https://copilot.tencent.com",
      // 网页版 = 在线 agent 页面(WorkBuddy 工作台);积分/用量控制台仍在
      // signupUrl(copilot.tencent.com)——provider 页右上角按钮指向 webUrl,
      // 替代默认的 "Get API Key"(该渠道的密钥本来就不走自动认证引导)。
      webUrl: "https://www.workbuddy.cn/app",
    },
  },
  category: "oauth",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  transport: {
    baseUrl: "https://copilot.tencent.com/v2/chat/completions",
    forceStream: true,
    // CodeBuddy is a unified OpenAI-compatible gateway: every model (GLM, Kimi,
    // MiniMax, DeepSeek, Hunyuan) takes reasoning via OpenAI-style reasoning_effort,
    // not its vendor-native thinking shape. Force the openai thinking format.
    thinkingFormat: "openai",
    // The executor reads reasoning_effort "auto" itself (DeepSeek: auto → high,
    // see executors/codebuddy-cn.js), so it must survive applyThinking.
    autoEffortPassthrough: true,
    quirks: {
      // Root-level tool `parameters` must be a concrete type:"object"; the
      // upstream answers 400 {code:11129 "invalid function call parameters"}
      // for a root anyOf/oneOf/allOf/$ref/type-array/missing-type. chatCore
      // downgrades tool schemas for providers declaring this quirk. See
      // translator/concerns/toolCall.js and issue #27.
      sanitizeToolSchema: true,
    },
    headers: {
      // 2026-12-21 对齐官方 CLI 2.191.3（npm @tencent-ai/codebuddy-code 2.191.3，
      // 2026-12-15 发布；与 2.190.0 包实核）：productName 仍为 CodeBuddy，
      // buildUserAgent 模板仍是 `${platform}/${platformVersion} ${productName}/${productVersion}`，
      // X-IDE/X-Client/X-Product-Version 三头默认值不变。纯版本平移 2.190.0 → 2.191.3。
      // 2.190.0 新增 X-Channel-Type 头（仅 telemetry 带 channel 时发），我们不发。
      "User-Agent": "CLI/2.191.3 CodeBuddy/2.191.3",
      "X-Product": "SaaS",
      "X-IDE-Type": "CLI",
      "X-IDE-Name": "CLI",
      "X-IDE-Version": "2.191.3",
      "X-Client-Version": "2.191.3",
      "X-Product-Version": "2.191.3",
      "x-requested-with": "XMLHttpRequest",
      "x-codebuddy-request": "1",
    },
    auth: {
      combined: true,
      header: "Authorization",
      scheme: "bearer",
    },
    // Quota endpoint differs from the chat gateway: POST returns nested Tencent
    // billing payload (data.Response.Data.Accounts[]). See services/usage/codebuddy-cn.js.
    usage: {
      url: "https://copilot.tencent.com/v2/billing/meter/get-user-resource",
    },
  },
  // Catalog mirrors the model/credit list published on copilot.tencent.com.
  // Models the server no longer lists are removed even when the chat endpoint
  // still answers them — the published list is the contract. Drop log:
  // glm-5.0 / glm-4.7 and hy4-preview-x (endpoint returns 11102 "model service
  // info not found", see docs/zh-CN/codebuddy-cn-error-codes.md), plus
  // glm-5.0-turbo / minimax-m2.7 / kimi-k2.5 / hy3-preview / deepseek-v3-2-volc
  // (absent from the server list, though still answering 200), hy3-x (paid
  // tier, not used here), kimi-k3-1 (spurious duplicate slot — the server lists
  // only kimi-k3) and deepseek-v4-flash (superseded by deepseek-v4.1-flash).
  // "-x" suffix = paid tier of the same model (free id rides the promo quota).
  // rateMultiplier = credit cost multiplier published on the CN credit page
  // (0 = rides the free quota). CN and intl share one credit system, so models
  // present on both carry identical multipliers. Rendered as a badge by ModelRow.
  // 2026-11-05 全量对齐 CN 客户端模型清单（用户提供截图，即完整列表）：
  // 旧一代模型一律移除，只保留下面这张表。倍率取客户端「消耗速度」一栏。
  // 标签含义：
  //   · 限时免费 —— promoFreeUntil（带原价，到期自动回落）
  //   · 夜间折扣 —— nightFree 时段
  //   · 错峰使用 —— 工作日高峰原价 / 非高峰折扣
  //   · 订阅优先 —— subPriority
  // 2026-12-09（第六版，用户三张截图拼全）：新增 MiniMax-M4（0.35x、无徽章）；
  // GLM-5.4 首次带「订阅优先」；Hy4 flash 限免窗口续到 12-31（CN 卡面仍亮
  // 「限时免费」0.00x，截止日按国际版 tooltip「Nov 16-Dec 31」取同款窗口）；
  // Step-5 卡面不再带 -Preview 后缀（id 未变，仍未经现网复核）。
  // 2026-12-22（第七版，用户三张 WorkBuddy **国内版**客户端截图）：CN 卡面本轮
  // 逐项核对，除下述两处新增外，倍率与徽章均与本表现值一致（Hy4 0.29 / Hy4 flash
  // 限时免费 0.00 / DeepSeek-V4.1-Flash 0.11 / MiniMax-M4 0.35 / GLM-5.4·5.3·5.3-Flash
  // 订阅优先 / GLM-5.2 夜间折扣 / Space-Bunny 0.08 / MiniMax-M3.1-Flash 0.08 /
  // Kimi-K3.1-Pro 订阅优先 0.97 / Kimi-K3 1.62 / Kimi-K2.8-Preview 订阅优先 0.77 /
  // DeepSeek-V4-Pro 夜间折扣 0.51 / Step-5 0.33 / Xiaomi MiMo-V2.6-Pro 0.13）：
  //   · 新增 MiniMax-M4-Highspeed（0.7x、无徽章）：id 按同族写法记
  //     `minimax-m4-highspeed`（⚠️ 未经现网复核——卡面只给显示名）；能力落
  //     capabilities 的 `*minimax-m4*` 家族（1M / 262144 / vision+video）。
  //   · 新增 Qwen4-Max（0.53x、无徽章）：id `qwen4-max`（⚠️ 未经现网复核）；
  //     能力落 `*qwen*max*` 通配族（1M / 65536 / vision）。
  // 2026-12-23（第八版，用户一张 WorkBuddy **国内版**客户端截图 + 本机现网实拉）：
  // CN 卡面新增 **Kimi-K3.2-Flash**（0.10x、无徽章），详情卡写「Kimi 首个 Flash
  // 模型，主打速度、成本与性能的平衡，面向日常高频任务和低延迟场景」，卡片给出
  // **消耗速度 0.10x 倍率 / 思考强度 高 / 上下文窗口 1M**。
  // 现网实拉复核（NAS 真实凭据走 /v2/chat/completions）：id `kimi-k3.2-flash` 在
  // 五个号上**全部 200 出字**；`kimi-k3.2` / `kimi-k3-2-flash` / `Kimi-K3.2-Flash`
  // （大写）/ `kimi-k3.2-pro` / `kimi-k3.2-flash-highspeed` 一律 11102
  // 「model service info not found」——所以正确拼写只有小写连字符的
  // `kimi-k3.2-flash` 一种，且**没有 Pro / Highspeed 变体**。
  // ⚠️ 0.10x 是 **CodeBuddy 积分卡面倍率**，不是 token 单价——token 官方价另见
  // open-sse/providers/pricing.js 的 kimi-k3.2-flash 行（$0.30/$1.20 每 MTok）。
  // 官方 API 平台尚未开放该模型（platform.moonshot.ai 文档：contact sales）。
  // 2026-12-24（第九版，用户三张 WorkBuddy 客户端截图）：CN 卡面 Hy4 flash 已
  // 升级为 **Hy4.1 flash**（new + 限时免费 0.00x），卡片文案「更轻量、更高效的
  // 日常主力模型。适合日常办公等高频、规模化场景」，限免窗口「12月1日–1月31日，
  // 每日赠送免费额度，订阅用户享更高配额。」。用户确认上游已将 hy4flash 自动
  // 路由至 4.1（CN 与国际同步）；无凭据核查 @tencent-ai/codebuddy-code@2.191.6
  // （2026-12-23 最新稳定版）：product*.json 未列 hy4-flash / hy4.1-flash（仅
  // 含 hy4），dist/codebuddy.js 的 selectHy4Flash 查找运行时 id `"hy4flash"`
  // （无连字符），包内无 hy4.1 字样。为兼容存量调用方（如 cbcn/hy4-flash），
  // **保留 id `hy4-flash`** 原位升级显示名与限免窗（不新增未核实的 hy4.1-flash
  // 目录行，也不改 models[0]）；capabilities / pricing 同步补齐 hy4flash 与
  // hy4.1-flash 以覆盖透传调用。⚠️ 未经现网复核。
  // 2026-12-31（第十版，用户三张 WorkBuddy **国内版**客户端截图）：
  //   · **GLM-5.3-Flash** 新增限时免费窗（0.00x，「12月31日–1月14日，每日赠送
  //     免费额度，订阅用户享更高配额。」）；浮窗文案「原生多模态模型，擅长视觉
  //     理解与专业任务」，上下文窗口 UI 默认档显示 `300K >`（可切换档位，非上限，
  //     capabilities 仍保留服务端 product-config 的 1M）。保留原价 0.08x，
  //     窗口结束（2027-01-15T00:00:00+08:00）后自动回落。
  //     2026-12-31 补图确认：`glm-5.3-flash` 已取消「订阅优先」（移除 `subPriority`）；
  //     下拉列表下半部分其余 9 项全量复核一致（MiniMax-M4-Highspeed 0.7x /
  //     GLM-5.4 订阅优先 0.69x / GLM-5.3 订阅优先 0.69x / GLM-5.2 夜间折扣 0.79x /
  //     Space-Bunny 0.08x / MiniMax-M3.1-Flash 0.08x / Kimi-K3.1-Pro 订阅优先 0.97x /
  //     Kimi-K3 1.62x / Kimi-K2.8-Preview 订阅优先 0.77x）。
  //   · **DeepSeek-V4.1-Flash** 新增限时免费窗（0.00x，同窗「12月31日–1月14日，
  //     每日赠送免费额度，订阅用户享更高配额。」）；浮窗文案「已更新至
  //     V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态」，上下文 `1M >`。
  //     保留原价 0.11x 与工作日高峰/非高峰 `discountNote`，到期自动回落。
  //   · **Hy4.1 flash** 补图复核仍为「new + 限时免费 + 0.00x」，活动期维持
  //     「12月1日–1月31日，每日赠送免费额度，订阅用户享更高配额。」不变。
  //   · 其余可见项倍率一致：预设快速 0.15x / 均衡 0.50x / 极致 1.00x；Hy4 0.29x、
  //     Kimi-K3.2-Flash 0.10x、MiniMax-M4 0.35x。
  models: [
    { id: "auto", name: "Auto" },
    // ⚠️ 命名口径：客户端卡片上的「300K / 1M / 960K」（上下文窗口档位）与 High /
    // Max / Medium（思考档位展示）是**卡片 UI 的一部分，不是模型名**——name 只抄
    // 型号本体（如 Hy4、GLM-5.3）。11-05 对齐时曾把整串文案抄进 name（
    // "GLM-5.3 300K High"），连 /v1/models 的显示名都带上 300K，已纠正。
    // Hy4：客户端卡片「Hy4 300K High」+ 红色 `new` 标签（标签也不是名字的一部分）。
    // 用**正式 id `hy4`**而不是过渡期的 `hy4-preview`：预览版仍在应答，但注册表
    // 只跟随客户端的当前型号（2026-11-05 现网探测两者均 200，取新版）。
    // 客户端已不再显示 23:00–08:00 夜间免费，故不再带 nightFree。
    // 2026-11-18 用户纠正：Hy4 与 Hy4 flash 是两个独立模型，**限免只属于
    // hy4-flash**（0.00x）；Hy4 是正常计费（0.29x），此前误挂 promoFreeUntil
    // 会让徽章亮「限时免费」。
    { id: "hy4", name: "Hy4", rateMultiplier: 0.29 },
    // Hy4 flash（客户端 2026-11-16 正式发布，「Agent 任务又快又省！限时免费体验」
    // banner）：日常主力档，卡片 960K 上下文（与 hy4 的 300K 档不同窗）+ 限免
    // 0.00x（同 11-16 至 11-30 每日赠送口径）。id 按命名惯例 hy4-flash 推断——
    // 与 intl 侧同日同款，⚠️ 现网 200/11102 待凭据恢复后复核。原价未知（限免期
    // 内卡面 0.00x），rateMultiplier 暂记 0 交 promoFree 表达免费窗（与 intl
    // hy4-preview 同型）；窗口结束前需现网复核回填原价。
    // 2026-12-09：限免窗口续期到 12-31（卡面仍 0.00x +「限时免费」）。CN 截图未截到
    // 截止日文案，按国际版同日同款 tooltip「Nov 16-Dec 31」取同窗；到期后需回填原价。
    // 2026-12-22：CN 卡面 tooltip 截到「12月1日-12月31日，每日赠送免费额度，订阅用户
    // 享更高配额」——窗口起点由 11-16 前移到 12-01（终点仍 12-31），note 按新文案改写。
    // 2026-12-24：客户端升级显示为「Hy4.1 flash」（new + 限时免费 0.00x），限免窗口
    // 延至 1月31日（「12月1日–1月31日，每日赠送免费额度，订阅用户享更高配额。」）。
    // 用户确认上游 hy4flash 已自动路由至 4.1；保留 `hy4-flash` id 兼容存量调用方
    // （未现网复核新 ID）。promoFreeUntil 取次日零点 2027-02-01T00:00:00+08:00。
    // 2026-12-31：用户补图复核浮窗，活动期与文案不变（维持 12月1日–1月31日）。
    { id: "hy4-flash", name: "Hy4.1 flash", rateMultiplier: 0, promoFreeUntil: "2027-02-01T00:00:00+08:00", promoFreeNote: "12月1日–1月31日，每日赠送免费额度，订阅用户享更高配额" },
    // Hy3：卡片文案「7月6日-11月15日，每日赠送免费额度」——是**每日赠送额度**，
    // 用完后按 0.05x 计费，不是整段免费。故带 promoFreeUntil 让 badge 在窗口内
    // 显示 free，同时保留 0.05x 作为原价；promoFreeNote 把「每日赠送」这层
    // 额度口径带到悬停提示里，避免被读成整段无限免费。
    // 2026-11-16 下架：客户端第四版模型选择器不再列出 Hy3（intl 侧同日同口径
    // 撤行）。「没有的就下掉」——客户端清单是目录权威来源。
    // Space-Bunny：官方应用（WorkBuddy 工作台）上架的"匿名大模型"，原生多模态
    // 输入、1M 上下文、编码向。0.03x 是首周折扣，2026-10-08 积分页回填正式价 0.08。
    { id: "space-bunny", name: "Space-Bunny", rateMultiplier: 0.08 },
    // GLM 三档：客户端 2026-11-05 倍率 5.3 / 5.3-Flash / 5.2 = 0.69 / 0.08 / 0.79。
    // 5.3 与 5.3-Flash 带「订阅优先」；5.2 的「夜间折扣」是**立减**不是免费
    // （nightFree 徽章会亮 free，夸大），故用 discountNote 说明。
    { id: "glm-5.3", name: "GLM-5.3", rateMultiplier: 0.69, subPriority: true },
    // 2026-12-31 第十版截图：限免「12月31日–1月14日，每日赠送免费额度，订阅用户享
    // 更高配额。」（0.00x，文案「原生多模态模型，擅长视觉理解与专业任务」）。
    // 保留原价 0.08，promoFreeUntil 取次日零点 2027-01-15T00:00:00+08:00
    // 覆盖至 1月14日 全天，到期自动回落；浮窗「300K >」为客户端默认档位，不改能力表 1M。
    // 2026-12-31 补充反馈：已取消「订阅优先」标签，移除 subPriority。
    { id: "glm-5.3-flash", name: "GLM-5.3-Flash", rateMultiplier: 0.08, promoFreeUntil: "2027-01-15T00:00:00+08:00", promoFreeNote: "12月31日–1月14日，每日赠送免费额度，订阅用户享更高配额" },
    { id: "glm-5.2", name: "GLM-5.2", rateMultiplier: 0.79, discountNote: "每晚 23:00—次日 8:00 积分限时立减，非高峰错峰更省" },
    // GLM-5.4（客户端 2026-11-25 第五版清单新上）：0.69x。2026-12-09 第六版起卡面
    // **带**「订阅优先」（此前只有倍率、无徽章）。能力走 canonical
    // glm-5.4 行（1M/131072、全模态，zai 形状——provider 未声明 thinkingFormat
    // 覆盖时由 capability 行给出 zai；本 provider 的 transport 写死 openai，
    // resolveFormat 让 transport 覆盖 capability，与 CN 网关 openai 形状一致）。
    { id: "glm-5.4", name: "GLM-5.4", rateMultiplier: 0.69, subPriority: true },
    { id: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash", rateMultiplier: 0.08 },
    // MiniMax-M4（2026-12-09 第六版新上）：卡面 0.35x、无徽章。id 按同族小写惯例
    // 记 `minimax-m4`（⚠️ 未经现网复核——无凭据；卡面只给显示名）。能力走 canonical
    // MiniMax-M4 行（1M/262144、图片+视频、minimax 思考形状被本 provider 的 openai
    // transport 覆盖）；CN 网关 product-config 的窗口未取到，待凭据恢复后校准。
    { id: "minimax-m4", name: "MiniMax-M4", rateMultiplier: 0.35 },
    // MiniMax-M4-Highspeed（2026-12-22 第七版 CN 卡面新见）：0.7x、无徽章。
    // id 按同族小写惯例记 `minimax-m4-highspeed`（⚠️ 未经现网复核——卡面只给显示名；
    // 官方文档口径的型号写法是 `MiniMax-M4-Highspeed`，两者大小写不同，命中
    // capabilities 的 `*minimax-m4*` 家族通配（1M / 262144 / vision+video）。
    { id: "minimax-m4-highspeed", name: "MiniMax-M4-Highspeed", rateMultiplier: 0.7 },
    // Qwen4-Max（2026-12-22 第七版 CN 卡面新见）：0.53x、无徽章。id 记 `qwen4-max`
    // （⚠️ 未经现网复核）；能力落 capabilities 的 `*qwen*max*` 通配族
    // （1M / 65536 / vision）。
    { id: "qwen4-max", name: "Qwen4-Max", rateMultiplier: 0.53 },
    // 2026-10-08 现网探测：hy5-preview / glm-5.4 / kimi-k2.7-code / muse-spark-1.3
    // 回 11102。minimax-m2.7 当日曾按「返回 200 且回显自身 id」短窗收录，
    // 2026-10-10 撤下——从不在服务端公布列表、倍率从未公布、使用量近乎零。
    { id: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro", rateMultiplier: 0.97, subPriority: true },
    // Kimi-K3.2-Flash（2026-12-23 第八版 CN 卡面新上）：0.10x、无徽章。
    // 官方首个 Flash 模型（1M 上下文 / 思考强度 高）。现网实拉五个号全部 200
    // 出字；同族其余拼写与 pro/highspeed 变体一律 11102，故 id 唯一确定。
    { id: "kimi-k3.2-flash", name: "Kimi-K3.2-Flash", rateMultiplier: 0.1 },
    { id: "kimi-k3", name: "Kimi-K3", rateMultiplier: 1.62 },
    // 2026-10-08 积分页列出 Kimi-K2.8-Preview 0.77x，现网探测答 200（kimi-k2.8
    // 与 kimi-k2-8-preview 都是 11102，id 带 .8-preview）。国际线同样有该 id。
    { id: "kimi-k2.8-preview", name: "Kimi-K2.8-Preview", rateMultiplier: 0.77, subPriority: true },
    // 2026-11-05 现网探测：`xiaomi-mimo-v2.6-pro` → 11102，真身是 `mimo-v2.6-pro`（200）。
    // 官方卡片名带厂商前缀「Xiaomi MiMo-V2.6-Pro」（与 trae-cn 的 Doubao 前缀不同，
    // 那次是官方列表本就没有前缀才删；这里官方就这么叫，保留）。
    { id: "mimo-v2.6-pro", name: "Xiaomi MiMo-V2.6-Pro", rateMultiplier: 0.13 },
    // 官方积分页 2026-10-02 已将此模型回调至 0.11x（曾为首周 0.03x 尝鲜价）。
    // StepFun 的 Step-5-Preview,2026-10-09 积分页 0.43x + "订阅优先"标签,
    // 上下文 UI 可选 300/600/1M。⚠️ 本机免费账号探测:step-5-preview /
    // step5-preview / step-5 / step5 / stepfun-5-preview / Step-5-Preview(UI 原样)/
    // step-5-preview-x 等 17 种写法**全部回 11102**,与瞎编的对照 id 同判定(同批
    // glm-5.3 / deepseek-v4.1-flash 回 200,判定器正常)。按账号档位差异收录——
    // 与 intl 的 Claude 线同一判断,同样未经本账号验证。
    // 2026-12-09：卡面显示名已是「Step-5」（不再带 -Preview），倍率 0.33 不变。
    // id 仍记 step-5-preview（17 种拼写在免费号上全 11102，按账号档位差异收录，
    // 上游是否已换 id 未经现网复核）。
    { id: "step-5-preview", name: "Step-5", rateMultiplier: 0.33 },
    // 两张 DeepSeek 卡的「夜间折扣」都是**立减**（工作日 09:00–12:00、14:00–18:00
    // 高峰原价，非高峰 5 折）——不是免费窗口，nightFree 徽章会亮 free 夸大，
    // 故用 discountNote 说明。V4.1-Flash 已更新至 -1214 最新版（1M 窗口、原生多模态）。
    // 2026-12-31 第十版截图：V4.1-Flash 新增限免「12月31日–1月14日，每日赠送免费额度，
    // 订阅用户享更高配额。」（0.00x）；保留原价 0.11 与既有 discountNote，到期自动回落。
    { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", rateMultiplier: 0.11, discountNote: "周一至周五 09:00-12:00、14:00-18:00 属高峰原价，非高峰期积分5折", promoFreeUntil: "2027-01-15T00:00:00+08:00", promoFreeNote: "12月31日–1月14日，每日赠送免费额度，订阅用户享更高配额" },
    { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", rateMultiplier: 0.51, discountNote: "周一至周五 09:00-12:00、14:00-18:00 属高峰原价，非高峰期积分5折" },
    // NOTE: the GPT/Gemini family (gpt-5.6-sol/terra/luna, gpt-5.5, gpt-5.4,
    // gpt-5.3-codex, gemini-3.5-flash) belongs to CodeBuddy *international*
    // (codebuddy.ai) ONLY — copilot.tencent.com never published them, and the
    // CN capabilities map below has no entry for them either. Do not re-add
    // them here; they live in registry/codebuddy-intl.js.
  ],
  // 客户端预设档（2026-11-16 卡面）：快速 0.15 / 均衡 0.50 / 极致 1.00。与 intl
  // 侧同性质——预设不是模型 id（此前 intl 侧 20 种拼写全 11102，聊天应用发送前
  // 自行解析），只作倍率参考数据，不建模型行。与 intl 的 fast/balanced/primary
  // 数值不同——两侧独立计价的又一例证。
  presets: [
    { id: "fast", label: "快速", rateMultiplier: 0.15 },
    { id: "balanced", label: "均衡", rateMultiplier: 0.5 },
    { id: "extreme", label: "极致", rateMultiplier: 1.0 },
  ],
  oauth: {
    baseUrl: "https://copilot.tencent.com",
    stateUrl: "https://copilot.tencent.com/v2/plugin/auth/state",
    tokenUrl: "https://copilot.tencent.com/v2/plugin/auth/token",
    refreshUrl: "https://copilot.tencent.com/v2/plugin/auth/token/refresh",
    // OAuth 轮询的 UA 与 transport 同步升到 2.191.3。
    userAgent: "CLI/2.191.3 CodeBuddy/2.191.3",
    platform: "CLI",
    pollInterval: 5000,
  },
  features: {
    usage: true,
    usageApikey: true,
  },
};
