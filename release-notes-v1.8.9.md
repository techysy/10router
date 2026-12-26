## v1.8.9

> 本版主题：**彻底下架 ZCode Start Plan 代理与活动奖励开关**、**Jina 全生态统一网关 MVP（Reader / Search / Rerank / Decision）**、**组合（Combo）P0/P1/P2 全链路重构与诊断弹窗**、**实验性页 4 列高密度签到仪表盘**、**悬浮胶囊视觉语言与模型家族统一**。

### ⚠️ 升级须知

- **ZCode Start Plan 代理与活动奖励开关已彻底下架**：移除 `zcode-cn`、`zcode-free` 代理及对应 UI 入口，并下线「实验性」页的「ZCode 活动奖励」开关与自动领取调度；**官方付费 GLM Coding Plan（`glm` / `glm-cn` API Key 与 OAuth 线）完整保留不受影响**。升级时新增的非破坏性数据迁移（`#10 delist-zcode-connections`）会自动停用数据库里残留的活跃 `zcode-cn` / `zcode-free` 连接（**不删行、不清凭据、不删历史统计**），避免误路由；`minimax-free` / `trae-free` 共用的网关地址配置完好保留。
- **已手动禁用的账号连接现在照常参与每日签到**：实验性页的全部 11 项每日签到/领积分不再跳过 `isActive = false` 的连接，但**模型推理路由、配额调度与后台刷新依然严格拦截禁用连接**，不会自动重新启用。
- **自建节点前缀校验与内置 `aliases[]` 对齐（#227 / #228）**：此前 `gweb`、`sf`、`th`、`b.ai` 等别名可被误建为节点前缀并路由到内置供应商导致 404；现建节点时直接拦截冲突，存量冲突节点在列表与详情页显示红色改名提示。

### ✨ 新增亮点

- **Jina 全生态统一网关 MVP（#243）**：打通 Reader（`r.jina.ai`，`POST /v1/web/fetch` JSON 信封解析、白名单 `provider_options` 透传及默认关闭/硬预算保护的 `jina-ocr-v1`）、Search（`s.jina.ai`，`POST /v1/search` 与用量落账）、Rerank（新增 `jina-reranker-v3` 与多模态 `jina-reranker-m0`）及 Decision（`jina-decision-v1`）；`jina-reader` 自动复用 `jina-ai` API Key，补齐轻量 embeddings 探针、图标与三语 10M 免费额度说明。
- **组合（Combo）全链路重构与诊断预览（#238）**：`406 / 413 / 415 / 422` 及模型不兼容/超限错误自动切换下一健康成员且不误锁账号；供应商页全局禁用与组合内禁用项联动过滤至 Router；修复嵌套组合丢失 `router` 策略、循环引用与多标签页并发保存策略覆盖；新增 `X-10Router-Combo-Trace` / `X-10Router-Combo-Picked` 响应头与「诊断」预览弹窗（支持试跑 Router），并补齐中英文词条。
- **「实验性」页 4 列高密度「今日签到状态 / 每日签到」仪表盘**：顶部 4 格高密度 KPI 总览（纳入账号 / 今日完成含分段进度条 / 今日积分与主要来源 / 待处理与异常），合并为统一响应式 4 列卡片网格，支持直接切换开关、分类筛选、默认收起防拉伸、按「自动开正常 → 待处理/异常 → 自动关」排序及一键补签；独立活动奖励开关（如 CodeBuddy CN 额外补偿）收敛至下方并精简为极简模式。
- **CodeBuddy 国际版每日自动签到与 AutoClaw 签到卡 v2**：为 `codebuddy.ai` 接通独立自动签到与详情页手动按钮；AutoClaw 每日签到切至新版 `asset-operation/api/v2/checkin/card` 与 `/claim`（幂等 + 域名 failover）。
- **商汤小浣熊 live 目录与风控恢复（#226，感谢 @sansenjian）**：支持拉取实时模型目录并一键导入；`429 / 200109` 风控改为整账号锁定 30 分钟并后台每 30 分钟轻量探测恢复。
- **新增供应商：Hopscotch（#225，感谢 @robpalumbowow）**：OpenAI 兼容 API Key 路由，默认锚定 `z-ai/glm-5.3`、`z-ai/glm-5.3-flash`、`google-aistudio/gemini-4-neon` 并支持 live 目录。
- **12 月新模型、CLI 指纹与悬浮胶囊界面**：补充 `gpt-6.3-astra`、`gemini-helium`、`MiniMax-M4-Highspeed`、`opencode-go` +13 / `opencode-zen` +25 款模型及 `kimi-k3.2-flash` / `Hy4.1 flash`；更新 Claude Code / OpenCode / GitHub Copilot / Antigravity / CodeBuddy 客户端指纹；仪表盘升级为「悬浮胶囊」视觉语言，并重绘 Dracula 蝙蝠与 Brutal 闪电主题图标、优化公告弹窗（单列高对比度、按紧急置顶 + 日期倒序）与模型家族统一归类（新增 `Drex`、`Jev`、`Rerank`、`Codiv`、`v1m`、`THX` 独立家族及「决策 / 重排」微徽标）。

### 🐛 重要修复

- **小浣熊每日签到与 Loomy 2.0 签到对齐（#241 & CD `46f6dbcf`）**：资格查询迁至 `office/v3/setting_info` 并预检已领状态，修正 `1000204` 为「今日已领」以根除重复弹滑块，修复 Qoder/小浣熊状态分类并接入 Loomy 2.0 签到。
- **CodeBuddy `429` 锁定与 `11140` 隔离**：频率限流按上游给出的绝对重置时刻锁定（不再固定 30 分钟或因有余额提前解锁），连接行清晰展示重置时间；`403 [11140]` 账号级风控不再连坐渠道熔断；`11128` 脱敏请求形态诊断支持后台热切换。
- **外部贡献者 issue 修复（#221 / #222 / #223 / #224）**：桌面壳更新 401/403 提示明确、QuWork 账号同步保留 `llm_token`、Qoder 适配器转发思考预算与上下文窗口、Claude 形状请求发往兼容端点不再误注 OpenAI `reasoning_effort`。
- **fnOS 管理面板启动路径修复**：`ensure_panel` 优先按脚本自身目录定位 `dashboard.js`，修复 `@appcenter` 下 `MODULE_NOT_FOUND`。
- **使用情况与界面修复**：修复 `Drex` 卡片图标透传、图例上限与主题调色板撞色、缺失的 `moonshot`/`grok` 图标引用，侧栏胶囊导航行距收紧至 `6px`，移除「媒体提供商」过时 NEW 标签并统一飞书交流群图标。

完整开发明细见 [CHANGELOG.md](https://github.com/techysy/10router/blob/main/CHANGELOG.md)。

## 📦 安装

| 渠道 | 说明 |
|------|------|
| **fnOS / NAS** | `10Router-FnOS-1.8.9-x86.fpk` / `-arm.fpk` / `10Router-FnOS-Window-1.8.9-x86.fpk` / `-arm.fpk`，在 fnOS 应用中心安装 |
| **Windows** | `10Router-Win-Setup-1.8.9.exe`（推荐，NSIS 安装器）/ `10Router-Win-Portable-1.8.9.exe`（免安装）/ `10Router-Win-Web-Setup-1.8.9.exe`（安装时在线下载主包）/ `10router-desktop-1.8.9-x64.nsis.7z`（Web-Setup 的在线数据载荷） |
| **macOS** | `10Router-Mac-Setup-1.8.9-arm64.dmg`（Apple 芯片）/ `10Router-Mac-Setup-1.8.9-x64.dmg`（Intel），未公证，首次右键打开 |
| **Docker** | `docker pull ghcr.io/techysy/10router:1.8.9` |
| **npm CLI** | `npm i -g @techysy/10router@1.8.9`；npm registry 暂未上架（账号侧发布权限 404），可先从本 release 的 `techysy-10router-1.8.9.tgz` 资产手动安装：`npm i -g ./techysy-10router-1.8.9.tgz` |
| **独立服务端** | `10router-server.tar.gz` |

校验和见 `SHA256SUMS-desktop.txt` / `SHA256SUMS-fpk.txt` / `SHA256SUMS-mac.txt` / `SHA256SUMS-server.txt`
（清单未签名 / attest，见 `docs/zh-CN/verify-downloads.md`）。

**Full Changelog**: https://github.com/techysy/10router/compare/v1.8.8...v1.8.9
