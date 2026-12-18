> **已废弃（2026-12-19）**：TeleAgent 供应商已整体移除，本文仅作历史追溯。文中需求/验收条目（如 TA-REQ-*、ACC-TA-*）全部作废，所述代码路径、接口、配置均已删除；相对链接可能失效。

# TeleAgent（天翼 AI 消费端）接入需求

- 文档状态：需求草案 v0.1（只做需求侧，不含技术方案、不含交互视觉）
- 适用分支：`local/optimizer-v1.8.7-new`
- 核对基线：`ee83de0`（本文所有行号以该提交为准）
- 上游协议事实：**源码未覆盖**。本文不假定 TeleAgent 的登录端点、token 生命周期、错误码；相关结论统一列入「待拍板 / 依赖架构调研」。
- 参考实现：`goodtome/magpie-teleagent-login`、`anbulang/opencode-teleagent-auth`（仅作为架构侧调研输入，本文不引用其内部细节）

---

## 0. 结论摘要

1. 10Router 接一个供应商是**注册表驱动**：`open-sse/providers/registry/{id}.js` 一份条目同时定义传输、OAuth 元数据、模型目录和 UI 展示；`providers/index.js` 在启动时把它编译成 `PROVIDERS` / `PROVIDER_MODELS` / `PROVIDER_OAUTH` / `PROVIDER_MEDIA`。
2. **通用能力**覆盖：卡片与详情页、连接表单、凭据加密落库、`/v1/models` 聚合、账号选择与故障切换、401/403 刷新重试、错误冷却与 needs-reauth。**每个供应商必须单写**的通常只有三处：特殊 executor（上游协议不兼容 OpenAI）、OAuth/登录流程（含 token 映射）、模型目录来源（静态表或 live resolver）。
3. TeleAgent 的关键风险不在「能不能发请求」，而在**凭据形态与身份字段**：SSO JWT 与 operationToken 必须分开存、deviceId/installId 必须稳定、appVersion 必须可配、模型目录必须与账号真实可调能力一致、逆向协议必须做封号风险知情同意。
4. 本文给出 10 条可判定需求（TA-REQ-001～010）与 12 条验收项（ACC-TA-001～012），另有 10 个待拍板项、9 条风险、1 条文档/代码冲突。

---

## 1. 机制梳理：一个供应商从出现到能聊天

### 1.1 总览

| 环节 | 落点 | 作用 | 通用 / 单写 |
|---|---|---|---|
| 供应商常量 | `open-sse/providers/registry/{id}.js` | id、alias、category、展示、transport、oauth、models | 单写一份条目；字段契约通用 |
| 注册表编译 | `open-sse/providers/index.js:31-49` | 生成 `PROVIDERS` / `PROVIDER_MODELS` / `PROVIDER_OAUTH` | 通用 |
| 静态索引导出 | `open-sse/providers/registry/index.js:1-3` + `scripts/generate-registry-index.mjs:11` | 自动生成 import 列表，禁止手改 | 通用（脚本生成） |
| UI 供应商对象 | `src/shared/constants/providers.js:14-51` | 把 registry 条目转成 `AI_PROVIDERS`，按 category 分桶 | 通用 |
| 执行器 | `open-sse/executors/index.js:50-126` | provider → executor；缺省落 `DefaultExecutor` | 通用；特殊协议才单写 |
| 模型目录 | registry `models` → `PROVIDER_MODELS`（`open-sse/providers/index.js:40`） | 静态目录；可被 live resolver 覆盖 | 单写目录内容 |
| 详情页表单 | `src/app/(dashboard)/dashboard/providers/[id]/page.js` + `AddApiKeyModal.js` / `OAuthModal.js` | 连接入口与模型管理 | 通用；特殊登录弹窗单写 |
| OAuth 路由 | `src/app/api/oauth/[provider]/[action]/route.js` + `src/lib/oauth/providers/index.js` | authorize / device-code / exchange / 本地回调 | 通用骨架；provider 适配单写 |
| 凭据存储 | `src/lib/db/schema.js:34-52` + `connectionsRepo.js:49-99` + `credentialCipher.js` | `providerConnections.data` 加密落库 | 通用 |
| 聊天调用 | `src/app/api/v1/chat/completions/route.js` → `src/sse/handlers/chat.js` → `open-sse/handlers/chatCore.js` | 选账号、翻译、执行、刷新、错误映射 | 通用 |
| `/v1/models` | `src/app/api/v1/models/route.js:362-1037` | 按连接、kind、启停、live 目录、白名单过滤 | 通用；live resolver 按供应商注册 |

### 1.2 供应商常量定义

- 模板与字段：`open-sse/providers/REGISTRY_TEMPLATE.js:8-12` 给出三条最短路径（纯 API Key / OAuth / 媒体），`:16-20` 为身份字段，`:45-59` 为 transport，`:62-75` 为 oauth，`:89-93` 为 models。
- 契约：`open-sse/providers/schema.js:44-56` 定义 transport 默认值（默认 `format:"openai"`、默认 auth 为 bearer）；`:66-75` 的 `resolveProvider()` 目前只是文档化合并，运行时真正生效的是 `providers/index.js:12-21` 的 `buildTransport()`（只补 `format` 并注入 oauth 的 `clientId/clientSecret/tokenUrl`）。
- 编译：`open-sse/providers/index.js:35-49` 遍历 registry，`entry.transport` → `PROVIDERS[id]`，`entry.models` → `PROVIDER_MODELS[alias || id]`，`entry.oauth` → `PROVIDER_OAUTH[id]`，媒体字段 → `PROVIDER_MEDIA[id]`。
- UI 对象：`src/shared/constants/providers.js:53-58` 按 `category` 生成 `FREE_PROVIDERS` / `FREE_TIER_PROVIDERS` / `OAUTH_PROVIDERS`（`:77`）/ `APIKEY_PROVIDERS`（`:78`）/ `WEB_COOKIE_PROVIDERS`（`:81`）；`:115` 合并为 `AI_PROVIDERS`；`:147-156` 生成 alias ↔ id 双向映射。
- 风险提示：`src/shared/constants/providersDisplay.js:4` 的 `RISK_NOTICE` 是统一的「非官方授权、可能限制/封号」文案；registry 用 `deprecationNotice: "RISK_NOTICE"` 引用（见 `open-sse/providers/registry/kiro.js:14-15`）。
- 新增条目后必须重新生成静态索引（`open-sse/AGENTS.md:38`；脚本 `scripts/generate-registry-index.mjs:11`），手改 `registry/index.js` 会在下次生成时被覆盖。

### 1.3 `open-sse` 的 executor 与 registry

- 映射表：`open-sse/executors/index.js:50-118` 是 provider id → executor 实例；`:122-126` 的 `getExecutor()` 找不到时按 provider 懒创建 `DefaultExecutor`；`:128-130` 提供 `hasSpecializedExecutor()`。
- 通用执行器：`open-sse/executors/default.js:72-75` 构造时取 `PROVIDERS[provider]`；`:111-150` 拼 URL（兼容节点、gemini、`urlSuffix`、`{accountId}`）；`:163-243` 拼 header（registry 的 `transport.auth` 描述符 + provider 专用 hook）；`:246-298` 通用 OAuth refresh（`REFRESH_GRANTS` 从 registry 的 `oauth.refresh` 派生）。
- 需要单写的判据：上游不是 OpenAI/Claude/Gemini 形状、需要特殊鉴权头、需要 protobuf/NDJSON/EventStream、需要设备指纹或自定义刷新。示例：Trae 的 `Cloud-IDE-JWT` 头在 `open-sse/executors/trae.js:231-245`；Kiro 的 EventStream 在 `open-sse/executors/kiro.js`。
- 注册表只负责「配置」；执行器负责「行为」。因此同一份 registry 条目在通用供应商上不需要执行器，在逆向供应商上通常必须单写。

### 1.4 模型目录来源

目录有四层，按优先级叠加：

1. **静态目录**：registry `models` → `PROVIDER_MODELS[alias]`（`open-sse/providers/index.js:40`）。`open-sse/config/providerModels.js:11-18`、`:45-58` 提供按 alias/id 查询、`isValidModel()`。
2. **连接级勾选**：`providerSpecificData.enabledModels` 一旦非空，`/v1/models` 只用它，不再用静态目录（`src/app/api/v1/models/route.js:712-734`）。
3. **live 目录**：`LIVE_MODEL_RESOLVERS`（`route.js:41-231`）按 provider 注册异步解析器（kiro / qoder / qwenwork / meoo / deepai / kimchi / github / clinepass / cline / grok-cli / cursor / zed）；成功则覆盖静态列表（`:745-765`）。
4. **动态抓取**：仅 OpenAI/Anthropic 兼容节点在无静态模型时请求 `{baseUrl}/models`（`route.js:277-332`、`:738-740`），并带内部头防止跨实例递归（`:238-240`、`:1058-1060`）。

目录还会被这些规则进一步裁剪：combo 置顶（`:602-633`）、按 kind 过滤（`:703`、`:842`）、禁用模型（`:843`、`:944`）、自定义模型（`:668-700`、`:987-1025`）、noAuth 静态出口（`:933-969`）、最终去重（`:1028-1036`）。详情页的模型列表来自同一份静态目录：`[id]/page.js:564`。

### 1.5 详情页的连接表单

- 列表页按 category 分 tab 并渲染卡片：`src/app/(dashboard)/dashboard/providers/page.js:453-457`（OAuth 等）、`:506-509`（API Key）。
- 详情页从 `AI_PROVIDERS` 取 `providerInfo`，并用三个布尔量决定按钮：`[id]/page.js:504-507` 的 `isOAuth` / `supportsApiKeyAuth` / `hasDualAuthModes`（`:594`）。
- OAuth 入口：`[id]/page.js:2666` 的锁形按钮 → `triggerOAuthConnection()`（`:191-204`）→ `openOAuthConnection()`（`:180-189`）→ `OAuthModal`。
- API Key 入口：`[id]/page.js:2717-2724` 的 `Add Connection` / `Add API Key` → `AddApiKeyModal`（`:3094-3110`）。
- 表单字段：`AddApiKeyModal.js:34-41` 固定 `name/apiKey/defaultModel/priority/proxyPoolId/ollamaHostUrl`；`:88-107` 组装 `providerSpecificData`（Azure / Cloudflare / region / Ollama）；`:109-120` 先调 `POST /api/providers/validate` 试连；`:159-167` 把结果交给 `onSave`。
- 保存：`[id]/page.js:1536-1567` 的 `handleSaveApiKey()` → `POST /api/providers`。后端只接受 APIKEY/FREE_TIER/双 auth/兼容节点等类型（`src/app/api/providers/route.js:141-157`），创建时写入 `authType:"apikey"` 并加密（`route.js:215-231`）。
- 保存前的风险提示：当前只有详情页展示 `deprecationNotice`（`[id]/page.js:2270`）和确认弹窗（`:3267`），**没有「必须先确认才能保存」的门槛**。

### 1.6 OAuth 路由与回调

- 动态路由：`src/app/api/oauth/[provider]/[action]/route.js`。`GET authorize`（`:100-143`）生成授权 URL 与 PKCE/state；`GET start-proxy`（`:146-163`，含 trae/trae-cn）启动本地回调；`GET device-code` 处理设备码；`POST exchange`（`:440-653`）换票并落库。
- provider 适配表：`src/lib/oauth/providers/index.js:76-110` 把 provider 名映射到适配模块；`:121-128` 取适配器；`:137-163` 生成 authData；`:168-190` 换票。
- 适配模块负责：`flowType`（authorization_code / PKCE / device_code）、`buildAuthUrl`、`exchangeToken`、`postExchange`、`mapTokens`。示例：`src/lib/oauth/providers/trae.js` 的 `prepareConfig`（`:449-470`）、`exchangeToken`（`:477-506`）、`mapTokens`（`:525-563`）。
- 回调页：`src/app/callback/page.js:11-38` 读取 `code/token/state/error`，只向同源 opener 或 `http://localhost:1455` 投递 `postMessage`（`:40-90`），避免把 code/state 泄露给任意 opener。
- 本地回调代理：`src/lib/oauth/utils/server.js:17-100` 是通用 loopback server；`:440-549` 是 Trae 专用单例（`registerTraeSession` / `getTraeSessionStatus` / `startTraeProxy`），按 `TRAE_CONFIG.callbackPath` 收回调。
- 落库：exchange 成功后 `createProviderConnection({ provider, authType, ...tokenData, expiresAt, testStatus:"active" })`（Trae 分支 `route.js:562-590`；通用分支 `:634-653`）。OAuth 行的 `accessToken/refreshToken/expiresAt/providerSpecificData` 全部来自 `mapTokens`。

### 1.7 凭据存储与加密

- 表结构：`providerConnections` 只有 `id/provider/authType/name/email/priority/isActive/data/createdAt/updatedAt`（`src/lib/db/schema.js:34-52`），其余字段都在 `data` JSON 里。
- 读写透明加密：`connectionsRepo.js:49-77` 读时 `decryptConnectionData`，`:79-99` 写时 `encryptConnectionData`；任何调用方都不需要感知加密。
- 加密字段：顶层固定四个 `accessToken/refreshToken/idToken/apiKey`（`credentialCipher.js:46`）；`providerSpecificData` 内按键名正则 `/(token|secret|password|cookie|credential|api[-_]?key|proxyurl)/i` 命中即加密（`:53`）。
- 密钥：优先 `CREDENTIAL_SECRET`，否则 `$DATA_DIR/credential-key`（0600），不存进 SQLite（`:68-94`）。
- 格式：`enc:v1:<iv>:<tag>:<ciphertext>`，AES-256-GCM（`:38-41`、`:101-129`）；未加密的旧值原样返回（`:110-112`）。
- 不可解密：读取时抛出 `CredentialCryptoError`，`rowToConn` 把它降级成 `testStatus:"unavailable"` + `lastError`，并把密文挂在 `__unreadableCredentials` 上防止被写空（`connectionsRepo.js:53-64`、`credentialCipher.js:186-259`）。
- 出站脱敏：`GET /api/providers` 把 `apiKey/accessToken/refreshToken/idToken/__unreadableCredentials` 全部置空，只回 `hasAccessToken` 等布尔量（`src/app/api/providers/route.js:78-113`）。

### 1.8 `/v1/models` 如何过滤

`buildModelsList(kindFilter)`（`src/app/api/v1/models/route.js:362-1037`）的顺序：

1. 只取 `isActive !== false` 的连接（`:377-379`）；DB 不可用才回退全量静态目录（`:505-507`、`:635-666`）。
2. combo 先入列（`:602-633`），按 `settings.comboCardOrder` 排序。
3. 每个连接：`providerMatchesKinds`（`:703`）→ `enabledModels` 或静态模型（`:712-734`）→ live resolver 覆盖（`:745-765`）→ 合并自定义模型/别名（`:782-830`）→ 逐模型 kind、禁用、capabilities、上下文长度（`:835-901`）。
4. noAuth 静态出口（`:933-969`）与孤儿自定义模型（`:975-1025`）单独补齐。
5. 最终按 provider 卡片顺序稳定排序并去重（`:1026-1036`）。
6. `GET` 层再做 API Key 白名单过滤（`allowedModels` / `allowedCombos`，`:1056-1096`），支持通配与「只写模型名不带前缀」的匹配（`:1081-1088`）。

因此：**一个模型出现在 `/v1/models` ≠ 它一定能调**，只代表它在静态目录/勾选/live 目录里。TeleAgent 的「目录一致」要求必须靠额外的目录校验来保证（见 TA-REQ-006）。

### 1.9 聊天调用链（补充）

`POST /v1/chat/completions`（`src/app/api/v1/chat/completions/route.js:34-38`）→ `handleChat`（`src/sse/handlers/chat.js:40-41`）→ 鉴权与模型解析（`:49-109`）→ `getProviderCredentials()`（`src/sse/services/auth.js:337-430`，按优先级/模型锁/冷却选连接）→ `parseModel()`（`open-sse/services/model.js:14-18`、`:34-46`）→ `handleChatCore()`（`open-sse/handlers/chatCore.js:78`）。`chatCore` 决定 `sourceFormat` 与 `targetFormat`（`:99-128`）、翻译（`:248`）、取执行器（`:375`）、执行；401/403 时刷新并重试（`:500-553`）。

### 1.10 哪些是通用能力，哪些每个供应商都得单写

| 能力 | 通用 | 单写 | 证据 |
|---|---|---|---|
| 供应商卡片/详情页/模型管理 | ✅ |  | `[id]/page.js:504-507`、`:564` |
| API Key 表单与试连 | ✅ |  | `AddApiKeyModal.js:34-167` |
| 凭据加密与出站脱敏 | ✅ |  | `credentialCipher.js:46-53`、`providers/route.js:78-113` |
| `/v1/models` 聚合与白名单 | ✅ |  | `models/route.js:362-1096` |
| 账号选择、冷却、needs-reauth | ✅ |  | `auth.js:337-430`、`accountFallback.js:348-368` |
| 401/403 刷新重试 | ✅ |  | `chatCore.js:500-553` |
| registry 条目 |  | ✅ 一份 | `REGISTRY_TEMPLATE.js:16-99` |
| 特殊 executor |  | ✅ 按需 | `executors/index.js:50-118` |
| OAuth 登录/换票/刷新 | 骨架通用 | ✅ 适配器 | `oauth/providers/index.js:76-110` |
| 模型目录内容 | 机制通用 | ✅ 数据/解析器 | `providers/index.js:40`、`models/route.js:41-231` |
| 设备指纹/版本号/特殊头 |  | ✅ | `trae.js:11-32`、`default.js:43-52` |

### 1.11 两条完整链路对照

#### A. OAuth 型：Trae（自定义 JWT + 粘贴 token 降级）

1. **常量**：`open-sse/providers/registry/trae.js:7-15` 声明 `category:"oauth"`、`authModes:["oauth"]`；`:24-49` 传输与区域；`:51-65` OAuth 元数据；`:66-118` 模型（注释说明 INTL `model_list` 返回 403，只能静态维护）。
2. **UI**：`category` 使它进入 `OAUTH_PROVIDERS`（`src/shared/constants/providers.js:77`）；详情页 `isOAuth` 为真（`[id]/page.js:506`），点锁形按钮打开 `OAuthModal`（`:2666`）。
3. **登录方式**：`OAuthModal.js:11` 把 trae 列入本地回调代理；`:22-30` 为它提供「粘贴 Cloud-IDE-JWT」降级；`:62-64` 在 `browser` / `paste-token` 间切换。
4. **授权**：`/api/oauth/trae/start-proxy`（`oauth/[provider]/[action]/route.js:151-154`）启动 `startTraeProxy()`（`oauth/utils/server.js:466-549`）；授权 URL 由 `src/lib/oauth/providers/trae.js:127-200` 生成；设备上下文/版本号在 `:9-32`。
5. **换票**：`POST /api/oauth/trae/exchange`（`route.js:562-590`）→ `exchangeTokens()` → `trae.exchangeToken`（`trae.js:477-506`）→ `mapTokens`（`:525-563`）返回 `accessToken`、`refreshToken`、`expiresIn` 与 `providerSpecificData`（`site/region/appVersion/userId` 等）。
6. **落库**：`createProviderConnection` 写 `authType:"oauth"`；`providerSpecificData` 里的 `appVersion` 等非密字段明文，token 加密（`credentialCipher.js:46-53`）。
7. **执行**：`open-sse/executors/trae.js:200` 的 `TraeExecutor`，`:231-245` 发 `Authorization: Cloud-IDE-JWT <jwt>`；因此不能走通用 `DefaultExecutor`。
8. **刷新**：`open-sse/services/tokenRefresh/providers.js:226` 注册 `trae`（`:228` 为 `trae-cn`）；`chatCore.js:500-553` 在 401/403 时调用并持久化。
9. **模型目录**：静态表（`registry/trae.js:86-118`）；`/v1/models` 走「已连接 + 静态目录」分支（`models/route.js:702-734`）。
10. **单写清单**：registry 条目、OAuth 适配器、专用 executor、刷新函数、静态模型目录、站点/版本常量（`src/lib/oauth/constants/oauth.js:201-268`）。

#### B. API Key 型：DeepSeek（标准 OpenAI 兼容）

1. **常量**：`open-sse/providers/registry/deepseek.js:4-63`；`:21` `category:"apikey"`；`:22-27` 单一 baseUrl；`:30-42` 多端点（openai / claude 各一条，按客户端格式直连）；`:43-59` 模型表。
2. **UI**：进入 `APIKEY_PROVIDERS`（`providers.js:78`）；详情页 `supportsApiKeyAuth` 为真（`[id]/page.js:507`），`Add Connection` 打开 `AddApiKeyModal`（`:2717-2724`）。
3. **表单**：`AddApiKeyModal.js:34-41` 填 name/key/priority；`:109-120` 先调 `/api/providers/validate`；`:159-167` 交给 `handleSaveApiKey`。
4. **落库**：`POST /api/providers`（`src/app/api/providers/route.js:123-247`）校验 provider 属于 APIKEY 等允许集合（`:141-157`），写 `authType:"apikey"`、`apiKey` 加密（`:215-231`）。
5. **执行**：`executors/index.js:122-126` 没有 `deepseek` 专用项 → `DefaultExecutor`；URL 直接取 registry `baseUrl`（`default.js:143-149`）；鉴权用默认 bearer（`default.js:14-21`、`:163-169`）；多端点由 `chatCore.js:107-128` 的 `resolveTransport()` 按 `sourceFormat` 选择。
6. **模型目录**：静态表（`registry/deepseek.js:43-59`）；`/v1/models` 输出 `deepseek/<id>`（`models/route.js:702-734`、`:845-849`）；模型别名解析由 `open-sse/services/model.js:14-18` 完成。
7. **刷新**：无 refresh token；API Key 不刷新，401 直接进入错误映射（`chatCore.js:500-553` 只在有 refresh 能力时生效）。
8. **单写清单**：只有 registry 条目；执行器、表单、加密、模型聚合全部复用通用能力。

**对照结论**：API Key 型供应商的成本集中在一份 registry 条目；OAuth/逆向型供应商的成本集中在「登录 + 换票 + 刷新 + 专用执行器 + 目录维护」五处。TeleAgent 属于后者。

---

## 2. 需求条目（可判定）

> 判定口径：每条都给出「现状 / 期望 / 边界与禁止项 / 验收方法 / 依赖」。验收环境默认指：本机启动 10Router，已登录仪表盘，可访问上游网络（或按条目要求断网/模拟错误）。

### TA-REQ-001 接入形态与能力范围

- **现状**：除本文外，仓库内没有 TeleAgent 相关代码或配置（`git grep -i teleagent` 在本文提交前无命中）；供应商接入只有 registry 一条正路，自定义兼容节点无法承载 OAuth/特殊头/设备字段。
- **期望**：以**内置供应商**接入，id 为 `teleagent`（kebab-case、唯一，遵循 `REGISTRY_TEMPLATE.js:18`）；`category` 与实际鉴权方式一致；只声明聊天能力；`/dashboard/providers` 出现卡片，详情页可管理连接与模型。
- **边界与禁止项**：不得用 `openai-compatible-*` 自定义节点冒充；不得声明未实现的能力（图像/TTS/embedding 等）；不得让 `/v1/models` 暴露无法聊天的模型。
- **验收方法**：
  1. 重启后 `/dashboard/providers` 出现 TeleAgent 卡片，分类与 `authModes` 一致。
  2. `GET /v1/models` 只出现 `teleagent/...` 聊天模型；`POST /v1/images/generations` 等未声明端点返回明确「不支持」而不是 500。
  3. 删除连接后列表与 `/v1/models` 中 TeleAgent 条目消失（非 noAuth 静态出口）。
- **依赖**：D-01。

### TA-REQ-002 凭据获取双路径与用户自选

- **现状**：现有连接入口是单一表单或 OAuth 弹窗（`OAuthModal.js:54-119`、`AddApiKeyModal.js:12-27`），没有「先选路径再进入步骤」的选择页；TeleAgent 当前只有手工粘贴 operationToken/Cookie 的签到连接（见设计文档 §1.2）。
- **期望**：提供**两条并列主路径**，由用户在选择页显式选定，二者不存在默认顺序、也不存在自动降级：
  - 路径 A「浏览器登录」：桌面壳打开独立登录窗并捕获登录态；纯浏览器/远端进入同一路径的书签捕获子模式（子模式不算第三条主路径）。
  - 路径 B「从本机客户端读取」：读取本机已登录客户端数据；仅「10Router 与客户端同机且客户端可读」时可用。
  - 选择页同时展示两条路径及各自前置条件/不可用原因；风险同意在选择页统一完成，两条路径共用同一条同意记录。
  - **不自动回退**：任一方向失败都停留在当前路径报明确错误，并提供一键「改用浏览器登录」/「改用从本机客户端读取」；一键切换保留已勾选的风险同意与当前上下文。B 读取失败时不得自动打开登录窗，A 失败时不得自动读取本机文件。
  - 两条路径最终写入同一套连接字段，仅以 `authMethod`/来源标记区分。
- **边界与禁止项**：禁止实现成「先试 A、失败自动 B」或「先试 B、失败自动 A」；禁止在用户未选择时自动打开窗口或读取本机文件；禁止把路径 A 的书签子模式算作第三条主路径；不得绕过 TA-REQ-009 的知情同意；不得把 operationToken 当 SSO JWT 使用；不得把一种路径得到的值静默写进另一种字段。
- **验收方法**：
  1. 打开连接弹窗 → 先出现选择页，两张路径卡都可点，且未默认选中任一路径；风险未勾选时两张卡都不可进入。
  2. 选择 B 且本机无客户端/文件被占用/解密失败 → 页面停留在 B 的错误态，**未弹出登录窗口**；错误文案含「改用浏览器登录」，点击后进入 A，且风险同意仍保留。
  3. 选择 A 且窗口打开失败或未捕获到登录态 → 页面停留在 A 的错误态，**未读取本机客户端文件**（服务端日志/探针无本机路径读取记录，且不出现 B 的结果码）；提供「改用从本机客户端读取」。
  4. 两条路径各完成一次连接 → `provider/authType` 一致，`providerSpecificData.authMethod` 可区分；`/v1/models` 与聊天均可用。
  5. 关闭任一路径的开关（若提供配置）→ 该卡置灰并显示原因，另一条仍可用。
- **依赖**：设计文档 `docs/zh-CN/design-teleagent-provider.md`（a11ec847）、D-07。

### TA-REQ-003 SSO JWT 与 operationToken 分离存储

- **现状**：连接密文字段固定为 `accessToken/refreshToken/idToken/apiKey`（`credentialCipher.js:46`），`providerSpecificData` 内按正则匹配（`:53`）；现有 OAuth 的 `mapTokens` 把访问令牌统一放 `accessToken`（如 `trae.js:539-542`），刷新会覆盖该字段（`chatCore.js:507-517`）。
- **期望**：SSO JWT 与 operationToken 必须是**两个独立字段**，可分别写入、读取、刷新、失效；刷新 SSO JWT 不得改动 operationToken，反之亦然；任一缺失/过期时，错误信息必须点名是哪一个；导出/导入/备份必须同时携带两者；仪表盘只显示「已配置/未配置」，不显示明文。
- **边界与禁止项**：禁止合并进同一字段；禁止用前缀/长度猜类型；禁止只加密其中一个；禁止在日志、请求详情、错误文案中回显任一 token；两者都不得作为 `name/email` 等非密字段保存。
- **验收方法**：
  1. 建连接后直接查 SQLite `providerConnections.data`：两个值都存在、都以 `enc:v1:` 开头、明文不同。
  2. 只触发 SSO JWT 刷新：operationToken 的密文与明文均不变。
  3. 手工删除 operationToken：下一次调用返回的错误文案包含 `operationToken`（或等价明确标识），不是笼统 401。
  4. `GET /api/providers` 响应中两者均为 `undefined` 或布尔标记。
  5. 导出再导入后两值仍不同且均可调用。
- **依赖**：D-01、D-06。

### TA-REQ-004 deviceId / installId 持久化

- **现状**：Trae 的 `device_id` 由 `loginTraceID` 派生、`machine_id` 每次随机（`src/lib/oauth/providers/trae.js:14-32`），并未作为长期身份持久化；Kimi 则把 `deviceId` 存进 `providerSpecificData` 并在请求头复用（`open-sse/executors/default.js:45-46`、`:363-381`）。
- **期望**：`deviceId` / `installId` 在首次建立连接时生成并持久化；此后所有请求、token 刷新、连接编辑、服务重启都复用同一值；导出/导入后保持不变；如产品允许「重置设备标识」，必须提供显式入口并先提示风控影响。
- **边界与禁止项**：禁止每次请求随机生成；禁止在刷新时重新生成；除非架构确认上游允许多账号共用，否则不得让不同账号共享同一设备标识；不得把标识当秘密加密后又不便排障（可作为非密元数据，但不在 UI 明文展示）。
- **验收方法**：
  1. 抓取首次与第二次请求（中间重启 10Router）→ 上游收到的设备标识一致。
  2. 触发一次 token 刷新 → 标识不变。
  3. 修改连接名称/优先级 → 标识不变。
  4. 执行重置（若提供）→ 之后的请求使用新值，旧值不再出现；重置前有风险提示。
  5. 导出/导入到另一实例 → 标识一致。
- **依赖**：D-03。

### TA-REQ-005 appVersion 可配置

- **现状**：Trae 把客户端版本按站点写死在常量里（`src/lib/oauth/constants/oauth.js:201-268`：`appVersions {cn:"3.4.15", intl:"3.6.4"}`、`defaultAppVersion:"3.6.4"`），并在登录上下文与连接元数据中携带（`src/lib/oauth/providers/trae.js:11-13`、`:29`、`:558`）。
- **期望**：TeleAgent 的 `appVersion` 默认值等于架构调研确认的官方客户端版本；允许在不改代码的前提下修改（registry 常量或设置项均可），修改后下一次上游请求生效；非法值（空、非版本号、超长）应被拒绝并回退默认；不同站点/区域可配置不同值。
- **边界与禁止项**：不得把用户输入直接拼进 URL/Header 而不校验；不得每次请求重新拉取远端配置导致结果不确定；默认值变更必须记录依据（版本号 + 来源 + 日期）。
- **验收方法**：
  1. 把配置改为合法值 `X` → 抓包确认下一个请求携带 `X`；重启后仍为 `X`。
  2. 输入空值/非法值 → 保存被拒或回退默认，且 UI 有提示。
  3. 恢复默认 → 请求回到默认值。
  4. 默认值与参考资料/官方客户端一致，文档中有出处。
- **依赖**：D-04。

### TA-REQ-006 模型目录与实际可调能力一致

- **现状**：`/v1/models` 的 TeleAgent 同类供应商通常走静态目录（机制见 `models/route.js:702-734`）；Trae 因 INTL `model_list` 403 只能静态维护（`registry/trae.js:66-67`）；live resolver 是按 provider 注册的（`models/route.js:41-231`）。
- **期望**：`/v1/models` 中 teleagent 的每个 LLM 模型，在已连接账号的权限内必须能成功发起一次最小聊天请求；不可调用的模型不得出现。若上游提供目录接口，以其为准并支持刷新；若只能静态维护，必须标注目录来源与复核日期，并提供后台刷新/导入入口（若架构允许）。
- **边界与禁止项**：429/额度不足/网络超时不算目录不一致；401/403 无权限、404 model not found、400「模型参数不支持」算不一致；不得把官方客户端可见但 API 不可调的模型列为可调；不得把 combo 伪装成模型；不得在账号断开后继续暴露其模型（`noAuth` 静态出口不适用于 TeleAgent）。
- **验收方法**：
  1. 脚本遍历 `/v1/models` 的每个 `teleagent/*`，发最小请求（`max_tokens:1`、`stream:false`）；任何 401/403/404/400-model 即判定失败。
  2. 上游目录发生变化后，执行刷新 → `/v1/models` 同步变化；未刷新时保持旧列表且标注复核日期。
  3. 禁用某个模型（`disabledModels`）→ 列表与调用同时拒绝。
  4. 断开/停用连接 → 列表不再出现该供应商模型。
- **依赖**：D-05。

### TA-REQ-007 上游错误与额度提示

- **现状**：通用错误映射在 `open-sse/config/errorConfig.js:4-35`（401/403/429）；冷却与模型锁在 `open-sse/services/accountFallback.js:139-200`；needs-reauth 在 `:348-368`；`chatCore` 会解析上游错误并记录（`chatCore.js:556-580`）；仪表盘有额度文案翻译（`[id]/page.js:72-89`）。
- **期望**：TeleAgent 的上游错误必须映射成可行动文案，至少区分五类：①凭据无效/过期；②无该模型权限；③额度用尽（含重置时间）；④风控/账号受限；⑤上游临时故障。响应体保留脱敏后的上游原文；连接状态（`needs-reauth` / 冷却 / 模型锁）与文案一致；不得把额度不足降级成 500。
- **边界与禁止项**：不得对 401/403 无权限做自动重试风暴；429 可退避但需有上限；不得跨供应商自动换号掩盖 TeleAgent 的额度问题（用户显式配置的 combo 除外）；不得在文案中承诺「不会封号」。
- **验收方法**：
  1. 分别用过期凭据、无权限账号、额度耗尽账号请求 → HTTP 状态、错误 `type/code`、文案符合映射表。
  2. 上游给出重置时间时，`Retry-After` 或文案包含该时间。
  3. 仪表盘连接行状态与 `/v1` 返回一致（needs-reauth / 冷却中 / 可用）。
  4. 日志与请求详情中 token 已脱敏（grep 原文无命中）。
- **依赖**：D-01（错误码语义）、D-10。

### TA-REQ-008 token 过期与重新授权

- **现状**：已有主动刷新（`open-sse/services/tokenRefresh.js`）、401/403 刷新重试与并发去重（`chatCore.js:500-553`、`tokenRefresh/dedup.js:1-35`）、刷新失败标记 needs-reauth（`tokenRefresh/providers.js:91-98`、`accountFallback.js:348-368`）；部分供应商详情页有重新授权按钮（`[id]/page.js:1782-1791`）。
- **期望**：SSO JWT 在过期前按提前量主动刷新；刷新失败/被撤销时连接标记 `needs-reauth`，`/v1` 返回「需重新授权」，仪表盘出现重新授权入口；重新授权更新**同一条连接**（不新建重复行）并清除旧错误；并发请求只触发一次刷新；operationToken 的过期处理与 SSO JWT 分开，不得互相连带清除。
- **边界与禁止项**：刷新失败后不得无限重试；不得把新旧凭据写成两条连接；不得在重新授权成功后继续使用旧 token；刷新 token 轮换时必须持久化新值（否则下一次必失败）。
- **验收方法**：
  1. 把 SSO JWT 设为 1 分钟后过期，并发发 10 个请求 → 只发生一次刷新，全部成功。
  2. 把 refresh 凭据改为无效 → 请求返回 needs-reauth，连接行状态正确。
  3. 重新授权 → connection id 不变，错误状态清除，模型可调；重启后仍可用。
  4. 单独让 operationToken 过期 → 只提示 operationToken 需更新，SSO JWT 不被清除。
- **依赖**：D-01、D-06。

### TA-REQ-009 逆向协议封号风险知情同意

- **现状**：已有统一风险文案 `RISK_NOTICE`（`src/shared/constants/providersDisplay.js:4`），并在详情页渲染（`[id]/page.js:2270`）；但保存凭据前**没有强制确认**，文案可以完全不被看到。
- **期望**：在保存 TeleAgent 凭据前（任一获取方式），必须展示风险说明并要求用户明确确认；文案至少包含：非官方授权、可能违反服务条款、账号可能被限制或封禁、风险自担；确认后才能写入凭据；取消则不得落库；重新授权时再次展示（可简化）；风险文案需标注版本号，便于后续变更追溯。
- **边界与禁止项**：不得只放在页面角落或默认勾选；不得用「稳定可用」等措辞淡化风险；不得做成全局一次性确认（新账号/新连接仍需）；文案定稿需产品/法务确认，工程不得自行改写核心承诺。
- **验收方法**：
  1. 全新实例首次连接 → 未确认时保存按钮不可用或保存被拒；确认后成功。
  2. 取消确认 → `providerConnections` 无新增行。
  3. 文案包含「非官方 / 服务条款 / 限制 / 封禁 / 自担风险」关键词，并显示版本号。
  4. 重新授权时再次出现确认（可勾选「已知悉」）。
  5. 若做留痕：记录时间、文案版本、连接 id，可在导出中核对。
- **依赖**：D-08、法务评审。

### TA-REQ-010 凭据加密与脱敏继承

- **现状**：加密机制已存在（见 1.7），但 `providerSpecificData` 只按键名正则覆盖（`credentialCipher.js:53`）；`GET /api/providers` 会剥掉已知 secret（`providers/route.js:103-106`）。架构文档仍写「明文持久化」（`docs/zh-CN/ARCHITECTURE.md:553`），与代码不一致。
- **期望**：TeleAgent 新增的任何秘密（SSO JWT、operationToken、设备密钥、Cookie）必须落在加密字段或被嵌套正则覆盖；日志、请求详情、普通导出不得出现明文；密钥缺失/变更时不得静默清空凭据，必须显示「凭据不可读」。
- **边界与禁止项**：不得把秘密放进 `name/email` 或正则覆盖不到的 `providerSpecificData` 键；不得在错误消息中回显 token；不得为了排障关闭加密。
- **验收方法**：
  1. 建连接后对 SQLite 文件全文 grep SSO JWT / operationToken 原文 → 无命中。
  2. `GET /api/providers`、日志、请求详情 grep → 无命中。
  3. 换用错误的 `CREDENTIAL_SECRET` 启动 → 连接显示 `Credentials unreadable`，而不是空凭据（`connectionsRepo.js:53-64`）。
  4. 用正确密钥恢复 → 凭据仍可用（密文未被写空）。
- **依赖**：安全评审；与 C-01 一并修正文档。

### 验收项增量

| 验收 ID | 对应需求 | 判定 | 方法 |
|---|---|---|---|
| ACC-TA-001 | TA-REQ-001 | 供应商出现且只声明聊天 | 列表页 + `/v1/models` + 未声明端点 |
| ACC-TA-002 | TA-REQ-002 | 两条主路径并列、用户自选；失败不自动切换 | 选择页未默认选中 + B 失败不开窗 + A 失败不读本机 + 一键切换保留同意 |
| ACC-TA-003 | TA-REQ-003 | 两 token 独立存储、互不覆盖 | 查 DB 密文 + 单刷一个 + 删除一个 |
| ACC-TA-004 | TA-REQ-003 | 出站不泄露 token | `GET /api/providers` + 日志 grep |
| ACC-TA-005 | TA-REQ-004 | 设备标识跨重启/刷新稳定 | 抓包两次 + 重启 + 刷新 + 导出导入 |
| ACC-TA-006 | TA-REQ-005 | appVersion 可改且生效 | 改配置 + 抓包 + 非法值回退 |
| ACC-TA-007 | TA-REQ-006 | 列表模型全部可调 | 遍历最小请求 |
| ACC-TA-008 | TA-REQ-006 | 目录刷新与断开同步 | 刷新目录 + 停用连接 |
| ACC-TA-009 | TA-REQ-007 | 五类错误映射正确 | 过期/无权限/额度/风控/故障 |
| ACC-TA-010 | TA-REQ-008 | 刷新去重与 needs-reauth | 并发 10 请求 + 无效 refresh + 重授权 |
| ACC-TA-011 | TA-REQ-009 | 未确认不得落库 | 新实例 + 取消 + 文案关键词 |
| ACC-TA-012 | TA-REQ-010 | 落库与日志无明文 | DB/日志/错误密钥三查 |

---

## 3. 待拍板、依赖与风险

### 3.1 待拍板清单

| ID | 问题 | 影响 | 建议由谁拍板 |
|---|---|---|---|
| D-01 | SSO JWT 与 operationToken 的真实语义、有效期、可刷新性、是否绑定设备 | 决定 TA-REQ-003/007/008 的可行边界 | 架构调研 + 产品 |
| D-02 | ~~原「单一首选路径」~~ **已拍板（2026-12-18，设计文档 a11ec847）**：浏览器登录与从本机客户端读取两条主路径并存，由用户在选择页自选；失败不自动回退，给一键切换 | 原问题关闭；TA-REQ-002 已按此改写 | 产品（已完成） |
| D-03 | deviceId/installId 的粒度：每安装 / 每账号；是否允许用户重置 | 决定 TA-REQ-004 的存储键与重置入口 | 产品 + 架构 |
| D-04 | appVersion 默认值来源与更新节奏（随版本固定 / 用户可改 / 远端配置） | 决定 TA-REQ-005 的配置位置与发布流程 | 产品 |
| D-05 | 模型目录来源：上游是否有目录接口；无接口时静态目录的维护人与复核周期 | 决定 TA-REQ-006 的实现与验收频率 | 架构 + 产品 |
| D-06 | operationToken 单独存储后，哪类请求用哪个 token（目录/会话/心跳） | 决定字段契约与刷新策略 | 架构 |
| D-07 | 是否允许「只有 operationToken、没有 SSO JWT」的半残连接 | 决定 TA-REQ-002/003 的必填校验 | 产品 |
| D-08 | 风险告知是否需要留痕（时间/版本/连接 id），以及文案定稿 | 决定 TA-REQ-009 的验收强度 | 产品 + 法务 |
| D-09 | 是否允许同机多账号、账号上限、是否共享设备标识 | 影响风控与账号切换策略 | 产品 |
| D-10 | TeleAgent 额度/计费是否进入 10Router usage 与定价表；无价时如何展示 | 影响 TA-REQ-007 与用量页 | 产品 |

### 3.2 依赖架构调研结论

1. 登录链路：授权端点、回调方式、PKCE/state 是否必需、是否需要本地回调端口。
2. 凭据链路：SSO JWT 与 operationToken 的获取顺序、刷新方式、过期错误码。
3. 身份链路：deviceId/installId 的生成规则、服务端是否校验、变更后果。
4. 协议链路：聊天请求的最小字段集、流式格式、工具调用/思考字段是否支持。
5. 目录链路：是否存在模型目录接口；每个模型的权限判定方式。
6. 错误链路：额度不足、风控、封禁的稳定错误码/文案。
7. 参考实现的许可与维护状态（两个开源仓库），以及上游是否已封堵其手法。

以上任一未定，对应需求的「实现方式」就不能定；但本文的外部可观察验收标准仍成立。

### 3.3 风险

| ID | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R-01 | 逆向协议触发上游风控/封号 | 用户账号损失、口碑 | TA-REQ-009 强制知情同意；限速；不自动重试风暴 |
| R-02 | SSO JWT / operationToken 误合并或互相覆盖 | 掉登录、难排障 | TA-REQ-003 独立字段 + 单刷验收 |
| R-03 | deviceId 漂移被判定为新设备 | 登录失效/风控 | TA-REQ-004 持久化 + 重启/刷新验收 |
| R-04 | appVersion 过期被上游版本闸门拒绝 | 全量不可用 | TA-REQ-005 可配置 + 默认值来源记录 |
| R-05 | 模型目录漂移（新增/下线/权限变化） | `/v1/models` 撒谎、客户端报错 | TA-REQ-006 刷新 + 复核日期 + 可调性抽检 |
| R-06 | 并发刷新导致 refresh token 轮换失效 | 账号被登出 | 复用 `tokenRefresh/dedup.js`；TA-REQ-008 并发验收 |
| R-07 | 加密密钥丢失/迁移导致凭据不可读 | 连接不可用 | 复用 `CredentialCryptoError` 处理；TA-REQ-010 验收 |
| R-08 | 消费者协议/法务禁止第三方调用 | 合规风险 | 法务评审；D-08 |
| R-09 | 参考实现被上游针对，手法随时失效 | 维护成本 | 架构侧持续跟踪；目录/错误码可配置化 |

### 3.4 文档 / 代码冲突

- **C-01**：`docs/zh-CN/ARCHITECTURE.md:553` 写「供应商密钥（API keys/tokens）明文持久化在本地 DB 中」，但代码自 issue #9 起已做 AES-256-GCM 落库加密（`src/lib/db/crypto/credentialCipher.js:1-24`、`:101-129`；`connectionsRepo.js:49-99`），且 `GET /api/providers` 会剥离 secret（`providers/route.js:78-113`）。**以代码为准**；建议另开文档修正，不在本需求文档内单方面改架构文档。
- **C-02（提示，非冲突）**：`open-sse/providers/schema.js:66-75` 的 `resolveProvider()` 注释明确「skeleton, not wired」，实际生效的是 `providers/index.js:12-21`。新增供应商时不要以为在 schema 默认值里加字段就会生效。

---

## 4. 范围外

- 不评估 TeleAgent 协议可行性、不实现登录/换票/执行器。
- 不设计交互视觉与具体文案排版。
- 不修改上游参考仓库，不引入其代码。
- 不预设字段名、接口路径、加密方式；这些由产品/架构在 D-01～D-10 拍板后进入实现设计。
