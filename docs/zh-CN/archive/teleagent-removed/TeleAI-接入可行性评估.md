> **已废弃（2026-12-19）**：TeleAgent 供应商已整体移除，本文仅作历史追溯。文中需求/验收条目（如 TA-REQ-*、ACC-TA-*）全部作废，所述代码路径、接口、配置均已删除；相对链接可能失效。

# TeleAI 接入 10Router 可行性评估

- 基线：`origin/local/optimizer-v1.8.7`（已 fetch，`bec184f`）。当前工作区 HEAD 为 `ee83de0`，本文引用的关键文件与基线逐字节一致；`open-sse/AGENTS.md`、`package.json`、`initializeApp.js` 有少量版本差异，涉及处已按基线行号标注。
- 性质：只读评估，未改任何源码、未提交、未推送。
- 重要前提：**“TeleAI”实际是两个互不相同的产品**，结论完全相反，必须先二选一。

| 产品 | 域名 | 协议 | 结论 |
|---|---|---|---|
| 天翼 AI 开放平台（星辰 Xing / TeleChat3，MaaS） | `api-maas.teleai.com.cn` | 标准 OpenAI Chat Completions + SSE，长效 API Key | **配置级接入**，零代码即可 |
| TeleAgent 消费端（星辰超级智能体） | `agent.teleai.com.cn` | 逆向协议：两步 HMAC 签名 + JWT + 设备指纹 + 内置网关 key | **需要独立 executor + 凭据刷新 + 可选签到调度** |

---

## 一、结论

1. **若目标是开放平台（`api-maas`）**：配置级。
   - 零代码路径：仪表盘/内部 API 建一个 `openai-compatible` 节点（baseUrl=`https://api-maas.teleai.com.cn/v1`）+ connection（API Key），模型 ID 用 `{prefix}/{model}`。官方操作指南见 [agent-add-custom-provider.md](docs/zh-CN/agent-add-custom-provider.md#L68-L100)。
   - 想要内置卡片：只需新增 1 个 registry 文件并跑生成脚本，无 executor、无 translator、无 OAuth/刷新；但会触发 `open-sse` 边界闸门，需要书面提案 + 用户签字（见 §5.3）。
2. **若目标是 TeleAgent 消费端**：需要新 executor（每请求签名）、JWT 续期、设备指纹、网关 apiKey；签到是另一套 cookie 门户，建议做成定时任务。工作量中等偏大，且有封号/协议漂移风险，不建议作为默认方案。
3. **签到**：只有 TeleAgent 消费端有签到；开放平台没有签到，走“订阅模型 + API Key + 资源包/计费”。
4. **模型列表**：两边都**没有可直接复用的动态目录**。开放平台的 `/v1/models` 存在但需鉴权（2026-12-17 未带 key 实测返回 401），返回结构需实测；TeleAgent 无 `/models` 接口，只有 5 个静态模型。

---

## 二、10Router 现有供应商接入机制

### 2.1 装配链路

所有常量/供应商定义都在 `open-sse`：

- registry 单文件：`open-sse/providers/registry/{id}.js`，模板见 [REGISTRY_TEMPLATE.js](open-sse/providers/REGISTRY_TEMPLATE.js#L1-L95)。
- `open-sse/providers/registry/index.js` 是**脚本生成**的静态 import 列表（[index.js:1](open-sse/providers/registry/index.js#L1)），生成器为 [generate-registry-index.mjs](scripts/generate-registry-index.mjs#L1-L20)：保留旧顺序、新文件按文件名追加，**禁止手改 index.js**。
- 运行时由 [providers/index.js:36-45](open-sse/providers/index.js#L36-L45) 把 registry 展开成 `PROVIDERS` / `PROVIDER_MODELS`；`entry.models` 直接成为模型表（第 40 行）。所以 **AGENTS.md 里“模型加到 config/providerModels.js”的说法已过时**，实际写在 registry 文件内。
- [providerModels.js:3-7](open-sse/config/providerModels.js#L3-L7) 只是转发 `PROVIDER_MODELS`。
- 供应商列表/别名/UI 分组全部由 registry 的 `id/alias/category/display` 自动派生（[providers.js:115-150](src/shared/constants/providers.js#L115-L150)）。

### 2.2 executor / translator 各管什么

- executor：发上游 HTTP。`getExecutor()` 找不到专用实现时回落 `DefaultExecutor`（[executors/index.js:122-129](open-sse/executors/index.js#L122-L129)）。
- `DefaultExecutor` 已覆盖 OpenAI 兼容：`buildUrl` 拼 `/chat/completions` 或 `/responses`（[default.js:124-129](open-sse/executors/default.js#L124-L129)），`buildHeaders` 做 Bearer/x-api-key 与静态 headers（[default.js:163-166](open-sse/executors/default.js#L163-L166)）。**关键点：`buildHeaders` 能拿到最终 body**（调用处 [base.js:179](open-sse/executors/base.js#L179) 传入 `transformedBody`），所以“对 body 做 HMAC”可以在 executor 内同步完成。
- translator：只在格式不同时转换；OpenAI→OpenAI 直接直通（[translator/index.js:118-128](open-sse/translator/index.js#L118-L128)）。纯 OpenAI 兼容供应商**不需要 translator**。

### 2.3 新增一个纯 OpenAI 兼容供应商，最少改什么

| 方案 | 改动 | 是否需要发版 |
|---|---|---|
| A. 运行时自定义节点（推荐先验证） | 无源码改动：`POST /api/provider-nodes` 建 node → `POST /api/providers` 建 connection | 否，立即生效 |
| B. 内置供应商 | 新增 `open-sse/providers/registry/{id}.js`（id/display/category/transport.baseUrl/models）→ 运行 `node scripts/generate-registry-index.mjs` | 是；且需过边界审批 |

可选补充：`public/providers/*.png` 图标、`open-sse/providers/pricing.js` 计价（否则 `scripts/audit-pricing.mjs` 会报告无价）、`display.notice` 文案（i18n 审计）。

---

## 三、现成的“OpenAI 兼容 + 自定义 baseURL + API Key”通道

有，且是正式能力：

- ID 前缀 `openai-compatible-`，`apiType` 支持 `chat` / `responses`（[services/provider.js:4,27-31](open-sse/services/provider.js#L4-L31)）。
- baseUrl 来自 connection 的 `providerSpecificData.baseUrl`，缺省 `OPENAI_COMPAT_BASE`（[default.js:124-129](open-sse/executors/default.js#L124-L129)）。
- 鉴权默认 `Authorization: Bearer <apiKey>`（[base.js:95-101](open-sse/executors/base.js#L95-L101)）；节点级静态 `customHeaders` 可追加/覆盖（[base.js:25-36](open-sse/executors/base.js#L25-L36)）。
- 但 `authHeaders` 模板**只在 models 端点生效**（[endpointAuthHeaders.js:33](src/shared/utils/endpointAuthHeaders.js#L33)），不能用于给 chat 加动态签名。
- 模型列表：自定义节点没有自动目录，需要手动 Add Model（[page.js:1116](src/app/(dashboard)/dashboard/providers/[id]/page.js#L1116)）或 bulk 导入；`modelsFetcher` 只服务内置供应商，而且取模型时是**无鉴权裸 fetch**（[suggested-models/route.js:21](src/app/api/providers/suggested-models/route.js#L21)），需要 Key 的 `/models` 用不了。
- 连接测试：自定义节点固定 `GET {baseUrl}/models`（[testUtils.js:1363-1372](src/app/api/providers/[id]/test/testUtils.js#L1363-L1372)）；内置供应商在 baseUrl 以 `/chat/completions` 结尾时也推导 `/models`（[testUtils.js:1315-1322](src/app/api/providers/[id]/test/testUtils.js#L1315-L1322)），或走 `validateUrl`；带 model 时改发 1-token 真实请求（[testUtils.js:1264-1300](src/app/api/providers/[id]/test/testUtils.js#L1264-L1300)）。

### 3.1 开放平台（`api-maas`）能否直接套用：能

官方文档（2026-12 更新）：

- Chat Completions：`POST https://api-maas.teleai.com.cn/v1/chat/completions`，OpenAI 兼容；`Bearer` 与 `x-api-key` 等价，**不可同时传**；流式是标准 `data:` SSE，无 `event:` 行，以 `data: [DONE]` 结束。
- 模型：`Xing4.1-Preview`（1M 上下文 / 128K 输出）、`TeleChat3-438B-A24B`、`Xing4.0-29B-A4B`（256K / 64K）、`Xing4.0-29B-Intent`（256K）；必须与 API Key 已订阅模型一致，**大小写敏感**。
- 其他：`/v1/messages`（Anthropic 兼容）、`/v1/responses`（Responses 兼容）；`max_tokens` 已弃用但仍兼容，优先 `max_completion_tokens`；`Xing4.1-Preview` 返回 `reasoning_content`；关闭思考用 `chat_template_kwargs.enable_thinking=false`（`reasoning_effort` 不生效）。
- 图片：文档明确“三个模型均仅支持 text 内容块”，不要当多模态用。

接入差异/注意：

1. 错误体不是 OpenAI 结构，而是 `{success:false,code:"10011021",httpStatus:401,message:"协议入口 API Key 不能为空"}`（未带 key 实测）。功能不受影响，但错误提示可能显示原始 JSON。
2. 模型名大小写敏感，而响应里的 `model` 会转小写；10Router 的 registry 不是请求闸（[minimax-code.js:45](open-sse/providers/registry/minimax-code.js#L45)：`isValidModel` 无调用方），请求会原样转发，但选择器/`/v1/models` 里必须写对大小写。
3. `/v1/models` 存在（未带 key 返回 401，而非 404），但**返回结构、是否按订阅过滤、是否需要额外权限：需用真实 Key 实测**。
4. 计费/资源包在控制台，公开文档未见“签到/每日领取”接口。

### 3.2 TeleAgent 消费端能否套用：不能

两个参考仓库都明确：该网关虽“OpenAI 兼容 chat completions + SSE”，但每个请求需要：

- `Authorization: Bearer <桌面端内置网关 apiKey>`（缺失 → `40105 请求疑似攻击`）；
- `X-Token: <SSO JWT>`；
- `X-Superagent-Signature`：两步 HMAC-SHA256，签名消息含 method、完整 pathname、秒级 ts、nonce、appVersion、**body 的 sha256**（[sign.mjs:54-118](https://github.com/anbulang/opencode-teleagent-auth/blob/main/lib/sign.mjs)）；
- `X-Superagent-Device-Id` / `Install-Id`、`X-Route-Target`、`X-Telemai-Run-Unit-Type`、客户端生成的 session/message id。

这些是“每请求变化”的头，静态 `customHeaders` 和 `authHeaders`（仅 models）都覆盖不了，**必须新增 executor**。

---

## 四、TeleAgent 专项拆解（签到 / 凭据 / 模型 / 额度）

> 依据：`opencode-teleagent-auth` 的 `docs/PROTOCOL.md`、`lib/sign.mjs`、`lib/models.mjs`；`magpie-teleagent-login` 的 `docs/PROTOCOL.md`、`lib/login.mjs`、`lib/portal.mjs`、`lib/models.mjs`、`index.mjs`。

### 4.1 登录 / 签到

**登录入口（只有浏览器闭环，没有纯 API 短信登录）**

- `GET https://agent.teleai.com.cn/meter/teleagent-login/middle?redirect_url=https%3A%2F%2Fagent.teleai.com.cn%2Fteleagent`（[login.mjs:26-28](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/login.mjs)）。
- 流程：拉起临时 profile 的 Chromium → 用户完成天翼账号登录 → CDP 每秒 `Network.getAllCookies`，命中 `teleai.com.cn` 域的 `operationToken` / `operToken` / `accessToken` / `x-token` 即结束；随后再打开 `/teleagent` 补齐门户 JWT（[login.mjs:139-215](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/login.mjs)）。
- 上游限制：`code` 一次性；回调只接受 teleai 域名白名单，`state=http://127.0.0.1` 被拒（`docs/PROTOCOL.md` §3.1）。**不存在“手机号+验证码 → JWT”的公开端点。**

**签到（门户服务，独立于聊天网关）**

- Base：`https://agent.teleai.com.cn/meter/super-agent/user/portal`（[portal.mjs:19](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/portal.mjs)）。
- 鉴权：`X-Token: operationToken`、`userId: <accountId>`、`Cookie: operToken=…; operationToken=…`；**不签名**（[portal.mjs:69-93](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/portal.mjs)）。
- 状态：`GET /companyStore/v2/checkDayTask`，读 `data.daily_task.claimed_today`、`daily_claimable_points`、`total_claim_days`（[portal.mjs:151-166](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/portal.mjs)）。
- 领取：`GET /companyStore/checkTask?type=daily_login`（[portal.mjs:175-186](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/portal.mjs)）。
- 成功判定：先查 `claimed_today`，已领直接返回；领完**再查一次**，复查 `claimed_today` 仍为 false 就如实报失败（[portal.mjs:175-186](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/portal.mjs#L175-L186)）。
- 是否需要每日定时：需要（积分按天），但参考插件都没有内置 cron，只暴露 `auth.checkin` 钩子/手动命令（[index.mjs:316-336](https://github.com/goodtome/magpie-teleagent-login/blob/main/index.mjs)）；定时由宿主做。**先查后领、按天去重**是硬要求。
- 失败/风控迹象：门户 401 文案 `4001 UserInfo JWT 解析失败`；聊天侧 `40108 token 无效`、`40109 账号封禁`、`40110 停用`、`402/4029 积分不足`、`429`；**封禁后门户仍可查积分/签到**，所以“积分能查”不能证明账号可用。参考实现硬限并发 2、每分钟 20 次、连续 3 次 401/403 熔断 10 分钟。

### 4.2 凭据：两种 JWT，不要混

- 聊天 token：天翼 UPMS SSO JWT，claim 里 `tokenType=uc_auth_token_ty`（父域 cookie）。
- 门户 token：`operationToken`，带 `exp`/`userInfo` 的子域 JWT；拿去聊天会 401，反之门户 4001。
- 刷新：`POST https://agent.teleai.com.cn/superCowork/sapi/cowork/auth/token-refresh`，头含 `X-Token`（当前 JWT）、`X-Timestamp`（秒）、`X-Nonce`、`X-App-Version`、`X-OS-Type`、`X-SuperAgent-Device-Id`，空 body；返回 `data.{accessToken,expiresIn,absoluteExpiresAt}`，`expiresIn≈604799`（7 天），绝对上限约 90 天；`40112–40116`/401 必须重登（[login.mjs:41,428-452](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/login.mjs)）。
- 设备指纹：`deviceId`（12 hex）+ `installId`（UUIDv4），由账号确定派生，频繁变化会提高风控命中（[login.mjs:52-64](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/login.mjs)）。
- 旧版参考仓库认为“无 refresh token、约 30 天过期只能重登”，新版已实测出续期端点；**以 magpie 为准，但仍需实测**。

### 4.3 模型列表

- **没有 `/models` 接口**；两个仓库都只有静态 5 个模型，来自桌面端 `TeleAgent.jsonc` 的 `provider.NewApi.models`（[models.mjs:8-16](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/models.mjs)）：

| modelID | 上下文 | 输出 | 图片（实测） | 积分倍率 |
|---|---|---|---|---|
| `chat-pro` | 400K | 65536 | ✅ | x0.6 |
| `chat-flagship` | 400K | 65536 | ❌ | x1.0 |
| `chat-flash` | 400K | 65536 | ✅ | x0.2 |
| `chat-lite` | 100K | 16384 | ❌ | x0.5 |
| `chat-nano` | 100K | 16384 | ❌ | x0.1 |

- **未知 model id 会静默回落到别的模型**（上游不报错），所以必须在本地做白名单，否则用户以为在调 A 实际调了 B。
- 思考档位只认 `low/high/max`，且拒绝“关闭思考”的写法。

### 4.4 额度 / 权益

- `GET /points/detail` → `data.pointsBalance`、`groups[].active[].effectiveEnd`（[portal.mjs:127-149](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/portal.mjs)）。
- `GET /companyStore/userCenter` → `plan_display_name`、`current_points_balance`、`max_concurrent_tasks`、`end_date`（[portal.mjs:187-198](https://github.com/goodtome/magpie-teleagent-login/blob/main/lib/portal.mjs)）。
- 签到增加的是“积分”，不改变可用模型集合；但余额不足时聊天返回 `402/4029`。模型按倍率扣积分，签到直接影响可用额度。

---

## 五、若走 TeleAgent：改动面与风险

### 5.1 要动的文件（按边界分两层）

| 层 | 文件 | 内容 |
|---|---|---|
| open-sse（需审批） | `open-sse/providers/registry/teleagent.js` | id/display/category、baseUrl（`https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions`）、静态 5 模型、`validateUrl` 或测试策略 |
| open-sse（需审批） | `open-sse/executors/teleagent.js` | 子类 `DefaultExecutor`；`buildUrl` 固定网关；`buildHeaders(credentials, stream, url, model, body)` 现算 ts/nonce/HMAC；补 `X-Token`、设备头、`Authorization`；`refreshCredentials()` 调 token-refresh（[base.js:127-133](open-sse/executors/base.js#L127-L133)、chatCore 401 重试 [chatCore.js:500-541](open-sse/handlers/chatCore.js#L500-L541)） |
| open-sse（需审批） | `open-sse/executors/index.js` | 注册 `teleagent`（[122 行](open-sse/executors/index.js#L122)） |
| src | `src/sse/services/teleagentCheckin.js` | 参照 [traeCheckin.js](src/sse/services/traeCheckin.js#L30-L110)：约 2h + jitter、按天 memo、先查后领、复查 |
| src | `src/app/api/settings/route.js`、`src/shared/services/initializeApp.js`、`dashboard/experimental/ExperimentalClient.js` | 开关 `teleagentCheckin`（照 [settings/route.js:213-222](src/app/api/settings/route.js#L213-L222)、[initializeApp.js:171-176](src/shared/services/initializeApp.js#L171-L176)、[ExperimentalClient.js:145](src/app/(dashboard)/dashboard/experimental/ExperimentalClient.js#L145)） |
| src | `src/app/api/usage/[connectionId]/...` | 可选：手动签到/查积分按钮（照 meoo-daily-claim） |

凭据不需要新表：放 `providerConnections`（落库加密，[connectionsRepo.js:9-13](src/lib/db/repos/connectionsRepo.js#L9-L13)）；建议字段：

- `accessToken` = SSO JWT；`refreshToken` = 同一 JWT（供刷新处理器取用）；`expiresAt` = 刷新返回的过期时间；`authType` 建议 `oauth` 以启用后台预刷新（[backgroundTokenRefresh.js:1-20](src/sse/services/backgroundTokenRefresh.js#L1-L20)）。
- `providerSpecificData`: `deviceId`、`installId`、`gatewayApiKey`、`portalToken`、`portalUserId`、`portalCookie`、`appVersion`。
- 若不想动 open-sse 的 `REFRESH_HANDLERS`（[tokenRefresh.js:195-236](open-sse/services/tokenRefresh.js#L195-L236)），可只在 executor 的 `refreshCredentials()` 里实现，401 时由 chatCore 触发；缺点是失去后台预刷新。

### 5.2 风险点

1. **ToS/风控**：参考仓库记录了两个账号因“合成探测”被封（`40109`）；网关 apiKey 是桌面端内置常量，第三方复用存在合规风险。10Router 若要内置，应默认关闭、显式风险提示。
2. **协议漂移**：签名/路径/版本任一变化就是 `40104`，没有官方文档兜底，需要版本化与快速回滚。
3. **边界闸门**：`open-sse` 只允许白名单差异（基线 `scripts/check-open-sse-boundary.mjs:34-43`，白名单仅 8 个文件）。新增 registry/executor 必然被判越界，必须走“提案 → 说明为何不能放 src → 用户签字”。
4. **模型白名单**：上游对未知 id 静默回落，必须本地拦截。
5. **门户与聊天凭据分离**：只做聊天会没有签到；只做签到不能聊天。

### 5.3 测试点

- 单元：`tests/unit/teleagent-sign.test.js`（签名向量、ts 秒级、pathname 带前缀、body 哈希）、`teleagent-models.test.js`（白名单/未知 id 拒绝）、`teleagent-portal.test.js`（先查后领、幂等、复查失败）。
- 路由：`/v1/chat/completions` 流式 SSE 透传（`data:`/`[DONE]`、`reasoning_content`）、401→刷新→重试一次、40104 不重试。
- 回归：`tests/__baseline__/verify-providers.mjs`（新增 provider 会报 `+ provider added`，需有意识地重打快照）、`node scripts/audit-capabilities.mjs --check`、`node scripts/audit-pricing.mjs`。
- 边界：`npm run check:open-sse`。
- 现有可参照的兼容节点测试：`tests/unit/compatible-provider-connections.test.js`、`tests/unit/provider-custom-models.test.js`、`tests/unit/provider-prefix-conflict.test.js`。

---

## 六、开放平台（`api-maas`）接入步骤

### 方案 A：零代码（先跑通）

1. 建节点：`POST /api/provider-nodes`
   `{"name":"TeleAI","prefix":"teleai","apiType":"chat","baseUrl":"https://api-maas.teleai.com.cn/v1","type":"openai-compatible"}`。
2. 建连接：`POST /api/providers` `{"provider":"openai-compatible-chat-<uuid>","apiKey":"<API_KEY>","name":"TeleAI"}`。
3. 手动 Add Model：`Xing4.1-Preview`、`TeleChat3-438B-A24B`、`Xing4.0-29B-A4B`、`Xing4.0-29B-Intent`。
4. 调用：`model` 必须是 `teleai/Xing4.1-Preview`（前缀不能省）。
5. 先自测：`GET https://api-maas.teleai.com.cn/v1/models` 与 1-token chat，确认 Key 已订阅模型。

### 方案 B：内置卡片（1 个文件）

新建 `open-sse/providers/registry/teleai.js`：`id:"teleai"`、`category:"apikey"`、`transport.baseUrl:"https://api-maas.teleai.com.cn/v1/chat/completions"`（默认 Bearer，无需自定义 auth）、`models:[…]`、可选 `validateUrl`。然后：

```bash
node scripts/generate-registry-index.mjs
npm run check:open-sse   # 会因新增 registry 文件失败 → 走审批
```

不要配 `modelsFetcher`：该机制只做无鉴权裸 fetch，TeleAI 的 `/models` 需要 Key。若确需动态目录，应在 `src/app/api/v1/models/route.js` 的 `LIVE_MODEL_RESOLVERS` 里加一个带凭据的解析器（src 层，不受 open-sse 边界限制）。

### 方案 C：TeleAgent（仅在明确接受 §5.2 风险时）

registry + executor + 签到调度 + 设置开关，按 §5.1 落地；模型固定 5 个；不接 `/models`。

---

## 七、需要用户提供/确认

1. **到底接哪个产品**：天翼 AI 开放平台（`api-maas`，推荐）还是 TeleAgent 消费端（`agent.teleai.com.cn`）。
2. 开放平台：一个有订阅权限的 API Key；确认 `/v1/models` 的真实返回结构；是否要求内置卡片而非自定义节点。
3. TeleAgent：是否接受逆向协议与封号风险；是否已有可用的 SSO JWT + 门户 `operationToken`；是否需要签到/积分页；能否提供一次真实请求的抓包（用于核对签名与 appVersion）。
4. 计费/额度展示需求（是否要接 usage/积分卡）。
5. 若走内置：是否批准 `open-sse` 边界例外（新增 registry / executor）。

---

## 八、实施进度（2026-12-18，`local/optimizer-v1.8.7-new`）

### 8.1 已完成（源码 + 单测；未对真实上游发请求）

| 项 | 落点 | 说明 |
|---|---|---|
| 内置供应商卡片 | `src/shared/constants/teleaiProviders.js` | `teleai`（apikey，开放平台）/ `teleagent`（cookie，门户）两条目，前者进 `APIKEY_PROVIDERS`，后者进 `WEB_COOKIE_PROVIDERS` |
| 模型目录 | 同上 | 开放平台 4 个 Chat Completions 模型（本轮补 `Xing4.0-29B-Intent`，大小写原样）；TeleAgent 固定 5 个 |
| 开放平台聊天可路由 | `src/sse/services/teleaiRuntime.js` + `src/sse/services/auth.js` | 引擎 registry 没有 `teleai`（边界闸门不允许新增 registry），宿主在 `getProviderCredentials` 里把 `runtimeTransport`（`https://api-maas.teleai.com.cn/v1/chat/completions` + Bearer）挂到凭据上，DefaultExecutor 优先消费；baseUrl 只接受 https 覆盖，http/空白回落官方 |
| `/v1/models` 暴露 | `src/app/api/v1/models/route.js` | 已配置账号的供应商在引擎无模型表时回落到宿主目录；`LOCAL_CHAT_MODEL_PROVIDERS` 限定只有具备聊天端点的供应商进入列表，TeleAgent 不列出 |
| 探活错误映射 | `validate/route.js`、`[id]/test/testUtils.js` | 401/403 附上游 `message`，402 提示额度/订阅，其他状态保留状态码 + 说明；非 JSON 体不抛错，网络失败仍报 maintenance |
| 聊天路径错误体 | 无需改动 | 引擎 `parseUpstreamError` 已读 `message` 字段，TeleAI 的 `{success:false,code,message}` 能透出原文 |

证据：`tests/unit/teleai-runtime.test.js`（12 例）、`teleai-model-catalog.test.js`（5 例）、
`teleai-validation.test.js`（6 例）；`npm run check:open-sse` PASS（未新增 open-sse 文件）。

**未验证（需要真实凭据）**：`/v1/models` 的真实返回结构、真实 chat/SSE 响应、Key 与模型的
订阅关系、真实 429/402 的表现。

### 8.2 仍未完成（被凭据或决策阻塞）

1. 开放平台：一个已订阅模型的 API Key，用于核对 `/v1/models` 返回结构、4 个模型 id 的实际
   可用性（大小写、上下文/输出上限、是否只有 text 内容块）。
2. TeleAgent 聊天适配器：需要
   - 新增 `open-sse/executors/teleagent.js` + registry 条目（**跨边界，需按 open-sse/AGENTS.md
     的“提案 → 为何不能放 src → 用户签字”流程**；本轮刻意未做，避免越界）；
   - SSO JWT（`tokenType=uc_auth_token_ty`）+ 门户 `operationToken`、`appVersion`、
     `deviceId`/`installId`；
   - 一次真实请求抓包（核对两步 HMAC、pathname、body hash 与网关 apiKey）；
   - 明确接受逆向协议的封号/协议漂移风险。
3. 签到/积分在 UI 的展示口径（是否接 usage 卡、是否要每日定时）。

