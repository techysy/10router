> **已废弃（2026-12-19）**：TeleAgent 供应商已整体移除，本目录仅作历史追溯。文中需求/验收条目全部作废，所述代码路径、接口、配置均已删除；相对链接可能因层级变化而失效。

# TeleAgent（已移除）

TeleAgent 供应商已于 2026-12-19 整体移除：上游账号被封禁，聊天网关与门户签到均不可用。
本目录归档移除前的全部设计文档、验收报告与截图，供历史追溯；**请勿据此接入任何功能**。

当前供应商列表不再包含 TeleAgent；数据库中的残留连接与模型配置由迁移
`017-remove-teleagent-data` 幂等清理（安全优先：先停用再删除）。

---

## 文件清单

| 文件 | 性质 | 状态 |
|---|---|---|
| requirements-teleagent-provider.md | 供应商接入需求草案 v0.1 | 已作废 |
| requirements-teleagent-connection.md | 连接方式盘点 + 需求条目 | 已作废 |
| design-teleagent-provider.md | 双路径授权设计 v1.1 | 已作废 |
| implementation-teleagent-provider.md | 双路径接入实施方案 v1.0 | 已作废 |
| acceptance-teleagent-provider.md | 独立验收报告（第二轮复验） | 已作废 |
| acceptance-report-req05-2026-12-18.md | REQ-05 / OPT-RE15 独立验收 | 已作废 |
| TeleAI-接入可行性评估.md | TeleAI（天翼开放平台）独立评估 | 参考（TeleAI 未被移除） |
| assets/teleagent-acceptance/ | 验收截图 14 张（01-detail.png ~ 12-reopen-risk-state.png） | 归档 |

## 作废的需求/验收编号

- `TA-REQ-001` ~ `TA-REQ-010`（来自 requirements-teleagent-provider.md）
- `REQ-TA-*`（来自 requirements-teleagent-connection.md）
- `ACC-TA-001` ~ `ACC-TA-012`（来自 design-teleagent-provider.md）
- `REQ-05` / `OPT-RE15`（来自 acceptance-report-req05-2026-12-18.md）

所有上述编号对应的代码路径、接口与配置均已从仓库中删除，无法再被核对。

## 数据处置（迁移 017）

升级时自动执行的清理操作，**删除不可恢复**：

| 清理对象 | 表 / 范围 | 操作 |
|---|---|---|
| providerConnections 里 provider="teleagent" 的行 | providerConnections | 先 isActive=0 + 写 delistReason（croli 先例），再 DELETE；DELETE 失败会 throw |
| 供应商级禁用模型列表 | kv (scope=disabledModels, key="teleagent") | DELETE |
| 模型能力覆盖 | kv (scope=modelCaps, key LIKE "teleagent\|%") | DELETE |
| 自定义模型 | kv (scope=customModels, key LIKE "teleagent\|%") | DELETE |
| 供应商级定价 | kv (scope=pricing, key="teleagent") | DELETE |
| 模型别名指向 teleagent/* | kv (scope=modelAliases, value LIKE '"teleagent/%') | DELETE（必须带引号，value 存为 JSON 字符串） |
| 组合成员 | combos.models（JSON 数组） | 过滤移除 teleagent/* 条目，**不删行** |
| API Key 模型白名单 | apiKeys.allowedModels（JSON 数组） | 过滤移除 teleagent/* 条目，**不删行** |

迁移不会删除组合或 API Key 本身——用户可能还有其他成员/白名单条目；组合成员与 Key 白名单里的 `teleagent/*` 已在升级时自动剔除，无需手工清理。若组合清理后为空，请重新添加成员。

## 已知失效链接

本文档移到 `docs/zh-CN/archive/teleagent-removed/` 后，层级从 `docs/zh-CN/` 下移了两层。
以下类型的相对链接会指向已删除的代码路径，无法恢复：

- `../../open-sse/...` → open-sse 引擎内部代码
- `../../src/...` → 宿主层实现
- `../../public/...` → 静态资源
- 文中引用的 `registry/teleagent.js`、`executors/teleagent.js`、签到路由、OAuth 回调等

如需核对当时的实现，请查 Git 历史（移除提交 `638c3f19` 及之前）。
