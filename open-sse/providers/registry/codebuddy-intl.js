// CodeBuddy international (codebuddy.ai) — mirrors codebuddy-cn registry shape,
// swapping the Tencent CN domain for the .ai endpoint set. All OAuth/plugin URLs
// use the /v2/plugin prefix with platform=ide (CN uses platform=CLI).
export default {
  id: "codebuddy-intl",
  alias: "cbai",
  uiAlias: "cbai",
  hidden: false,
  priority: 90,
  display: {
    name: "CodeBuddy",
    icon: "smart_toy",
    color: "#006EFF",
    website: "https://www.codebuddy.ai",
    notice: {
      signupUrl: "https://www.codebuddy.ai",
      // 网页版 = 在线 agent 页面(/agents);积分/用量控制台仍在 signupUrl。
      webUrl: "https://www.codebuddy.ai/agents",
    },
  },
  category: "oauth",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  transport: {
    // Chat gateway is OpenAI-compatible SSE (same /v2/chat/completions path as CN).
    baseUrl: "https://www.codebuddy.ai/v2/chat/completions",
    forceStream: true,
    // CodeBuddy intl speaks the same unified OpenAI reasoning_effort shape as CN.
    thinkingFormat: "openai",
    // Same as CN: the executor maps "auto" itself (plus its 11155 guard).
    autoEffortPassthrough: true,
    headers: {
      // 2026-12-21 对齐官方 CLI 2.191.3（与 CN 侧同一份包，逐处核对结论同 CN）：
      // UA 模板与三个版本头默认值全部回退包版本，纯版本平移 2.190.0 → 2.191.3。
      "User-Agent": "IDE/2.191.3 CodeBuddy/2.191.3",
      "X-Product": "SaaS",
      "X-IDE-Type": "IDE",
      "X-IDE-Name": "IDE",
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
    // Intl billing endpoint mirrors CN shape (data.Response.Data.Accounts[]).
    usage: {
      url: "https://www.codebuddy.ai/v2/billing/meter/get-user-resource",
    },
  },
  // The intl gateway publishes no model-catalog endpoint, so this list is
  // static. Two rules keep it honest:
  //  (1) a model is only advertised after the live gateway answers it with a
  //      real request. The gateway is an OpenAI passthrough, so an unlisted id
  //      can be probed straight through it; ids the service rejects with 11102
  //      ("model service info not found") are never listed here.
  //  (2) rateMultiplier is read off the CN credit page: CN and intl share one
  //      credit system, so a model present on both carries an identical
  //      multiplier (holds for every currently overlapping id).
  //      Re-confirmed against the intl credit page itself on 2026-10-09:
  //      gpt-5.6-terra 1.39 / gpt-5.6-luna 0.14 / gpt-5.5 3.31 / gpt-5.4 1.65 /
  //      gpt-5.3-codex 1.25 / gemini-3.5-flash 0.99 / glm-5.3 0.79 / glm-5.2 0.79 /
  //      kimi-k3 1.62 / kimi-k2.6 0.52 — all ten matched what CN had published.
  //
  //      That page is NOT a complete catalog for a given account: it is filtered
  //      by subscription tier, so a free account never sees the newer models
  //      (2026-10-09: Space-Bunny / Grok-4.7 / Gemini-3.8-Flash / GPT-6.1-Sol /
  //      Kimi-K2.8-Preview all absent from it) even though the API answers 200
  //      for every one of them on that same account. Absence there is therefore
  //      not evidence a model is gone — do not retire a row on it (kimi-k2.7 was
  //      briefly dropped for exactly that reason, and answers 200).
  //
  //      The page does list five agent presets the models do not cover: Auto
  //      0.79 / Fast 0.34 / Balanced 0.59 / Primary 3.31 / Deep 3.33. They are
  //      not model ids — Fast/Balanced/Primary/Deep answer 11102 across 20
  //      spellings (title case, auto-xxx, xxx-mode, cb-xxx), so the chat app
  //      resolves them before sending. `auto` IS a real gateway id (it answers
  //      200 and echoes the model it picked) but is deliberately not advertised:
  //      five probe prompts all landed on glm-5.2, and a router whose target can
  //      move has no stable capability row or stable credit cost to record.
  //  (3) no multiplier here is a guess any more. gpt-6-astra was the one
  //      exception: v1.1.0 shipped 17.35, derived by ratio from the OpenCode Go
  //      price table, and that estimate is now superseded by the measured 6.67
  //      — see the note on that row.
  // Kept out on purpose even though a probe answers 200: kimi-k2.5 (absent from
  // the published credit list — the CN catalog drops it for the same reason).
  // Re-probed 2026-09-30, still 11102: deepseek-v4-pro / deepseek-v4-flash,
  // kimi-k2-thinking, glm-4.6 / glm-4.5, gpt-5.2 / gpt-5.1 / gpt-5.6,
  // gemini-3.5-pro / gemini-3-flash, deepseek-v3.2, qwen3-max,
  // claude-sonnet-4.5, hy4. glm-5.3-flash LEFT that list — the same re-probe
  // saw it answer 200, so it is advertised below now.
  // A listed model may still fail for one account (gemini-3.5-flash answers the
  // live 429 / code 14003 "too many requests" on a rate-limited account) — that
  // is an account/quota state, not a catalog error, so it stays advertised.
  // Same rule for gpt-6-astra, which answers 11134 "the model provider is
  // temporarily unavailable, please retry later or switch" (HTTP 500) while the
  // very same id has answered 200 — an upstream availability flap, not a catalog
  // error. Only 11102 ("model service info not found") means the id is wrong.
  // Error-code reference: docs/zh-CN/codebuddy-cn-error-codes.md.
  // 2026-11-05（第三版）：用户从 WorkBuddy 国际版客户端取得**带徽章**的完整
  // 清单，取代同日早先那版无徽章的网页版截图。与前两版的关键差异：
  //   · GPT-6 家族回归且首次公布倍率（6.1-Sol 1.33 / 6-Sol 1.33 / 6-Luna 0.07，
  //     Astra 仍是实测 6.67）；5.5 / 5.4 / 5.3-Codex / Gemini-3.5-Flash / GLM-5.2 /
  //     Kimi-K2.6 消失；GLM-5.3 与 CN 同步降到 0.69；glm-5.3-flash 0.08 回归；
  //     新增 Kimi-K3.1-Pro(0.97) 与 -Highspeed(1.56，id 拼写按命名惯例推断，
  //     后经 tooltip 印证)、MiniMax-M3.1-Flash(0.08)、DeepSeek-V4.1-Flash(0.11)。
  //   · 徽章三类：Free now（Hy4 11月4-15 / Hy3 7月6-11月15，每日赠送免费额度，
  //     订阅用户更高额度）、Pro Only（模型仅向 Pro 用户开放）、无徽章（人人可用）。
  // 2026-11-16（第四版）：用户从 WorkBuddy 国际版客户端取得**带徽章**完整清单
  // （三张截图拼全）。与本版（11-05）的关键差异：
  //   · Hy3 从客户端清单消失 —— 按「没有的就下掉」口径撤行（客户端清单是
  //     本目录的唯一权威来源；此前 kimi-k2.7 因「积分页缺席≠下线」被错撤的
  //     教训不适用于本版：那次错在拿**积分页**当依据，这次是**客户端模型
  //     选择器**直接不列出，两者证据等级不同）。现网未复核，11102 与否待
  //     凭据恢复后补记。
  //   · Hy4 限免窗口续期：卡片文案「Nov 16-30: Receive a daily free
  //     allowance」—— promoFreeUntil 11-15 → 11-30，note 同步。
  //   · 新增 Hy4 flash（new + Free now + 0.00x，卡片 300K）：id 按命名惯例
  //     推断为 hy4-flash（⚠️ 待现网复核——hy4 本名 9-30 曾 11102，flash 后缀
  //     是否成立未知）；Max（独立列表项 1.33x，非既有 preset 五档之一）暂不
  //     收录——11-05 的 Auto 教训：路由型目标探测全落 glm-5.2，无稳定能力
  //     行与计费口径不建行。两者待现网探测后另行处理。
  //   · Kimi-K3.1-Pro-Highspeed 拼写经客户端 tooltip 印证（Kimi-K3.1-Pro-
  //     Highspeed），摘掉 11-05 版的「待现网复核」标注。
  // 2026-12-09（第五版，用户四张截图拼全）：新增 MiniMax-M4（0.35x、无徽章）、
  //   GPT-6.2-Astra（4.34x）、GPT-6.2-Sol（1.09x）、GPT-6.1-Terra（0.54x）、
  //   Gemini-4-Hydrogen（1.38x）、Gemini-4-Argon（2.04x）——全部 Pro Only——
  //   以及 GLM-5.4（0.69x）与 Step-5（0.33x）。Hy4 flash 限免窗口续到 Dec 31
  //   （tooltip 原文「Nov 16-Dec 31: Receive a daily free allowance. Subscribers
  //   enjoy higher quotas.」）。预设档只剩 Fast 0.15 / Max 1.33 两项。
  //   ⚠️ 本版新增行全部**未经现网复核**（无凭据）：id 按命名惯例从卡面名转写，
  //   与此前「先探测后收录」的口径不同——客户端选择器是目录权威来源，若某 id
  //   探测回 11102 再撤行。Deepseek-V4.1-Flash 卡面已变「Free now 0.00x」（本表
  //   仍 0.11x）：tooltip 未截到，是限免还是永久免费待确认后再改。
  // 2026-12-22（第六版，用户四张 WorkBuddy **国际版**客户端截图）：本轮截图是
  //   codebuddy.ai 一侧的模型清单（GPT/Grok/Gemini 家族在场）。按「两侧独立演化、
  //   重叠 id 倍率一致」的既定口径对齐 intl：
  //   · DeepSeek-V4.1-Flash 限免窗口确认（卡片文案「已更新至 V4.1-Flash-1214，
  //     支持 1M 上下文窗口，原生多模态，12月1日-12月31日，限时免费使用」）：原价
  //     0.11x 不动，promoFreeUntil 2027-01-01+08:00 表达窗口，promoFreeNote 写
  //     明窗口口径（12-09 第五版悬而未决的「Free now」至此定性为限时免费，而非
  //     永久免费）。同张卡面的「消耗速度 0.00x 倍率」是窗口内价格，非原价。
  //   · 新增 GPT-6.3-Astra（4.34x，卡面带皇冠 = Pro Only）：proOnly + paidTier，
  //     与 gpt-6.2-astra 同型。id 按命名惯例从卡面名转写（⚠️ 未经现网复核）。
  //   · 新增 Qwen4-Max（0.53x、卡面无徽章）：id qwen4-max（⚠️ 未经现网复核）；
  //     能力落 capabilities 的 `*qwen*max*` 通配族（1M / 65536 / vision）。
  //   · Kimi-K3.1-Pro-Highspeed 卡面带皇冠（1.56x、置灰=需升级套餐）→ 该行
  //     本已 proOnly + paidTier，不变。Kimi-K3.1-Pro 卡面**无皇冠**（0.97x，
  //     文字正常色=人人可用）→ 摘掉 proOnly/paidTier（12-09 版按整族 Pro Only 记）。
  //   · 预设档：卡面 Fast 0.15 / Max 1.33，与 intl 现有 presets 一致，不动。
  //   · CN 侧（copilot.tencent.com）的截图另有差异，见 registry/codebuddy-cn.js。
  // 2026-12-23（第七版，用户一张 WorkBuddy AI **国际版**客户端截图 + 本机现网实拉）：
  // 国际版卡面同样新增 **Kimi-K3.2-Flash**（0.10x、无徽章，已打勾选中）——与 CN
  // 侧同日同款同倍率。现网实拉复核见下方 kimi-k3.2-flash 行的注释。
  // 2026-12-24（第八版，用户 WorkBuddy 国际版客户端截图）：卡面 Hy4 flash 已
  // 升级为 **Hy4.1 flash**（new + 限时免费 0.00x），卡片文案「更轻量、更高效的
  // 日常主力模型。适合日常办公等高频、规模化场景」，限免窗口「11月16日–1月31日，
  // 每日赠送免费额度。订阅用户享更高配额。」（注意与 CN 侧 12月1日–1月31日起点
  // 不同，两侧独立演化）。用户确认上游 hy4flash 已自动路由至 4.1；无凭据核查
  // @tencent-ai/codebuddy-code@2.191.6（2026-12-23 最新稳定版）：product*.json
  // 未列 hy4-flash / hy4.1-flash，dist/codebuddy.js 的 selectHy4Flash 查找运行
  // 时 id `"hy4flash"`。保留 id `hy4-flash` 原位升级以兼容存量调用方（不新增未
  // 核实的 hy4.1-flash 目录行，也不改 models[0]）；capabilities / pricing 同步
  // 补齐 hy4flash 与 hy4.1-flash 覆盖透传调用。⚠️ 未经现网复核。
  // 2026-12-31（第九版，用户 WorkBuddy **国际版**客户端截图，并明确「国际线的活动
  // 和国内的一样」）：
  //   · **GLM-5.3-Flash** 新增限时免费窗（0.00x，「12月31日–1月14日，每日赠送
  //     免费额度，订阅用户享更高额度。」）；浮窗文案「原生多模态模型，擅长视觉
  //     理解与专业任务」，上下文窗口 UI 默认档显示 `300K >`（可切换档位，非上限，
  //     capabilities 保持 canonical 的 1M）。保留原价 0.08x（无 subPriority），
  //     窗口结束（2027-01-15T00:00:00+08:00）后自动回落。
  //   · **DeepSeek-V4.1-Flash** 限免窗由 12月1日–12月31日 续至同款 12月31日–
  //     1月14日（0.00x，「每日赠送免费额度，订阅用户享更高额度。」），保留原价
  //     0.11x，到期自动回落。
  //   · **Hy4.1 flash** 截图见「new + 礼物图标 + 0.00x」（未截到浮窗），截止时间
  //     已与 CN 同为 2027-02-01T00:00:00+08:00（1月31日），起点保留国际版既有
  //     已核实的 11月16日–1月31日。
  //   · 其余可见项核对一致：GPT-6.3-Astra（4.34x，皇冠置灰=Pro Only）、
  //     GPT-6.2-Astra（4.34x，皇冠置灰=Pro Only）；底部选中 Kimi-K3.2-Flash
  //     （12-23–12-26 限免已自动过期回落至 0.10x）。
  models: [
    { id: "auto", name: "自动", rateMultiplier: 0.15 },
    // 2026-11-18 用户纠正（国际版客户端截图）：Hy4 与 Hy4 flash 是两个独立模型。
    // 选择器里 Hy4 = 0.29x（无徽章，正常计费）；「Free now」徽标属于 Hy4 flash
    // （下方 hy4-flash 行，0.00x）。此前 hy4-preview 被误记成 Hy4 本体且挂限免
    // 0.00x——现按截图改为 Hy4 本体口径。
    { id: "hy4-preview", name: "Hy4", rateMultiplier: 0.29 },
    // Hy4 flash（2026-11-18 国际版客户端截图确认）：独立模型、300K 卡片、
    // 「Free now」限免 0.00x（Nov 16-30 每日赠送额度）。与 CN 侧同日同款。
    // id 按命名惯例 hy4-flash（⚠️ 待现网复核）。原价未知，rateMultiplier
    // 暂记 0 交 promoFree 表达免费窗；窗口结束前需现网复核回填。
    // 2026-12-09：限免窗口续期，tooltip 原文「Nov 16-Dec 31: Receive a daily free
    // allowance. Subscribers enjoy higher quotas.」→ promoFreeUntil 11-30 → 12-31。
    // 2026-12-24：客户端升级显示为「Hy4.1 flash」（new + 限时免费 0.00x），限免窗口
    // 延至 1月31日（「11月16日–1月31日，每日赠送免费额度。订阅用户享更高配额。」）。
    // 用户确认上游 hy4flash 已自动路由至 4.1；保留 `hy4-flash` id 兼容存量调用方
    // （未现网复核新 ID）。promoFreeUntil 取次日零点 2027-02-01T00:00:00+08:00。
    // 2026-12-31：截图仍见 new + 礼物图标 + 0.00x（未截到浮窗），保留既有活动期不变。
    { id: "hy4-flash", name: "Hy4.1 flash", rateMultiplier: 0, promoFreeUntil: "2027-02-01T00:00:00+08:00", promoFreeNote: "11月16日–1月31日，每日赠送免费额度。订阅用户享更高配额" },
    // MiniMax-M4（2026-12-09 第五版新上）：卡面 0.35x、无徽章。id 记小写 `minimax-m4`
    // （⚠️ 未现网复核）。能力走 canonical MiniMax-M4 行（1M/262144、图片+视频）。
    { id: "minimax-m4", name: "MiniMax-M4", rateMultiplier: 0.35 },
    // 2026-12-09 卡面已变「Free now」0.00x，但 tooltip 未截到——是限免窗口还是永久
    // 免费无法判断，故倍率仍记原价 0.11；确认后再改（见文件头第五版说明）。
    // 2026-12-22（第六版，国际版截图）：卡片文案确认「已更新至 V4.1-Flash-1214，
    // 支持 1M 上下文窗口，原生多模态，12月1日-12月31日，限时免费使用」→ 原价
    // 0.11x 保留，限免窗口由 promoFreeUntil 表达（到期自动回落，不是永久免费）。
    // 2026-12-31（第九版，国际版截图 + 对齐 CN 同日活动）：限免窗口更新为
    // 「12月31日–1月14日，每日赠送免费额度，订阅用户享更高额度。」（0.00x），
    // 保留原价 0.11x，promoFreeUntil 取次日零点 2027-01-15T00:00:00+08:00，到期自动回落。
    { id: "deepseek-v4.1-flash", name: "Deepseek-V4.1-Flash", rateMultiplier: 0.11, promoFreeUntil: "2027-01-15T00:00:00+08:00", promoFreeNote: "12月31日–1月14日，每日赠送免费额度，订阅用户享更高额度" },
    // 「Pro Only」= 模型仅向 Pro 订阅开放，免费账号请求会被拒。这就是旧
    // paidTier（订阅锁）的后继语义 —— ModelRow 的锁徽章消费的是 paidTier
    // 字段，所以两处同真：proOnly 是客户端徽章的事实来源，paidTier 是渲染。
    // ⚠️ 可达性未经现网验证（无 Pro 账号），标记表达的是客户端公布的档位门槛。
    // 2026-12-09 第五版新增的三行（卡面 Pro Only，倍率直接取卡面，⚠️ id 未现网复核）。
    // 2026-12-22（第六版，国际版截图）：GPT-6.3-Astra（4.34x、卡面带皇冠 =
    // Pro Only）→ 首次登记。比肩 gpt-6.2-astra（同倍率 4.34、同型 proOnly +
    // paidTier）。id 按命名惯例从卡面名转写（⚠️ 未经现网复核）。
    { id: "gpt-6.3-astra", name: "GPT-6.3-Astra", rateMultiplier: 4.34, proOnly: true, paidTier: true },
    { id: "gpt-6.2-astra", name: "GPT-6.2-Astra", rateMultiplier: 4.34, proOnly: true, paidTier: true },
    { id: "gpt-6-astra", name: "GPT-6-Astra", rateMultiplier: 6.67, proOnly: true, paidTier: true },
    { id: "gpt-6.2-sol", name: "GPT-6.2-Sol", rateMultiplier: 1.09, proOnly: true, paidTier: true },
    { id: "gpt-6.1-sol", name: "GPT-6.1-Sol", rateMultiplier: 1.33, proOnly: true, paidTier: true },
    { id: "gpt-6-sol", name: "GPT-6-Sol", rateMultiplier: 1.33, proOnly: true, paidTier: true },
    { id: "gpt-6.1-terra", name: "GPT-6.1-Terra", rateMultiplier: 0.54, proOnly: true, paidTier: true },
    { id: "gpt-6-luna", name: "GPT-6-Luna", rateMultiplier: 0.07, proOnly: true, paidTier: true },
    { id: "gpt-5.6-sol", name: "GPT-5.6-Sol", rateMultiplier: 3.47, proOnly: true, paidTier: true },
    { id: "gpt-5.6-terra", name: "GPT-5.6-Terra", rateMultiplier: 1.39, proOnly: true, paidTier: true },
    { id: "gpt-5.6-luna", name: "GPT-5.6-Luna", rateMultiplier: 0.14, proOnly: true, paidTier: true },
    { id: "grok-4.7", name: "Grok-4.7", rateMultiplier: 1.90, proOnly: true, paidTier: true },
    { id: "gemini-3.8-flash", name: "Gemini-3.8-Flash", rateMultiplier: 0.95, proOnly: true, paidTier: true },
    // 2026-12-09 第五版新增（卡面 Pro Only，⚠️ id 未现网复核）。
    { id: "gemini-4-hydrogen", name: "Gemini-4-Hydrogen", rateMultiplier: 1.38, proOnly: true, paidTier: true },
    { id: "gemini-4-argon", name: "Gemini-4-Argon", rateMultiplier: 2.04, proOnly: true, paidTier: true },
    // GLM-5.4（2026-12-09 第五版新上）：0.69x、无徽章（与 CN 侧带「订阅优先」不同——
    // 两侧独立演化，不互相外推）。能力走 canonical glm-5.4 行。
    { id: "glm-5.4", name: "GLM-5.4", rateMultiplier: 0.69 },
    { id: "glm-5.3", name: "GLM-5.3", rateMultiplier: 0.69 },
    // 2026-12-31 第九版截图：限免「12月31日–1月14日，每日赠送免费额度，订阅用户享
    // 更高额度。」（0.00x，文案「原生多模态模型，擅长视觉理解与专业任务」）。
    // 保留原价 0.08（国际版无 subPriority），promoFreeUntil 取次日零点
    // 2027-01-15T00:00:00+08:00 覆盖至 1月14日 全天，到期自动回落；浮窗「300K >」
    // 为客户端默认档位，不改能力表 canonical 1M。
    { id: "glm-5.3-flash", name: "GLM-5.3-Flash", rateMultiplier: 0.08, promoFreeUntil: "2027-01-15T00:00:00+08:00", promoFreeNote: "12月31日–1月14日，每日赠送免费额度，订阅用户享更高额度" },
    // 2026-12-22（第六版，国际版截图）：Kimi-K3.1-Pro 卡面无皇冠、文字正常色
    // （0.97x，人人可用）→ **摘掉 proOnly/paidTier**（12-09 版按整族 Pro Only 记，
    // 本轮卡面证明只有 -Highspeed 带皇冠）。
    { id: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro", rateMultiplier: 0.97 },
    // Kimi-K3.2-Flash（2026-12-23 国际版客户端截图新见，0.10x、卡面无徽章）：
    // Kimi 官方首个 Flash 模型。现网实拉复核（NAS 真实凭据走
    // https://www.codebuddy.ai/v2/chat/completions，**首条必须是 system** 否则
    // 11128）：`kimi-k3.2-flash` 在两个可用号上 200 出字；`kimi-k3.2` /
    // `kimi-k3-2-flash` / `Kimi-K3.2-Flash`（大写）/ `kimi-k3.2-pro` /
    // `kimi-k3.2-flash-highspeed` 一律 11102。另三个号回 11140
    // 「request illegal」——**对照模型 kimi-k3 / kimi-k3.1-pro 同样红**，是账号
    // 级问题（套餐/令牌），不是模型级，故不据此下架。
    // ⚠️ 0.10x 是 CodeBuddy 积分卡面倍率，不是 token 单价。
    // 2026-12-24 补充限免窗（国际版 12-24 截图见礼物图标 0.00x；公开报道
    // findgoodai / toolai / AI Promo Now 交叉证实 WorkBuddy International 活动期为
    // 2026年12月23日–12月26日零积分限时体验，原价 0.10x 保留、到期自动回落）。
    // CN 侧截图仍为 0.10x 无限免，两侧独立演化。⚠️ 具体截止小时/时区未获 X 原帖
    // 一手核实，按仓库既有约定取次日零点 2026-12-27T00:00:00+08:00。
    { id: "kimi-k3.2-flash", name: "Kimi-K3.2-Flash", rateMultiplier: 0.1, promoFreeUntil: "2026-12-27T00:00:00+08:00", promoFreeNote: "12月23日–12月26日限时免费（WorkBuddy 国际版）" },
    // 完整拼写由客户端 tooltip 印证（Kimi-K3.1-Pro-Highspeed，卡面 1.56x）。
    // 卡面带皇冠且文字置灰（需升级套餐）→ proOnly + paidTier 不变。
    { id: "kimi-k3.1-pro-highspeed", name: "Kimi-K3.1-Pro-Highspeed", rateMultiplier: 1.56, proOnly: true, paidTier: true },
    { id: "kimi-k3", name: "Kimi-K3", rateMultiplier: 1.62 },
    // Qwen4-Max（2026-12-22 国际版截图新见，0.53x、卡面无徽章）：id 按同族小写惯例
    // 记 `qwen4-max`（⚠️ 未经现网复核——卡面只给显示名）；能力落 capabilities 的
    // `*qwen*max*` 通配族（1M / 65536 / vision）。
    { id: "qwen4-max", name: "Qwen4-Max", rateMultiplier: 0.53 },
    // Step-5（2026-12-09 第五版新上）：卡面 0.33x、无徽章。id 记 `step-5-preview`
    // （⚠️ 未现网复核；CN 侧同款 id 此前在免费号上 17 种拼写全 11102）。
    { id: "step-5-preview", name: "Step-5", rateMultiplier: 0.33 },
    { id: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash", rateMultiplier: 0.08 },
  ],
  // 预设档不是模型 id —— 11102 across 20 spellings，聊天应用发送前自行解析；
  // 倍率随档位浮动，不建目录行。2026-12-09 第五版卡面只剩两项：Fast 0.15x
  // （原 0.34）与 Max 1.33x（11-16 版起就是独立列表项）；自动/均衡/优选不再出现。
  presets: [
    { id: "fast", label: "Fast", rateMultiplier: 0.15 },
    { id: "max", label: "Max", rateMultiplier: 1.33 },
  ],
  oauth: {
    baseUrl: "https://www.codebuddy.ai",
    stateUrl: "https://www.codebuddy.ai/v2/plugin/auth/state",
    tokenUrl: "https://www.codebuddy.ai/v2/plugin/auth/token",
    refreshUrl: "https://www.codebuddy.ai/v2/plugin/auth/token/refresh",
    // OAuth 轮询的 UA 与 transport 同步升到 2.191.3。
    userAgent: "IDE/2.191.3 CodeBuddy/2.191.3",
    platform: "ide",
    pollInterval: 5000,
  },
  features: {
    usage: true,
    usageApikey: true,
  },
};
