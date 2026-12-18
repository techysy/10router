# TeleAgent 供应商移除评审（只读）

- 评审对象：`local/optimizer-remove-teleagent-v1.8.8`（实际使用该分支，未回退到 `feat/remove-teleagent`）
- 分支 tip：`25e75f0b fix(cooldown): 账号级同模型 429 聚合细化到模型级冷却`
- 移除提交：`638c3f19 feat(providers): remove TeleAgent provider`，经 `8bf6a71a` 合入
- tip 上另有两笔与移除无关的提交：`6873a59b`（自动错误分类/渠道风控分类）、`25e75f0b`（账号级 429 冷却细化）
- 基线：`f57a3dc4`（移除前）
- 方式：只读代码/文档审阅 + 迁移 SQL 实证；未改代码、未提交

---

## 一、结论

1. **代码残留基本干净**。全仓 `teleagent`（忽略归档/CHANGELOG/lock）只剩两个迁移文件；供应商卡片、添加账号入口、模型列表、连接行、签到按钮、OAuth/捕获/CDP/桌面导入路由、错误文案、i18n、引导入口均未发现残留。TeleAI（天翼开放平台）这条独立供应商未被误删，lingxi/dumate 的签到、cookie 站点、桌面收割路径均保留。
2. **清理不完整**，集中在数据库迁移 `017`：模型别名清理条件永远匹配不到；组合成员、API Key 模型白名单没有处理；失败时静默放行残留连接，存在把旧凭据发往 `api.openai.com` 的隐患。
3. **升级可预期性不足**：`1.8.8-optimizer` 预览渠道的用户会被静默、不可逆地删除连接与自建配置，但没有任何版本说明/更新日志/公告。官方 v1.8.7 与官方 1.8.8 快照都不含 TeleAgent（已核实），所以稳定版用户不受影响——这一点必须写清楚，否则容易误判为"破坏性变更"或反过来漏掉预览用户。
4. **归档可用，但"废弃"标记不到位**：目录和 README 有说明，单篇文档没有废弃横幅，仍写着"需求草案/设计定稿/验收通过"，链接也因移动层级而失效。

---

## 二、问题清单（按优先级）

### P1-1 迁移 017 的模型别名清理条件写错，永远删不掉

- 位置：[017-remove-teleagent-data.js#L23](src/lib/db/migrations/017-remove-teleagent-data.js#L23)
- 事实：`kv` 的 `value` 是 JSON 序列化后的字符串（[kvStore.js](src/lib/db/helpers/kvStore.js) → `stringifyJson`），模型别名实际存成 `"teleagent/chat-pro"`（带引号）。`value LIKE 'teleagent/%'` 匹配不到。
- 实证：用 SQLite 复现，`LIKE 'teleagent/%'` 删除 0 行；改成 `LIKE '"teleagent/%'` 才删掉。
- 影响：用户自定义别名（如 `my-ta` → `teleagent/chat-pro`）残留；调用该别名继续 404，且归档 README 宣称"模型配置已清理"与事实不符。
- 建议：改为 `value LIKE '"teleagent/%'`，或 `json_extract(value,'$') LIKE 'teleagent/%'`；同时补一条迁移单测。
- 验收：临时库写入 3 条别名（teleagent/、引号内 teleagent/、其他供应商），跑 017 后只删第 1 条；重复执行无变化。

### P1-2 残留连接会把旧凭据发给 api.openai.com；017 却按语句吞错

- 位置：[017-remove-teleagent-data.js#L18](src/lib/db/migrations/017-remove-teleagent-data.js#L18)（删连接）、[#L30-L36](src/lib/db/migrations/017-remove-teleagent-data.js#L30-L36)（逐语句 fail-open）
- 事实：`DefaultExecutor` 对未注册供应商回退到 `PROVIDERS.openai`（[default.js#L74](open-sse/executors/default.js#L74)），`getExecutor` 对未知 provider 直接 new 默认执行器（[executors/index.js](open-sse/executors/index.js)）。这正是 v1.8.7 记录过的 croli 事故形态（[CHANGELOG.md#L145](CHANGELOG.md#L145)），当时的处置是"置 `isActive=0` + 记 `delistReason`，不删凭据"。
- 影响：只要 `DELETE FROM providerConnections` 因任何原因失败（迁移被吞错、库被锁、旧库异常），残留 `provider="teleagent"` 行仍会被凭据查询命中，请求 `teleagent/*` 时把 `apiKey`/门户 token 以 Bearer 发到 `api.openai.com`。
- 建议（二选一，推荐前者）：
  1. 先按 croli 先例把残留行 `isActive=0` 并写 `delistReason`，再（可选）删除；删除失败时至少不会出网。
  2. 保留删除，但删除失败必须让迁移失败（不能 fail-open），并在 `getProviderCredentials`/`chatCore` 对"不在 AI_PROVIDERS、且不是兼容/自定义节点前缀、也没有专用执行器"的 provider 直接拒绝。
- 验收：构造一条 teleagent 连接 + 注入 `db.run` 失败，确认不会产生出站请求；正常路径下连接被清理或停用。

### P1-3 组合成员与 API Key 模型白名单未清理，升级后是"静默坏掉"

- 位置：`combos.models`（[schema.js#L102](src/lib/db/schema.js#L102)）、`apiKeys.allowedModels`（[schema.js#L91](src/lib/db/schema.js#L91)）；017 的清理列表见 [#L17-L24](src/lib/db/migrations/017-remove-teleagent-data.js#L17-L24)
- 事实：两处都是持久化的模型字符串数组，017 未触碰。请求错误分别是：
  - 组合：该成员失败后跳到下一个成员，用户看到"偶发变慢/某成员永不生效"，没有提示；
  - 单 Key：`Model "teleagent/chat-pro" is not allowed for this API key.`（[auth.js#L1400](src/sse/services/auth.js#L1400)），而该 Key 的白名单里只有这个模型时，等于**对所有模型都返回 403**。
- 建议：017 增加"从 combo.models 与 apiKeys.allowedModels 中剔除 `teleagent/*`"的清理（保留其余成员；清理后为空的组合不删，只在 UI 标红提示）；若决定不清理，必须在升级说明里明确让用户手动处理。
- 验收：临时库建一个只含 teleagent 的组合、一个只允许 teleagent 的 Key，跑迁移后行为符合选定方案；其他模型字符串不被动。

### P2-1 没有版本说明/更新日志/公告，预览渠道用户被静默清理

- 位置：[public/i18n/changelog/zh-CN.md#L7](public/i18n/changelog/zh-CN.md#L7)（最新仍是 v1.8.8，2026-12-17，无移除条目）、[CHANGELOG.md#L5](CHANGELOG.md#L5)、[announcements.json](announcements.json)（`updatedAt` 仍是 2026-12-16）、`package.json` 仍是 `1.8.8-optimizer`
- 事实：官方 v1.8.7 tag 与官方 1.8.8 快照均不含 TeleAgent 条目（`git ls-tree v1.8.7` 无 teleagent 文件；`main` 的 `teleaiProviders.js` 中 `TELEAGENT` 命中数为 0）。因此：
  - **官方稳定版用户**：不存在 TeleAgent 连接，无需迁移提示；官方 1.8.8 Release 说明里的"无破坏性变更"仍然成立。
  - **`1.8.8-optimizer` 预览用户**：连接、模型覆盖、自定义模型、定价、别名会被静默删除，且不可撤销。
- 建议：给预览渠道补一条"升级须知 + 更新日志"；是否发公告取决于该预览版是否对外分发（公告只放"仍需用户行动"的内容）。
- 验收：`public/i18n/changelog/{zh-CN,zh-TW,en}.md` 与 `CHANGELOG.md` 均有条目；版本号按发布策略递增（不要继续复用 1.8.8）。

### P2-2 历史用量仍显示裸 `teleagent`

- 位置：[RequestDetailsTab.js#L53-L54](src/app/(dashboard)/dashboard/usage/components/RequestDetailsTab.js#L53-L54)、[usage/providers/route.js#L41](src/app/api/usage/providers/route.js#L41)
- 事实：供应商常量里已无 teleagent，名称回退为原始 id，用量页筛选下拉与明细行显示小写 `teleagent`；历史记录本身保留（这是对的，不能删账）。
- 建议：保留数据，只补显示名：给已移除供应商一个展示映射（如 `teleagent → TeleAgent（已移除）`），或在用量页标灰不可筛选。不要为此恢复供应商条目。
- 验收：升级后用旧库打开用量页，筛选下拉显示中文/可识别名称，不再是裸 id；新请求不再产生该 provider 记录。

### P2-3 归档文档缺"已废弃"横幅，链接失效，验收报告仍写"通过"

- 位置：[archive/teleagent-removed/README.md](docs/zh-CN/archive/teleagent-removed/README.md)（仅 8 行，无文件索引）；[requirements-teleagent-provider.md](docs/zh-CN/archive/teleagent-removed/requirements-teleagent-provider.md) 仍写"需求草案 v0.1 / 适用分支 local/optimizer-v1.8.7-new"；[design-teleagent-provider.md](docs/zh-CN/archive/teleagent-removed/design-teleagent-provider.md) 仍引用已不存在的 `docs/zh-CN/requirements-teleagent-provider.md`；[acceptance-teleagent-provider.md](docs/zh-CN/archive/teleagent-removed/acceptance-teleagent-provider.md) 结论仍是"通过"
- 附加事实：文档是整目录移动（0 行改动），所有 `../../open-sse/...`、`../../src/...` 相对链接因层级变化全部失效；引用的 teleagent 源码文件也已删除。
- 建议：
  1. 每篇顶部加统一废弃横幅；
  2. README 增加文件清单 + 作废的需求/验收编号表 + "删除不可逆"的说明；
  3. 失效链接要么改成纯文本，要么保留并在 README 说明"链接指向已删除实现"。
- 验收：从 README 能一眼看出每篇文档状态、覆盖哪些编号、为什么失效；不再出现"验收通过"被误读为现行结论。

### P2-4 删除用户自建配置没有留痕/计数，且与 croli 先例不一致

- 位置：[017-remove-teleagent-data.js#L17-L24](src/lib/db/migrations/017-remove-teleagent-data.js#L17-L24)
- 事实：删除范围包含用户主动创建的 `modelCaps`、`customModels`、`pricing`、`modelAliases`，全部静默、无日志计数；croli 下架时明确选择"不删数据、只停用"（[CHANGELOG.md#L145](CHANGELOG.md#L145)）。
- 建议：至少在迁移里 `console.log` 各类删除行数，便于支持排查；若产品接受"彻底移除"，请在归档 README 与升级说明中写明"不可恢复"，并说明与 croli 处置不同的理由（上游封禁、且该功能未进入正式版）。
- 验收：迁移日志能看到 `connections/modelCaps/customModels/pricing/aliases` 各删了多少行。

### P3-1 死资源 `public/providers/teleagent.png`

- 供应商图标仍留在 [public/providers/teleagent.png](public/providers/teleagent.png)，无任何引用（供应商条目已删）。
- 建议删除，避免图标目录与新供应商集合不一致；与其他下架供应商"图标一并摘除"的做法对齐。

### P3-2 直接访问 `/dashboard/providers/teleagent` 只有英文 "Provider not found"

- 位置：[providers/[id]/page.js#L2175-L2178](src/app/(dashboard)/dashboard/providers/[id]/page.js#L2175-L2178)
- 建议：对已移除供应商给专门文案（见文案草案），避免用户以为是自己操作错了；旧书签也能得到解释。

### P3-3 分支混入两笔与移除无关的行为变更

- `6873a59b`、`25e75f0b` 改的是全局错误分类与账号级 429 冷却粒度，会影响所有供应商，不属于"移除 TeleAgent"。
- 建议：发布说明单列这两项，回滚时能只回滚移除；评审记录里不要把它们算作移除的验证范围。

### P3-4 边界：自定义节点前缀 "teleagent" 现在可用

- teleagent 不再占用保留前缀（[model.js](src/sse/services/model.js) 的 `RESERVED_PROVIDER_PREFIXES` 由 registry 生成），用户可新建同名前缀的自定义节点；旧的 `teleagent/chat-pro` 组合成员会被静默路由到该节点，而不是 404。
- 建议：知晓即可；若担心误路由，可在组合/别名校验里对"已移除供应商前缀"给提示。优先级低。

---

## 三、"有没有误伤其他供应商"

- **未发现代码级误伤**：`cookie-sites`、桌面 cookie 收割、`ConnectionsCard`/`ConnectionRow`、`ProviderLimits`、`validate`、`testUtils`、`usage` 的改动都是按 `provider === "teleagent"` 精确摘除，lingxi/dumate 分支保留。
- **TeleAI 完整保留**：`teleaiProviders.js` 仅去掉 TELEAGENT 相关导出，`LOCAL_PROVIDER_MODELS`/`LOCAL_CHAT_MODEL_PROVIDERS` 仍含 `teleai`；`teleai-*` 测试改为只断言 teleai。
- **测试覆盖没有连带删除**：`providers-route-secret-stripping.test.js` 只删了 TeleAgent 的 describe，mimo 的脱敏用例仍在（197 行，6 个用例）。
- **跨供应商风险只有一处**：P1-2 的"未知 provider 回退 openai"，本质是引擎通用行为，不是本次移除引入，但本次移除第一次让"DB 里存在已删除 provider"成为常态，因此必须在这里兜住。

---

## 四、升级行为结论（要不要迁移提示）

| 用户群 | 是否受影响 | 是否需要提示 |
|---|---|---|
| 官方 v1.8.7 / v1.8.8 用户 | 否（这两个版本从未包含 TeleAgent） | 不需要；不要发"我们移除了你在用的功能"这类公告，会制造困惑 |
| `1.8.8-optimizer` 预览/内测用户 | 是：连接与模型配置被静默删除；组合/Key 白名单残留 | 需要：升级须知 + 更新日志；若该预览版对外分发，再加一条 warning 公告 |
| 只使用 `/v1` 的客户端 | 否 | 不需要 |

提示必须同时讲清三件事：**删了什么、不可恢复、还要用户手动改什么（组合成员 / Key 白名单）**。

---

## 五、需要补的说明文案

### 5.1 升级须知（版本说明，预览渠道）

> ⚠️ 升级须知
>
> - 本版移除了 **TeleAgent** 供应商：上游账号封禁，聊天网关与门户签到均不可用。
> - 如果你在 `1.8.8-optimizer` 预览版中添加过 TeleAgent 连接，升级时会**自动删除**这些连接，以及该供应商下的模型配置（默认禁用列表、上下文/输出覆盖、自定义模型、自定义定价、模型别名）。**此操作不可恢复**，也不会保留凭据副本。
> - **需要你手动处理**：组合里仍引用 `teleagent/...` 的成员不会被自动移除（组合会跳过它，但会多一次无效尝试）；API Key 的模型白名单里若只剩 `teleagent/...`，该 Key 将对所有模型返回「模型不被允许」。请到「组合」「API 密钥」页面删除对应条目。
> - 历史用量记录会保留用于对账，但不会再产生新的 TeleAgent 调用。

### 5.2 更新日志（`public/i18n/changelog/zh-CN.md`）

> ### 🗑️ 移除
> - **TeleAgent 供应商整体移除**：上游账号封禁，聊天与门户签到均不可用。供应商列表、添加账号入口、模型列表、签到按钮与相关接口一并移除；已有连接与模型配置在升级时清理（不可恢复）。仍引用 `teleagent/*` 的组合成员与 API Key 模型白名单需手动移除。

英文 / 繁中同义条目（`en.md` / `zh-TW.md`）同步：

> - **TeleAgent provider removed**: the upstream account was banned and both chat and portal check-in are unusable. The provider, its connect flows, models, check-in and related APIs are gone; existing connections and per-provider model settings are cleaned up on upgrade (irreversible). Remove any leftover `teleagent/*` combo members or API-key allow-list entries manually.

### 5.3 公告（仅在预览版对外分发时加，`warning`）

> 标题：TeleAgent 供应商已移除
> 正文：上游账号封禁，TeleAgent 已整体下架。升级后，旧连接与该供应商的模型配置会被清理且无法恢复；组合成员和 API Key 模型白名单里的 `teleagent/*` 需要你手动删除。官方稳定版从未包含该供应商，不受影响。

### 5.4 归档文档横幅（每篇顶部）

> **已废弃（2026-12-19）**：TeleAgent 供应商已整体移除，本文仅作历史追溯。文中需求/验收条目（如 TA-REQ-*、ACC-TA-*）全部作废，所述代码路径、接口、配置均已删除；相对链接可能失效。

### 5.5 归档 README 补充结构

> - 文件清单：requirements-teleagent-provider.md / requirements-teleagent-connection.md / design-… / implementation-… / acceptance-… / acceptance-report-req05-2026-12-18.md / TeleAI-接入可行性评估.md / assets/teleagent-acceptance/（14 张）
> - 作废编号：TA-REQ-001～010、REQ-TA-*、ACC-TA-*（以各文档实际编号为准）
> - 数据处置：迁移 017 删除连接、禁用列表、能力覆盖、自定义模型、定价、模型别名；**删除不可恢复**；组合成员与 API Key 白名单不自动清理。

### 5.6 运行时文案

- Provider 详情页（已移除供应商）：
  > 该供应商已移除 — TeleAgent 因上游账号封禁于 2026-12-19 下架，历史连接与配置已清理。
- `/v1` 请求已移除模型（可选，替代裸 `No active credentials for provider: teleagent`）：
  > provider `teleagent` has been removed; use another model.

---

## 六、验收提案（补测）

1. `migration-017-remove-teleagent-data.test.js`：连接、`disabledModels`、`modelCaps`、`customModels`、`pricing`、`modelAliases`（含 JSON 引号）各一条 + 其他供应商同名结构一条，断言只删 teleagent 且二次执行无变化。
2. 失败注入：`db.run` 抛错时验证"不会出站到 api.openai.com"（或迁移失败而非静默通过）。
3. 组合/Key 白名单：若采纳清理，断言 `combos.models`、`apiKeys.allowedModels` 中 teleagent 项被移除且其他项不变；若不采纳，断言错误文案与升级说明一致。
4. 显示层：旧库快照下用量页筛选与明细的 provider 展示名。
5. 文档：归档 README 的链接与文件清单人工核对（14 张截图已在位，命名与验收文档引用一致）。

---

## 七、已核查且未发现问题的面

- 供应商列表 / 添加账号入口 / webCookie 分区 / 详情页入口：无 teleagent。
- 模型列表：`/v1/models` 不再包含 teleagent；`TELEAGENT_MODEL_IDS` 等常量随文件删除。
- 连接管理：连接行徽标、重新授权、签到按钮、仅签到徽标均已移除，且只影响 teleagent。
- 签到/能力分/模型过滤/provider 校验/用量分支：对应服务、路由、默认分、审计白名单均已清理。
- OAuth/捕获/CDP/桌面导入/gateway-key/paste/session-capture：路由与 `dashboardGuard` 公共放行、桌面端 `SHELL_COOKIE_SITES` 与自动捕获均删除。
- i18n：`public/i18n` 无 teleagent 词条；无孤儿翻译键。
- 边界与基线：`open-sse` 白名单、`AGENTS.md`、registry/executor 索引、alias/golden 基线同步，无悬空 import。
