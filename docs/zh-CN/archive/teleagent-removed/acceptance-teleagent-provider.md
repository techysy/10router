> **已废弃（2026-12-19）**：TeleAgent 供应商已整体移除，本文仅作历史追溯。文中需求/验收条目（如 TA-REQ-*、ACC-TA-*）全部作废，所述代码路径、接口、配置均已删除；相对链接可能失效。

# TeleAgent 接入独立验收报告

- 分支：`local/optimizer-v1.8.7-new`
- **第二轮复验提交：`a43cc014`**（修复提交，2026-12-18）
- 推送时远端已前进到 `0314432`；`a43cc014..0314432` 的 17 个文件差异不涉及 `teleagent`、`errorRedaction`、`/v1/models`、`connectionsRepo`，本轮结论仍适用
- 第一轮验收提交：`1a53ca0e`（保留原始结论作对照）
- 对照基线：`48064f84`（第一轮；当前仓库为单提交快照，已无该对象，第二轮改按修复项回归）
- 需求依据：[requirements-teleagent-provider.md](./requirements-teleagent-provider.md)
- 设计依据：[design-teleagent-provider.md](./design-teleagent-provider.md)
- 实施方案：[implementation-teleagent-provider.md](./implementation-teleagent-provider.md)
- 执行日期：2026-12-18
- 执行方式：静态审阅 + 独立复跑（`check:open-sse`、定向测试、全量测试、`next build`）+ 真实 `next dev` 服务 + Chromium CDP + 真实 SQLite 旧库副本迁移
- 业务代码改动：无。仅新增本报告与临时验收用例（临时用例验收后已删除，未提交）

---

## 0. 第二轮复验结论（a43cc014）

本轮只验修复项，不重复第一轮已通过的门户签到/迁移/加密主干。代码层面结论：**第一轮可判定的向导、风险同意、错误脱敏、默认模型启用、纯门户降级均已修复通过；剩余只有必须真机验证的 5 项，不计失败。**

### 0.1 五个重点逐项

| # | 复验项 | 结论 | 证据 |
|---|---|---|---|
| 1 | 错误响应不再残留 token；200 JSON/SSE 不被误改 | **通过** | 统一出口 [errorRedaction.js](../../src/sse/services/errorRedaction.js#L127-L154) 被 [chat.js](../../src/sse/handlers/chat.js#L53-L58) 及 9 个多模态 handler 包裹；实测 `operationToken/operToken/accessToken/JWT/Cookie/apiKey/Authorization` 全部掩码；200 JSON 返回同一 Response，SSE 正常正文原样、仅 error 事件掩码 |
| 2 | `commit` 缺/旧 `riskNotice` 返回 400；`session-capture` 留痕 | **通过（commit）／通过（经 capture-init 的 session-capture）** | 实测无 riskNotice=400、旧版本=400、正确版本=200；`session-capture` 回写 `riskNotice{version,agreedAt,source}`。裸 `session-capture` 不经 capture-init 仍无留痕（见 0.4 残留） |
| 3 | 向导风险置灰、B probe 置灰/重新检测、失败一键切换、5/10/15 分钟超时、书签 10 分钟 | **通过（代码+浏览器）／超时未实等** | 未勾风险时 A/B 均 `disabled` 且 `opacity-50`；B 在 Linux 显示“未安装/不支持”+原因+“重新检测”且禁用；错误区有“改用浏览器登录/改用从本机客户端读取/粘贴凭据”；`armTimer` 为 A 5 分钟、书签 10 分钟、B 15 秒；书签页实测“10 分钟有效” |
| 4 | 新连接模型默认启用；纯门户 `chatEnabled=false`、不进 `/v1/models`、聊天 `TELEAGENT_SSO_MISSING` | **通过（前两项）／部分通过（聊天错误码）** | 新 SSO 连接后 `/v1/models` 立即返回 5 个 teleagent 模型；纯门户连接 `chatEnabled=false`、删除 SSO 连接后 `/v1/models` 为 0；聊天返回 401 且正文含 `TELEAGENT_SSO_MISSING`，但 JSON `error.code` 仍是 `invalid_api_key`（见 0.4 残留） |
| 5 | 真实签名/模型 id、Keychain/DPAPI、桌面壳 sessionPool、CDP 真窗口、网关 apiKey 被上游接受 | **需真机，不判失败** | 沙箱无真实账号/桌面系统/上游 key；本轮只验到代码路径与错误分支 |

### 0.2 本轮复跑

- 定向：`17` 个 TeleAgent 相关测试文件、`129` 条用例全部通过。
- 全量：`8740` 条 / `39` 失败。失败集中在 translator、live 网络、cursor 自动导入、db 并发等既有模块，**没有一条 TeleAgent 或 errorRedaction 用例失败**；当前快照无 `48064f84` 基线对象，故未做该 commit 的差集。
- `npm run check:open-sse`：PASS；`npm run build`：PASS（`next build` 编译成功，postbuild 资源复制完成）。

### 0.3 浏览器复测截图

- [未勾风险：A/B 置灰，B 显示不支持与重新检测](./assets/teleagent-acceptance/02-choose-no-risk.png)
- [勾选风险后：A 可点，B 仍因平台不支持而置灰](./assets/teleagent-acceptance/03-b-unsupported.png)
- [高级书签：10 分钟有效](./assets/teleagent-acceptance/05-bookmark-10min.png)

### 0.4 本轮剩余残留（不阻塞“代码层面通过”，但需记录）

1. **纯门户聊天错误码未透传**：响应正文含 `TELEAGENT_SSO_MISSING`，但 `error.code` 是 `invalid_api_key`；按“错误码必须为 TELEAGENT_SSO_MISSING”的严格口径只算部分通过。
2. **裸 `session-capture` 无留痕**：必须先经 `capture-init` 携带 riskNotice；直接 POST 且不带 captureId 时能创建无 `riskNotice` 的连接（需要本机 CLI token）。
3. **风险勾选跨关闭保留**：勾选 → 关闭 → 重开仍为选中；服务端每次仍要求新的 `agreedAt`，安全上不构成绕过，但“第二条连接重新确认”的 UX 仍不彻底。
4. **B 路径直接落库**：`desktop/import` 仍是读取成功后立即 upsert，没有第一轮报告里的“stash → 复核 → commit”；本轮用户未要求改，保留记录。
5. **未声明端点仍未门禁**：`imageGeneration` 仍按 provider 取凭据，没有按 `serviceKinds` 拦截；第一轮 `/v1/images/generations` 走到 teleagent 聊天执行器的问题未在本次修复范围内复核。

### 0.5 关键实测输出

```text
POST /api/oauth/teleagent/commit  (无 riskNotice)
→ 400 {"code":"TELEAGENT_RISK_NOTICE_REQUIRED", ...}

POST /api/oauth/teleagent/commit  (riskNotice.version=teleagent-risk-2020-01-01)
→ 400 同上

POST /api/oauth/teleagent/commit  (当前版本 + agreedAt)
→ 200 {created:true, connection:{chatEnabled:true,
       riskNotice:{version:"teleagent-risk-2026-12-18.1",source:"paste"}, ...}}

GET /v1/models  (刚连接完，未手工启用)
→ teleagent/chat-pro, chat-flagship, chat-flash, chat-lite, chat-nano

POST commit 纯门户（operationToken，无 SSO）
→ 200 {chatEnabled:false, hasSso:false, riskNotice:{...}}
删掉唯一 SSO 连接后 GET /v1/models → teleagent 数量 0
POST /v1/chat/completions → 401，正文含 TELEAGENT_SSO_MISSING，error.code=invalid_api_key

POST /api/oauth/teleagent/capture-init（带 riskNotice）→ captureId，TTL 10 分钟
POST /api/oauth/teleagent/session-capture → 200 riskNotice.source="browser-session"

redactSecrets(...)
→ operationToken=***; operToken=***; accessToken=***; Cookie: ***;
   apiKey=***; Authorization: *** ***
200 JSON 包装前后为同一 Response；SSE 正常 delta 原样，仅 error 事件掩码
```

### 0.6 ACC 变化（相对第一轮）

| 编号 | 第一轮 | 第二轮 |
|---|---|---|
| ACC-TA-001/006 | 部分通过/不通过 | 001 聊天模型与默认启用通过（未声明端点仍按第一轮记不通过）；006 通过 |
| ACC-TA-002/013/018/020/021 | 不通过 | 通过（置灰、原因、重检测、一键切换、超时、风险强制） |
| ACC-TA-011 | 不通过 | 通过（服务端 400 + `riskNotice` 留痕） |
| ACC-TA-012 | 部分通过 | 通过（统一错误脱敏；裸 session-capture 见 0.4） |
| ACC-TA-007/010/014/016/017 | 无法验证 | **需真机**（不判失败） |
| ACC-TA-003/005/008/009 | 部分/不通过 | 003/005 通过；008 目录刷新入口仍缺；009 402/封禁持久化未在本轮重点内重验 |

---

## 1. 第一轮结论（保留作对照）

**当前不能判定 TeleAgent 聊天“可用”。**

- 门户签到/凭据拆分/落库加密/迁移 015 的主干实现是可验证且通过的；
- 聊天链路的**签名是否被上游接受**没有真实账号与网关 apiKey，无法验证；仓库也没有录制 fixture。按实施方案 §6.3 的口径，这只能算“按自己的理解自洽”，不能算可用；
- 连接向导与设计有多处可判定的偏差：风险未勾选时卡片仍可点、B 路径不置灰、失败后没有一键切换、没有 5/10 分钟超时状态机、预览/保存未在服务端校验风险版本；
- 迁移 015 在真实旧库副本上按预期处理三类旧行，未误伤签到凭据。

**卡点（按严重度）：**

| # | 卡点 | 影响 | 证据 |
|---|---|---|---|
| B-1 | 网关 apiKey 默认空，必须由环境变量 `TELEAGENT_GATEWAY_API_KEY` 提供；真实值未知 | 聊天首请求即 `500 configuration_error`，无法上线 | [teleagent.js](../../open-sse/executors/teleagent.js#L166-L174)、[teleagentConfig.js](../../open-sse/config/teleagentConfig.js#L33-L39) |
| B-2 | 两段 HMAC 的时间戳/摘要编码/`X-Token` 取值/网关 key 来源均未经真机核对（D-16） | 若有一项不符，全量 401/40104 | [teleagentConfig.js](../../open-sse/config/teleagentConfig.js#L27-L31)、实施方案 §3.7 |
| B-3 | 风险同意只在客户端；`commit`/`session-capture`/`desktop/import` 服务端均不校验风险版本，也不写 `psd.riskNotice` | 直接调 API 可绕过同意落库；无法留痕 | [commit/route.js](../../src/app/api/oauth/teleagent/commit/route.js#L18-L65)、[teleagentConnection.js](../../src/sse/services/teleagentConnection.js#L130-L151) |
| B-4 | 三路径向导与设计状态机不符：风险未勾选时 A/B 卡仍可点、B 不置灰、无“改用另一条”按钮、无超时状态 | ACC-TA-002/013/018/021 不通过 | [TeleagentConnectModal.js](../../src/app/(dashboard)/dashboard/providers/components/TeleagentConnectModal.js#L219-L275) |
| B-5 | B 路径与桌面壳路径直接落库，没有“stash → 复核 → commit”；取消/关闭无法回收 | 违反设计 §5.1“取消不落库” | [desktop/import/route.js](../../src/app/api/oauth/teleagent/desktop/import/route.js#L48-L58)、[session-capture/route.js](../../src/app/api/oauth/teleagent/session-capture/route.js#L52-L72) |
| B-6 | 上游错误原文未脱敏，直接拼进返回给前端的 message | 若上游错误回显 token，会原样泄露 | [teleagent.js](../../open-sse/executors/teleagent.js#L125-L128)、[teleagent.js](../../open-sse/executors/teleagent.js#L329-L388) |

**已确认通过的主干：**

- `npm run check:open-sse` PASS；TeleAgent 的 `open-sse` 改动确实只有约定的 4 个文件 + 脚本生成的 `registry/index.js`，白名单与两份 AGENTS 在同一提交 `92a0f1e2` 更新。
- 定向测试 13 个文件 93/93 通过；迁移 015 在真实 SQLite 旧库副本上 6/6 通过；迁移幂等、不可解密行字节不变、签到 Cookie 未误伤。
- `providerConnections.data` 仍为 AES-GCM 加密；`GET /api/providers` 与 `/api/providers/[id]` 已剥离 `portalToken/operToken`，只回布尔量。
- 模型目录单一来源、未命中模型本地 404、仅 SSO 连接才进 `/v1/models` 的代码路径成立。

---

## 2. 验收环境与复现

- Node `v22.23.4`，npm `10.9.9`，Next.js `16.3.3`。
- 依赖：根 `npm ci` 成功。`tests/` 在 npm 10.9.9 下直接安装 `vitest@^4.0.0` 会触发 arborist `edgesOut` 崩溃；本次用 `npm install --no-save --no-package-lock vitest@4.0.0 vite@7.0.6` 固定运行器（`vitest@4.0.0` + `vite@7.3.8` 会报 `Unknown method: getBuiltins`）。这是环境限制，不是被测代码问题。
- 全量测试：HEAD 跑一次，基线 `48064f84` 用独立 worktree 跑一次，按用例全名做差集对照。
- 迁移：用 `better-sqlite3` 建真实旧库副本（`providerConnections` 表 + 4 类旧行），调用迁移 015 的 `up(db)`。
- 浏览器：`DATA_DIR=/tmp/10router-teleagent-e2e INITIAL_PASSWORD=... JWT_SECRET=... npm run dev`（端口 20128），Chromium 通过 CDP 操作并截图。
- 明确没有做的：真实网关 apiKey、真实 TeleAgent 账号登录、上游签名验收、真实模型可调性遍历、JWT 续期真伪、macOS Keychain/Windows DPAPI、真实登录态捕获、旧生产库迁移。

---

## 3. 需求与验收项逐条判定（第一轮 1a53ca0e）

> 本节保留第一轮判定；已修复项以 §0 的第二轮结论为准。

判定口径：**通过** = 有代码/测试/实测证据且符合需求；**不通过** = 实现与需求/设计冲突或关键判定缺失；**无法验证** = 需要真实账号/系统/环境，报告明确写出缺什么。

### 3.1 TA-REQ-001 接入形态与能力范围

| 判定项 | 结论 | 证据 |
|---|---|---|
| 内置供应商 id `teleagent`、category 与实际鉴权一致、只声明聊天 | 通过 | [registry/teleagent.js](../../open-sse/providers/registry/teleagent.js#L18-L53)：`category:"webCookie"`、`serviceKinds:["llm"]` |
| `/dashboard/providers` 出现卡片、详情页可管理 | 通过（代码/页面实测） | 详情页入口已改挂 `TeleagentConnectModal`：[page.js](../../src/app/(dashboard)/dashboard/providers/[id]/page.js#L219-L226) |
| `/v1/models` 只出现 `teleagent/...` 聊天模型 | 部分通过 | 手动启用后返回 5 个模型；连接后默认全部禁用，见 §3.6；[models/route.js](../../src/app/api/v1/models/route.js#L454-L459) 会过滤无 SSO 连接 |
| 未声明端点返回明确“不支持”而不是 500 | **不通过** | 实测 `/v1/images/generations` 带 teleagent 模型返回 500（进入聊天执行器并撞缺 key），未做 serviceKind 端点门禁 |
| 删除连接后列表与 `/v1/models` 消失 | 通过（代码路径 + API 实测，见 §7） | `activeConnectionByProvider` 只收 active 连接 |

### 3.2 TA-REQ-002 双路径与用户自选

| 验收方法 | 结论 | 证据 |
|---|---|---|
| 1. 先出现选择页；两卡都可点；未默认选中；风险未勾选时两卡不可进入 | **不通过** | 两卡始终可点；`startBrowser`/`importDesktop` 只在点击后 `ensureRisk()` 报错，B/C 还能先进入步骤页：[TeleagentConnectModal.js](../../src/app/(dashboard)/dashboard/providers/components/TeleagentConnectModal.js#L78-L84)、[L219-L238](#L219-L238) |
| 2. B 失败停留 B、未弹登录窗；错误含“改用浏览器登录”，点击进入 A 且保留风险同意 | **部分**：未自动弹窗通过；**没有**一键切换按钮/文案 | B 错误只显示 `DESKTOP_MESSAGES[code]`：[L19-L27](#L19-L27)、[L146-L149](#L146-L149) |
| 3. A 失败停留 A、未读本机文件；提供“改用从本机客户端读取” | **部分**：未自动读本机通过；**没有**一键切换 | 同上 |
| 4. 两路径连接后 `authMethod` 可区分 | 部分 | A 固定 `browser-session`（书签同值）；B 是 `desktop-client`（设计写 `desktop-import`）；粘贴 `paste`：[teleagentConnection.js](../../src/sse/services/teleagentConnection.js#L23-L24) |
| 5. 关闭任一路径配置 → 置灰并给原因 | 未实现（需求为“若提供配置”） | 无开关配置，卡片永远可点 |

**附加设计冲突：**

- 设计 §2.1 明确“粘贴凭据”是底部兜底，不是第三条主路径；实现把 A/B/C 做成三张等权卡片。用户任务描述称“三路径”，此处以设计原文为准记偏差，但不单独判失败。
- 设计 §4.4 允许“只有门户 token、没有 SSO JWT”的 `SSO_MISSING` 半连接；实现的 `upsertTeleagentConnection` 直接 400 `TELEAGENT_SSO_MISSING`，测试还把它固化成契约：[teleagentConnection.js](../../src/sse/services/teleagentConnection.js#L93-L99)、[teleagent-commit-route.test.js](../../tests/unit/teleagent-commit-route.test.js#L121-L130)。这会让“仅签到”连接无法通过新向导建立，只能靠迁移/旧数据存在。

### 3.3 TA-REQ-003 SSO JWT 与 operationToken 分离

| 验收方法 | 结论 | 证据 |
|---|---|---|
| 1. DB 中两值都存在、都以 `enc:v1:` 开头、明文不同 | 通过（真实旧库 + 加密单测） | [credentialCipher.js](../../src/lib/db/crypto/credentialCipher.js#L46-L53)；§5 实测 |
| 2. 只刷 SSO JWT，operationToken 不变 | 通过（代码级） | `refreshCredentials` 只返回 `accessToken/expiresIn`：[teleagent.js](../../open-sse/executors/teleagent.js#L249-L315) |
| 3. 删除 operationToken 后错误点名它 | 通过（代码级） | 签到错误点名 `operationToken`：[teleagentCheckin.js](../../src/sse/services/teleagentCheckin.js#L171-L197) |
| 4. `GET /api/providers` 两值 undefined/布尔 | 通过（测试 + 实测） | [providers/route.js](../../src/app/api/providers/route.js#L89-L125)、[providers-route-secret-stripping.test.js](../../tests/unit/providers-route-secret-stripping.test.js#L201-L281) |
| 5. 导出再导入后仍不同且可调用 | 部分 | `buildExportAccounts` 会带 `accessToken` 与整个 `providerSpecificData`，代码路径可携带两者；跨实例导入未实测 |

### 3.4 TA-REQ-004 deviceId / installId 持久化

| 判定项 | 结论 | 证据 |
|---|---|---|
| 首次生成并持久化；重启/刷新/改名复用 | 通过（代码 + 单测） | `resolveTeleagentIdentity` 已有值优先、其次客户端值、最后账号派生：[teleagentIdentity.js](../../src/sse/services/teleagentIdentity.js#L43-L61) |
| 不同账号不共享 | 通过（代码级） | `accountKey = portalUserId`；按账号派生 |
| 导出/导入保持 | 无法验证 | 未做跨实例导入实测；字段会随 `providerSpecificData` 导出 |
| 重置入口 | 未提供（v1 允许） | — |

### 3.5 TA-REQ-005 appVersion 可配置

| 验收方法 | 结论 | 证据 |
|---|---|---|
| 1. 改合法值 → 下一请求携带；重启仍生效 | 通过（代码级） | 执行器读 `psd.appVersion`：[teleagent.js](../../open-sse/executors/teleagent.js#L193-L206) |
| 2. 空/非法值被拒或回退，UI 有提示 | **部分**：会回退默认，但**没有 UI 入口与提示** | `sanitizeTeleagentAppVersion` 静默回退：[teleagentIdentity.js](../../src/sse/services/teleagentIdentity.js#L64-L69)；向导无“高级/appVersion”字段 |
| 3. 恢复默认 | 通过（代码级） | — |
| 4. 默认值与官方客户端一致且记录出处 | **不通过** | 默认 `3.0.1` 的来源注释是“沿用仓库既有 teleagentCheckin 3.0.1”，不是官方客户端版本/来源/日期：[teleagentConfig.js](../../open-sse/config/teleagentConfig.js#L23-L25) |

### 3.6 TA-REQ-006 模型目录与实际能力一致

| 验收方法 | 结论 | 证据 |
|---|---|---|
| 1. 遍历每个 `teleagent/*` 发最小请求 | **无法验证** | 无真实账号/网关 apiKey |
| 2. 目录变化后刷新同步并标注复核日期 | **不通过** | 有 `version/source/reviewedAt` 常量，但没有刷新/导入入口，详情页也不显示复核日期 |
| 3. `disabledModels` 列表与调用同时拒绝 | 通过（公共路径） | `/v1/models` 公共禁用逻辑；`chat.js` 白名单 |
| 4. 断开/停用连接后不出现 | 通过（代码 + API 实测） | [models/route.js](../../src/app/api/v1/models/route.js#L454-L459) |
| 额外：未知模型不透传上游 | 通过（代码级） | [chat.js](../../src/sse/handlers/chat.js#L442-L451) |
| 额外：连接后模型立即可见 | **不通过（默认禁用）** | 实测连接后 `/v1/models` 无 teleagent；通用“首个连接默认禁用全部内置 LLM”策略把 5 个模型全写进 `disabledModels`（[connectionsRepo.js](../../src/lib/db/repos/connectionsRepo.js#L312-L335)），需手动启用后才出现 |

**实测补充：** 手动启用后 `/v1/models` 返回 5 个模型，`context_length=200000`、`max_completion_tokens=64000`，与目录常量一致；未启用时不是代码 bug，而是产品默认策略与验收预期冲突，需要在接入层显式处理或调整验收口径。

**设计偏差：** 设计 §7.2 要求详情页显示“仅签到/暂不可聊天”和“目录复核日期”；详情页 diff 只加了连接行徽章与重新授权入口，模型区没有这些标注（`grep 仅签到|reviewedAt` 无命中）。

### 3.7 TA-REQ-007 上游错误与额度提示

| 验收方法 | 结论 | 证据 |
|---|---|---|
| 1. 五类错误按映射表返回状态/type/code/文案 | 部分通过 | 单测 8/8 通过；401/40104/40105/40109/40110/402/403/404 有分支：[teleagentErrors.test.js](../../tests/unit/teleagent-errors.test.js) |
| 2. 额度有重置时间时带 `Retry-After` 或文案 | **不通过** | 402 文案没有余额/重置时间，也没有 `Retry-After`：[teleagent.js](../../open-sse/executors/teleagent.js#L364-L371) |
| 3. 仪表盘连接状态与 `/v1` 一致 | 部分 | 连续 3 次 401 才写 needs-reauth；40109/40110 **不写封禁状态**，签到也不短路 |
| 4. 日志/详情 token 脱敏 | **不通过（错误响应路径）** | 上游 `message` 原样拼接回前端，见 §6 实测 |
| 边界：无权限不自动换号 | 通过 | `noFallback` 对 401/403 为 true |
| 边界：额度不足不降级 500 | 通过（返回 402） | — |
| 边界：模型锁 | **未实现** | 403/404 只返回错误，不写模型锁；同模型可反复打上游 |
| 边界：签到在封禁后停止 | **未实现** | [teleagent-checkin/route.js](../../src/app/api/usage/[connectionId]/teleagent-checkin/route.js) 无封禁短路 |

### 3.8 TA-REQ-008 token 过期与重新授权

| 验收方法 | 结论 | 证据 |
|---|---|---|
| 1. 并发 10 请求只刷一次 | 无法验证（真实 refresh）；代码走通用 `tokenRefresh` dedup | [tokenRefresh.js](../../src/sse/services/tokenRefresh.js#L430-L437) |
| 2. refresh 无效 → needs-reauth + 行状态 | 通过（通用路径 + 代码） | `isUnrecoverableRefreshError` → `markConnectionNeedsReauth` |
| 3. 重新授权不新建重复行、清错误、重启可用 | 通过（单测：同账号归并 + `resetErrorState`） | [teleagent-commit-route.test.js](../../tests/unit/teleagent-commit-route.test.js#L106-L119)；[teleagentConnection.js](../../src/sse/services/teleagentConnection.js#L153-L175) |
| 4. operationToken 单独过期不清 SSO | 通过（代码级） | 签到失败只提示门户凭据 |
| 边界：不要无限重试 | 通过（执行器 `retry:0` + 3 次 401 熔断） | [teleagentConfig.js](../../open-sse/config/teleagentConfig.js#L101-L109) |

### 3.9 TA-REQ-009 风险知情同意

| 验收方法 | 结论 | 证据 |
|---|---|---|
| 1. 未确认时保存按钮不可用或保存被拒 | **不通过（服务端）** | 向导按钮未 disabled；`commit` 不接收/校验风险版本，直接 POST 可落库：[commit/route.js](../../src/app/api/oauth/teleagent/commit/route.js#L18-L54) |
| 2. 取消确认 → 无新增行 | 部分 | 粘贴路径关闭弹窗不落库；B 路径/桌面壳一旦执行成功已落库，取消无法回收 |
| 3. 文案含关键词并显示版本号 | 部分 | 含“非官方/服务条款/封禁/自行承担”；版本显示的是**模型目录版本** `2026-12-18.1`，不是风险文案版本 `teleagent-risk-2026-12-18.1`：[TeleagentConnectModal.js](../../src/app/(dashboard)/dashboard/providers/components/TeleagentConnectModal.js#L17) |
| 4. 重新授权再次确认 | **不通过** | 浏览器实测：勾选 → 关闭 → 重开，`checkbox.checked` 仍为 `true`；弹窗常驻挂载且 `risk` state 不清零（截图 12） |
| 5. 留痕时间/版本/连接 id | **不通过** | 没有任何 `psd.riskNotice` 写入 |

### 3.10 TA-REQ-010 加密与脱敏

| 验收方法 | 结论 | 证据 |
|---|---|---|
| 1. SQLite 全文 grep 两 token 无命中 | 通过（真实旧库实测） | §5；密文 `enc:v1:` |
| 2. `GET /api/providers`、日志、请求详情 grep 无命中 | 通过（响应/日志）；**错误响应例外** | §6 |
| 3. 错误 `CREDENTIAL_SECRET` → 凭据不可读 | 通过（沿用 `rowToConn` 降级；迁移跳过） | [connectionsRepo.js](../../src/lib/db/repos/connectionsRepo.js#L49-L64) |
| 4. 正确密钥恢复 → 密文未被写空 | 通过（迁移实测不可解密行字节不变） | §5 |

### 3.11 验收编号总表（ACC-TA-001～021）

| 编号 | 结论 | 一句话理由 |
|---|---|---|
| ACC-TA-001 | 部分通过 | 供应商/模型目录成立；连接后模型默认全部禁用、`/v1/images/generations` 返回 500 |
| ACC-TA-002 | 不通过 | 三卡未按风险禁用、无失败一键切换、无超时状态 |
| ACC-TA-003 | 部分通过 | 两 token 独立存储/加密/单刷代码成立；“真实单刷一个”无账号无法验证 |
| ACC-TA-004 | 通过 | `GET /api/providers` 与日志无 token；错误响应见 ACC-TA-012 |
| ACC-TA-005 | 部分通过 | 设备标识持久化/派生逻辑成立；跨重启、刷新、导出导入未实测 |
| ACC-TA-006 | 不通过 | 无 UI 修改入口、非法值无提示、默认 3.0.1 无官方出处 |
| ACC-TA-007 | 无法验证 | 需要真实账号逐个模型发最小请求 |
| ACC-TA-008 | 部分通过 | 停用/删除同步通过；目录刷新入口缺失 |
| ACC-TA-009 | 不通过 | 402 无重置时间/Retry-After；40109/40110 不落封禁；无模型锁 |
| ACC-TA-010 | 部分通过 | 重授权同账号归并通过；并发刷新去重/无效 refresh 无法真机验证 |
| ACC-TA-011 | 不通过 | 服务端不校验风险即可落库；无 `riskNotice` 留痕；重开继承勾选 |
| ACC-TA-012 | 部分通过 | DB/日志/响应脱敏通过；上游错误原文未脱敏直接回显 |
| ACC-TA-013 | 不通过 | B 未置灰、无“重新检测”、失败无切换按钮 |
| ACC-TA-014 | 无法验证 | 桌面壳真实登录窗与自动关闭需要 Electron 客户端与真实账号 |
| ACC-TA-015 | 部分通过 / 无法验证 | 书签模式存在，但 TTL 只有 2 分钟（设计 10 分钟）、HttpOnly 失败无提示；真实登录未跑 |
| ACC-TA-016 | 无法验证 | 需要 macOS + 已登录 TeleAgent 客户端 |
| ACC-TA-017 | 无法验证 | 需要 Windows + DPAPI；且实现的错误码与设计 `DESKTOP_LOCKED/DESKTOP_DECRYPT_FAILED` 不一致 |
| ACC-TA-018 | 部分通过 | 未自动开窗、失败不新增行；无“改用浏览器登录”一键入口 |
| ACC-TA-019 | 部分通过 | 同账号归并/两 token 密文不同通过；跨路径 deviceId/installId 稳定性无法验证 |
| ACC-TA-020 | 不通过 | 未勾选可进入 B/C、服务端可绕过、无 `riskNotice`、重开继承勾选 |
| ACC-TA-021 | 不通过 | 无 5/10 分钟状态机、无 B 15 秒超时；捕获仅 2 分钟 |

---

## 4. 独立复跑

### 4.1 `npm run check:open-sse`

```text
[open-sse boundary] base=origin/main (ee83de08) merge-base=ee83de08
[open-sse boundary] 白名单 17 个文件；当前差异 18 个
...
[open-sse boundary] PASS：open-sse/ 没有白名单外差异。
```

结论：**PASS**。`open-sse/AGENTS.md` 自身按豁免处理。

### 4.2 TeleAgent 定向测试

命令：

```bash
cd tests && npx vitest run \
  unit/teleagent-*.test.js \
  unit/migration-015-teleagent-credentials.test.js \
  unit/providers-route-secret-stripping.test.js
```

结果：第二轮（a43cc014）执行 `unit/teleagent-*.test.js` + 迁移 015 + provider 脱敏，**17 个文件、129 条用例全部通过**（6.48s）。第一轮为 13 文件 93 条。

注意：这些用例由本次接入同批提交，能证明实现自洽，但不能替代真实上游验收；签名 fixture 是测试内独立 HMAC 参考实现，不是真实抓包。

### 4.3 全量测试与基线对照

> 第二轮说明：仓库已重置为单提交快照（`a43cc014` 为根提交），`48064f84` 对象不存在，因此无法再做该 commit 的 worktree 差集；下表保留第一轮对照，第二轮只给绝对结果。

第一轮：同一份 `tests/` 依赖，在 HEAD 与独立 worktree（`git worktree add /tmp/10router-base 48064f84`）各跑一次：

| 指标 | HEAD `1a53ca0e` | 基线 `48064f84` |
|---|---|---|
| 用例总数 | 8683 | 8591 |
| 失败数 | 38 | 38 |
| 测试文件数 | 2386 | 2348 |

按“文件 + 用例全名”做差集，而不是只看总数：

- **新增失败：1 条**，且不是 TeleAgent：
  `tests/unit/optimizer-rule-repository.test.js :: ruleRepository 归档后 7 天内禁止同 ruleKey 重新生成，超过后允许`
  该用例来自本分支的优化器提交，与 TeleAgent 的 5 个 `open-sse` 文件和宿主 TeleAgent 代码均无关；建议由优化器负责人处理。
- **基线失败、HEAD 已通过：1 条**：
  `tests/unit/db-concurrent.test.js :: mixed concurrent`（并发用例本身不稳定）。
- **共同失败：37 条**，已确认基线同样失败，不属于本次新增。

`verify-no-regression.mjs` 仍会报 4 条“pass→fail”和 1 条“missing”，原因是仓库的 `known-fails.txt` 落后于基线：

- `migration-006` / `migration-009` 的“watermark follows new migrations”在基线也失败（测试硬编码期望迁移水位 10，而基线实际已到 014）；
- `provider-rate-limit-http.integration` 在基线同样失败；
- `endpoint-digest-24h-window` 的用例标题在本分支被重写（“computes a rolling 24h cutoff…”），不是消失。

**结论：TeleAgent 的 92 条新增测试全部通过；没有由 TeleAgent 引入的全量新增失败。** 但仓库回归闸门自身需要更新基线，否则会持续误报。

**第二轮（a43cc014）全量：** `8740` 条 / `39` 失败。与第一轮不是同一棵测试树（快照重建，增加 57 条），因此不宣称“新增 1 条失败”；可确认的是 39 条失败中没有 TeleAgent 测试、没有 `teleagent-error-redaction`、没有 `providers-route-secret-stripping`，失败集中在既有 translator/live 网络/cursor/db 并发等模块。为避免 4 worker 下的 `ERR_IPC_CHANNEL_CLOSED`，第二轮用 `--maxWorkers=1` 单 worker 跑完。

### 4.4 `npm run build`

```text
▲ Next.js 16.3.3 (webpack)
✓ Compiled successfully in 2.2min
✓ Generating static pages using 4 workers (187/187)
...
> 10router-app@1.8.7 postbuild
> node scripts/copy-standalone-assets.mjs
[standalone-assets] Copied ...
```

`BUILD_EXIT:0`，生产构建通过；TeleAgent 详情页为动态路由（`ƒ /dashboard/providers/[id]`）。

第二轮（a43cc014）复跑同样 `BUILD_EXIT:0`：`✓ Compiled successfully`，`postbuild` 的 standalone 资源复制全部完成。

---

## 5. 迁移 015：真实旧库副本

在 `/tmp` 用 `better-sqlite3` 建真实库（`providerConnections` 表），插入 4 类旧行，调用 `migration.up(db)`：

| 旧行 | 迁移结果 | 判定 |
|---|---|---|
| 正常门户行（`apiKey` Cookie，无 `accessToken`） | 补 `psd.portalToken/operToken/portalUserId/authMethod=paste-legacy/deviceId/installId/appVersion`；`accessToken` 仍为空；签到可读 | 通过 |
| 危险行（`accessToken` 就是门户 token） | `accessToken` 被删除；值移入 `psd.portalToken`；`legacyPortalAsChat=true`；`testStatus=needs-reauth`；`errorCode=401`；`lastError` 含“重新授权” | 通过 |
| 不可解密行（非法 `enc:v1:`） | 原 `data` 字符串逐字节不变，跳过 | 通过 |
| 正常 SSO 行（SSO + 门户 Cookie） | `accessToken` 保留 SSO；`portalToken/operToken` 保留；`testStatus=active`；签到凭据未误伤 | 通过 |

额外验证：

- 第二次执行迁移：所有行 `data` 字节不变（含不可解密行），无重复改写 → **幂等通过**；
- SQLite 文件全文 grep 两 token 明文：**无命中**；`accessToken` 与 `psd.portalToken` 均为 `enc:v1:` 密文 → **加密通过**。

证据（临时验收用例，已删除）：`tests/unit/zz-acceptance-migration015.test.js`，6/6 通过。

---

## 6. 安全抽查

| 项 | 结论 | 证据 |
|---|---|---|
| 私钥/令牌写入日志 | 未发现 | TeleAgent 新服务/路由/执行器无 `console.*`/`log.*` 打印 token；`proxyFetch` 调试只打印 URL 与 body 长度 |
| `providerConnections.data` 加密 | 通过 | §5：DB 文件无明文，字段 `enc:v1:` |
| `GET /api/providers` / `[id]` 脱敏 | 通过 | `portalToken/operToken` 删除，只回 `hasTeleagentSso/hasTeleagentPortal`，测试覆盖 |
| 错误信息回显上游敏感字段 | **第二轮已修复：通过** | 执行器仍保留上游原文，但宿主出口 [errorRedaction.js](../../src/sse/services/errorRedaction.js#L39-L45) 统一掩码 `operationToken/operToken/accessToken/JWT/Cookie/apiKey/Authorization`；第一轮实测暴露的 `operationToken=SUPER_SECRET_PORTAL_TOKEN` 现输出 `operationToken=***` |
| 会话捕获接口鉴权 | 基本通过（有风险提示） | guard 对 `/api/oauth/*` 要求 CLI token 或登录；但路由内 `authorized()` 只判 header 是否存在，依赖 guard 先行校验；`requireLogin=false` 时该假设需复核：[session-capture/route.js](../../src/app/api/oauth/teleagent/session-capture/route.js#L22-L27) |
| 书签捕获 CORS/OT | 通过 | 仅 `*.teleai.com.cn` 与 loopback；`ot` 一次性、TTL 120s |

---

## 7. 浏览器实测（真实 dev server）

环境：`DATA_DIR=/tmp/10router-teleagent-e2e`、`INITIAL_PASSWORD` 初始化，`npm run dev` 监听 20128；Chromium 通过 CDP 操作，截图保存在 `docs/zh-CN/assets/teleagent-acceptance/`。

### 7.1 实测结果

| 观察点 | 实测 | 判定 |
|---|---|---|
| 详情页入口/模型区 | 详情页正常渲染，模型区列出 5 个模型，但没有“仅签到/暂不可聊天”标注，也没有目录复核日期 | 与设计 §7.2 不符 |
| 选择页 | A/B/C 三张等权卡片；未默认选中；B 卡片下方显示“当前：未安装/不支持”，但卡片**没有置灰、没有 disabled** | ACC-TA-013 不通过 |
| 风险未勾选 | A/B/C 三张卡仍可点击进入；A 点击后弹错误并停留在选择页，B 可进入下一步，C 可进入粘贴页 | ACC-TA-002 不通过 |
| B 路径 | 进入后显示“Automatic local reading is only available on macOS and Windows.”；点击“从本机客户端读取”后显示中文错误“自动读取只支持 macOS / Windows。请改用浏览器登录或粘贴。”；**没有**“改用浏览器登录”按钮，也没有“重新检测” | ACC-TA-013/018 部分不通过 |
| A 路径 | 勾选风险后展示书签安装说明与“捕获 TeleAgent 会话”按钮；页面明确写“书签令牌 2 分钟有效” | 功能可用；TTL 与设计 10 分钟不符 |
| C 粘贴 | 粘贴凭据后“解析”成功，显示“聊天 SSO 有 / 门户 token 有 / 账号 por****123”；未勾选风险时“保存连接”按钮仍可点，点击被客户端拒绝并显示可读错误；勾选后可保存 | 客户端门槛有效，但按钮未禁用；服务端可绕过（§6） |
| 第二条连接 | 勾选风险 → 关闭 → 重新打开，复选框仍为选中 | ACC-TA-020 不通过 |
| 风险文案版本 | 弹窗显示“模型目录版本 2026-12-18.1”，不是 `teleagent-risk-2026-12-18.1` | ACC-TA-020 不通过 |
| 模型可见性 | 连接成功后 `/v1/models` **没有** teleagent 模型；原因是通用“首个连接默认禁用全部内置 LLM 模型”策略。手动 `DELETE /api/models/disabled?providerAlias=teleagent` 后，5 个模型立即出现（context 200000 / max output 64000） | ACC-TA-001/006 需人工启用后才通过 |
| 聊天请求 | 未配置 `TELEAGENT_GATEWAY_API_KEY` 时返回 `500 api_error`：“TeleAgent gateway apiKey is not configured…” | 上线阻塞 B-1 |
| 未知模型 | `teleagent/nope` 返回 404 `model_not_found`，未透传上游 | 通过 |
| 未声明端点 | `/v1/images/generations` 带 teleagent 模型返回 500（走聊天并撞上缺 key），不是“端点不支持” | ACC-TA-001 不通过 |
| 删除连接 | 删除后 `/v1/models` 中 teleagent 数量为 0，聊天返回 404 “No active credentials” | 通过 |
| 重新授权 | 同 portal 账号第二次 commit 复用同一 connection id，连接数仍为 1 | 通过（合成 token） |

### 7.2 截图

- [01 详情页](./assets/teleagent-acceptance/01-detail.png)
- [02 选择页：风险未勾选、三卡均可点、B 未置灰](./assets/teleagent-acceptance/02-choose-no-risk.png)
- [03 B 路径](./assets/teleagent-acceptance/03-desktop-path.png)
- [04 B 路径风险门槛](./assets/teleagent-acceptance/04-desktop-error.png)
- [05 B 路径不支持错误：无切换按钮](./assets/teleagent-acceptance/05-desktop-unsupported-error.png)
- [06 A 路径风险门槛](./assets/teleagent-acceptance/06-risk-gate.png)
- [07 书签捕获：2 分钟有效](./assets/teleagent-acceptance/07-bookmarklet.png)
- [08 粘贴页](./assets/teleagent-acceptance/08-paste-preview.png)
- [09 粘贴解析成功](./assets/teleagent-acceptance/09-paste-preview-ok.png)
- [10 未勾选风险保存被拒](./assets/teleagent-acceptance/10-save-no-risk-error.png)
- [11 勾选风险保存成功](./assets/teleagent-acceptance/11-save-success.png)
- [12 重开弹窗仍继承风险勾选](./assets/teleagent-acceptance/12-reopen-risk-state.png)

---

## 8. 边界抽查

| 检查项 | 结论 | 证据 |
|---|---|---|
| TeleAgent 的 `open-sse` 改动是否只有约定四处 + 生成物 | 通过 | `git diff-tree` 显示提交 `92a0f1e2` 只改 `teleagentConfig.js`、`registry/teleagent.js`、`executors/teleagent.js`、`executors/index.js`、`registry/index.js` |
| `registry/index.js` 是否为脚本生成 | 通过 | 运行 `node scripts/generate-registry-index.mjs` 后 `git diff` 为空（194 providers） |
| 白名单是否同提交更新 | 通过（TeleAgent 四项） | 同一提交更新 `scripts/check-open-sse-boundary.mjs`、根 `AGENTS.md`、`open-sse/AGENTS.md` |
| 白名单文档与脚本是否完全一致 | **轻微不一致** | 脚本与根 `AGENTS.md` 含 `open-sse/config/optimizerRules.js`；`open-sse/AGENTS.md` 漏列该文件（非本次 TeleAgent 引入） |
| `executors/index.js` 是否只加三行 | 通过 | 仅 import/map/export 各一行 |

---

## 9. 明确无法验证（未假装跑过）

以下项目**没有**通过，也没有被计为通过：

1. 真实网关 apiKey 的合法来源与有效性（D-14）；
2. 上游是否接受两段 HMAC 签名、时间戳单位、第一段摘要编码、`X-Token` 取值（D-16）；
3. 真实模型 id 与账号权限是否能逐个调用（ACC-TA-007）；
4. JWT 续期端点是否真的只续 SSO、是否轮换（ACC-TA-010）；
5. macOS Keychain / Windows DPAPI 的真实读取与解密（ACC-TA-016/017）；
6. 真实登录态下的桌面壳会话捕获与书签捕获（含 HttpOnly，D-13）；
7. 旧生产库迁移（只在构造的旧库副本上验证）；
8. 跨实例导出/导入后 deviceId/installId/token 的稳定性；
9. 桌面壳会话窗 5 分钟超时、A2 10 分钟捕获等真实时间状态（实现也未完整提供）。

---

## 10. 可用性结论

- **签到/门户凭据链路：可用**（迁移、加密、脱敏、模型过滤、签到解析均有实测/单测）。
- **聊天链路：不可判定为可用，且当前默认配置下直接不可用**（缺网关 apiKey；签名未真机核对）。即使补上 key，也只能等真实账号验收确认签名/模型权限后才能宣称可用。
- **连接向导：不能算通过设计验收**（风险门槛、B 置灰、失败切换、超时状态机、服务端风险校验五处缺失）。

**建议放行范围：** 若产品只发布“门户签到 + 凭据拆分”，可先放行；聊天能力必须保持在关闭状态（从 `LOCAL_CHAT_MODEL_PROVIDERS` 移除 `teleagent`），直到 B-1/B-2 关闭并完成 ACC-TA-007/010/014/016 真机验收。

---

## 11. 复现命令

```bash
# 边界
npm run check:open-sse

# 定向
cd tests && npx vitest run unit/teleagent-signing.test.js unit/teleagent-errors.test.js \
  unit/teleagent-rate-limit.test.js unit/teleagent-identity.test.js unit/teleagent-credential.test.js \
  unit/teleagent-desktop.test.js unit/teleagent-commit-route.test.js unit/teleagent-session-capture.test.js \
  unit/teleagent-capture-store.test.js unit/migration-015-teleagent-credentials.test.js \
  unit/providers-route-secret-stripping.test.js unit/teleagent-checkin.test.js unit/teleagent-checkin-route.test.js

# 全量（JSON）
cd tests && npx vitest run --reporter=json --outputFile=/tmp/head-results.json
node tests/__baseline__/verify-no-regression.mjs /tmp/head-results.json

# 构建
npm run build
```
