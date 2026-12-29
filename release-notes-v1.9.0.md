## v1.9.0

> 本版主题：**彻底下架已停服 Atria Dawn、完成发版前全局供应商与 OAuth 审查修复、修复组合兜底与嵌套能力检查（#258），并落地智能路由 / 模型工具 / 签到页全主题升级与按供应商统计**。

### ⚠️ 升级须知

- **Atria Dawn（`atria`）已彻底下架**：上游已永久停服（`HTTP 410 Service retired`），升级后已有活跃 `atria` / `atria-asi` 连接将通过非破坏性迁移自动置为停用（保留历史记录与凭据不删除）。
- **Thinking 档位优先级调整**：供应商 Thinking 下拉改为纯默认值，不再覆盖客户端显式档位（模型后缀 > 客户端显式值 > 下拉默认 > 上游默认）；`auto` 不再向 OpenAI 线路误发 `effort:"auto"`。
- **macOS 安装包**：dmg 未公证，首次打开请右键「打开」。

### ✨ 新增亮点

- **模型档位与批量模式栏**：Command Code 同步 119 个最新模型并支持按 `Go / GOAT / Pro / Max` 累进启停；CodeBuddy 双线、带标签供应商与 Token Harbor 新增常规 / 免费限免 / 折扣 / 订阅优先 / 付费批量启停栏。
- **按供应商统计与导航整合**：使用量概览新增「按供应商统计」，支持 LobsterAI 导入映射与自定义兼容供应商聚合；安全设置并入设置页，Token 节省器迁入实验性页。
- **新供应商与目录更新**：新增 TrustedRouter（#244）与 MartLLM（#237）；Token Harbor 迁至 API Key 并刷新目录；更新 Kimi 官方与 Kimi Code 模型目录。
- **飞牛 fnOS 更新面板 v1.1.2**：切换至 GitHub Releases，补齐 SHA256 校验、防降级、下载进度条与停滞看门狗。
- **公告弹窗优化**：默认展示 5 条，支持展开查看更多（最多 10 条）。

### 🐛 重要修复

- **组合禁用与嵌套能力检查（#258）**：组合（及嵌套子组合）`disabledModels` 同步过滤 `capacityAdapter` 与 `capabilityFallbacks` 兜底席位；多模态请求前展开嵌套组合判定能力，避免全局视觉池误插队。
- **全局供应商链接与 OAuth 修复**：修复 GLM 密钥链接与 OAuth 轮询错误透出；修复 `alicode-intl`、`volcengine-ark`、`kilo-gateway`、`fireworks`、`blackbox`、`searchapi`、`serper`、`mimo-desktop`、`xiaomi-mimo` 共 9 处失效/错配链接；补齐 `grok-cli`、`qoder-cn`、`qwenwork*`、`minimax-code*`、`trae-cn` 的 OAuth 路由与弹窗遗漏。
- **隐私脱敏与安全**：合入媒体块裸 base64 跳过脱敏（#256）；修复 Trae 长对话裁剪保留最近工具结果与必需 schema（#249）；延长桌面端 cookie 收割超时（#250）；安全热修与运维 CLI（#251）。
- **智能路由、模型工具与签到页**：修复首字节超时真正中止、屏蔽供应商排除嵌套组合与已下架残留、签到 KPI 仅计已开启自动签到渠道及 Loomy 中性状态，统一全主题对比度并补齐 Nemotron / Mistral / Kimi / MiMo 官方图标。

完整开发明细见 [CHANGELOG.md](https://github.com/techysy/10router/blob/main/CHANGELOG.md)。

## 📦 安装

| 渠道 | 说明 |
|------|------|
| **fnOS / NAS** | `10Router-FnOS-1.9.0-x86.fpk` / `-arm.fpk` / `10Router-FnOS-Window-1.9.0-x86.fpk` / `-arm.fpk`，在 fnOS 应用中心安装 |
| **Windows** | `10Router-Win-Setup-1.9.0.exe`（推荐，NSIS 安装器）/ `10Router-Win-Portable-1.9.0.exe`（免安装）/ `10Router-Win-Web-Setup-1.9.0.exe`（安装时在线下载主包）/ `10router-desktop-1.9.0-x64.nsis.7z`（Web-Setup 在线数据载荷） |
| **macOS** | `10Router-Mac-Setup-1.9.0-arm64.dmg`（Apple 芯片）/ `10Router-Mac-Setup-1.9.0-x64.dmg`（Intel），未公证，首次右键打开 |
| **Docker** | `docker pull ghcr.io/techysy/10router:1.9.0` |
| **npm CLI** | `npm i -g @techysy/10router@1.9.0` |
| **独立服务端** | `10router-server.tar.gz` |

校验和见 `SHA256SUMS-desktop.txt` / `SHA256SUMS-fpk.txt` / `SHA256SUMS-mac.txt` / `SHA256SUMS-server.txt`
（清单未签名 / attest，见 `docs/zh-CN/verify-downloads.md`）。

**Full Changelog**: https://github.com/techysy/10router/compare/v1.8.9...v1.9.0
