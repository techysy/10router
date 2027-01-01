<div align="center">

<img src="desktop/icon.png" width="96" alt="10Router">

# 10Router

**本地智能 AI 路由网关与用量仪表盘：单一端点统一接入 170+ 供应商 · 1,200+ 唯一模型，内置智能路由、RTK 上下文压缩、多格式实时翻译、故障自动降级与用量精准计价**

[![Release](https://img.shields.io/github/v/release/techysy/10router?label=%E7%89%88%E6%9C%AC&color=2563eb)](https://github.com/techysy/10router/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/techysy/10router/test.yml?branch=main&label=CI)](https://github.com/techysy/10router/actions/workflows/test.yml)
[![Downloads](https://img.shields.io/github/downloads/techysy/10router/total?label=%E4%B8%8B%E8%BD%BD&color=16a34a)](https://github.com/techysy/10router/releases)
[![npm](https://img.shields.io/npm/v/@techysy/10router?label=npm&color=cb3837)](https://www.npmjs.com/package/@techysy/10router)
[![Docker](https://img.shields.io/badge/Docker-ghcr.io%2Ftechysy%2F10router-blue?logo=docker)](https://github.com/techysy/10router/pkgs/container/10router)
[![Platform](https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20fnOS%20%7C%20Docker-6b7280)](#下载)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A5%2020.18.1-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License](https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF-AGPL--3.0%20(v1.8.1%E8%B5%B7)-a3552d)](LICENSE)
[![Star](https://img.shields.io/github/stars/techysy/10router?style=flat&logo=github&label=Star&color=%23000)](https://github.com/techysy/10router)
[![爱发电](https://img.shields.io/badge/%E7%88%B1%E5%8F%91%E7%94%B5-AiFaDian-7c3aed)](https://ifdian.net/a/10router)

[下载](#下载) · [架构](#架构) · [功能](#功能) · [多主题与界面](#多主题与界面) · [快速开始](#快速开始) · [客户端接入](#客户端接入示例) · [用量同步插件](#用量同步插件10router-sync) · [项目结构](#项目结构) · [更新日志](CHANGELOG.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-usage-dark.png">
  <img width="2560" alt="10Router 仪表盘 — 用量与分析（v1.9.1）" src="docs/images/dashboard-usage-light.png">
</picture>

</div>

> 基于 [decolua/9router](https://github.com/decolua/9router) v0.5.55 的本地优化快照。  
> 保持单一干净 commit 历史，无上游提交污染；上游新功能一律学习理解后自行重写落地。

---

## 下载

从 [**Releases**](https://github.com/techysy/10router/releases/latest) 下载对应平台的安装包与二进制产物（当前最新正式版为 **v1.9.1**）：

| 平台 | 文件名模式 | 说明 |
| --- | --- | --- |
| Windows | `10Router-Win-Setup-<版本>.exe` | 安装版（推荐），自带桌面托盘（默认端口 `20128`） |
| Windows | `10Router-Win-Portable-<版本>.exe` | 便携版，免安装双击运行 |
| Windows | `10Router-Win-Web-Setup-<版本>.exe` | 在线安装器微端（轻量分发） |
| macOS（Apple Silicon） | `10Router-Mac-Setup-<版本>-arm64.dmg` | M1 / M2 / M3 / M4 芯片 |
| macOS（Intel） | `10Router-Mac-Setup-<版本>-x64.dmg` | Intel 处理器机型 |
| 飞牛 fnOS（x86） | `10Router-FnOS-<版本>-x86.fpk` | URL 模式桌面图标（默认端口 `20127`） |
| 飞牛 fnOS（x86） | `10Router-FnOS-Window-<版本>-x86.fpk` | 内嵌桌面窗口模式（推荐桌面体验） |
| 飞牛 fnOS（ARM） | `10Router-FnOS-<版本>-arm.fpk` | ARM 架构 URL 模式 |
| 飞牛 fnOS（ARM） | `10Router-FnOS-Window-<版本>-arm.fpk` | ARM 架构内嵌窗口模式 |
| 离线 npm CLI 包 | `techysy-10router-<版本>-offline.tgz` | 含完整运行时的离线全局安装包 |
| Linux / 通用 Server | `10router-server.tar.gz` | Standalone 服务端归档（Node 运行时部署） |
| Docker 镜像 | `ghcr.io/techysy/10router:latest` | 支持 `linux/amd64` 与 `linux/arm64`（默认端口 `20128`） |
| 完整性校验 | `SHA256SUMS-*.txt` | 覆盖 `cli-offline` / `desktop` / `fpk` / `mac` / `server` |

> 命名自 v1.4.0 起按「软件名-平台」组织，同一 release 里同平台资产自动聚类排序；
> **更早的 release（≤v1.3.5）保持旧文件名**（如 `10Router.Setup.<版本>.exe`、
> `10router-<版本>-iframe-x86.fpk`），桌面壳的内置更新器两种命名都能识别。

> 💡 **安全与系统提示**：
> - **macOS**：安装包暂未购买开发者证书签名。首次打开若提示无法验证开发者，请在「系统设置 → 隐私与安全性」中点击「仍要打开」，或在终端执行 `xattr -cr /Applications/10Router.app`。
> - **飞牛 fnOS**：默认端口 `20127`（可与 9Router 的 `20128` 并存）；应用中心支持「应用设置」直接重置登录密码。自 v1.9.0 / v1.9.1 起更新面板切换至 GitHub Releases（支持 SHA-256 校验、防降级、下载进度条与停滞看门狗），并将管理面板以强制登录同源代理 `/api/fnos-panel` 内嵌至侧栏 **Console** 标签页。

---

## 架构

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture.svg">
  <img src="assets/architecture-light.svg" width="920" alt="10Router 架构">
</picture>

</div>

---

## 功能

**统一路由与协议抹平**
- **全格式双向翻译与完整 API 端点面**：统一暴露 OpenAI 兼容端点（`/v1/chat/completions`、`/v1/models`、`/v1/embeddings`、`/v1/responses`、`/v1/responses/compact`）、Anthropic 原生端点（`/v1/messages`、`/v1/messages/count_tokens`），并支持重排序（`/v1/rerank`）、联网搜索（`/v1/search`）、网页抓取（`/v1/web/fetch`）、决策模型（`/v1/systemone`）以及音频/视频生成端点。
- **178 家可用供应商 · 1,230 个唯一模型 ID**：`open-sse/providers/registry` 共登记 **194** 条记录，当前 **178** 家可用（API Key `106` / OAuth `38` / 免费额度 `23` / 免费 `6` / Web Cookie `5`），静态内置 **2,052** 条模型定义（**1,230** 个唯一模型 ID），部分供应商支持拉取 live 目录。开箱支持 Claude、OpenAI、Gemini、DeepSeek、智谱 GLM、MiniMax（含 MiniMax Code 双线）、Kimi、通义千问、小米 MiMo、CodeBuddy 双线、Qoder 双线、AutoClaw 双线、QwenWork 双线、Loomy、Command Code、OpenCode Go/Zen、SiliconFlow、ModelScope、River、Codiv、THX-01、Hopscotch、TrustedRouter、MartLLM、Jina 全生态（Reader / Search / Rerank / Decision）及 CreditDaddy 协同的免费线（如 `trae-free` / `minimax-free`）等。
- **RTK 智能 Token 节省引擎**：智能压缩裁剪冗余上下文及高频 `tool_result`，降低大模型对话与 Agent 连续调用消耗（Token 节省器已整合至「实验性」页独立开关）。
- **超长上下文自动处理与硬上限控制**：针对模型设定真实的上下文上限与最大输出值，自动实施压缩与滑动窗口裁剪；请求硬上限默认采用 `auto` 模式（模型窗口 > 200K 时跟随模型窗口），并可在设置页「请求限制」卡片手动指定或填 `0` 关闭。

**智能路由、组合与高可用熔断**
- **智能路由（Smart Routing）**：独立的智能路由面板与运行时决策引擎，支持首字节超时 `AbortController` 真正中止、永久排除、账号锁与硬能力前置过滤。
- **组合路由（Combo）与诊断预览**：支持同供应商多账号轮询及跨供应商组合策略（`fallback` 严格保序保护 Prompt 缓存、`round-robin`、`router`、`fusion` 等）；遇到 `406 / 413 / 415 / 422` 成员不兼容或超限时自动切换健康成员而不误锁账号。嵌套组合支持硬能力展开与全局 `disabledModels` 联动过滤，内置「诊断」预览弹窗与 `X-10Router-Combo-Trace` 响应头。
- **渠道级智能熔断与账号级隔离**：捕获上游限流/错误码并触发冷却退避；单账号冷却且仍存在健康兄弟账号时豁免渠道级跳过，避免连坐整条渠道。
- **跨账号「到期优先调度」与 OAuth 会话管理**：按最快到期/重置的额度（配额包 / 订阅窗口 / 余额）排序分发请求，减少积分过期浪费；支持 OAuth 凭据导入导出（AES-GCM）、后台静默刷新与隔离分区二次验证弹窗。

**模型工具、签到仪表盘与生态协同**
- **模型工具（Model Tools）与批量模式栏**：集中管理模型能力、筛选与调试；供应商详情页支持**模型倍率四档分色**（免费/`0x` 绿、`(0, 0.5)` 天蓝、`[0.5, 1.0]` 中性、`> 1.0` 琥珀）与**批量模式栏**（按套餐档位 / 常规 / 免费限免 / 折扣 / 订阅优先 / 付费一键启停）。
- **每日签到仪表盘与纯 Web 滑块验证**：「实验性」页顶部集成 4 格 KPI 总览与响应式 4 列「今日签到状态 / 每日签到」网格（支持分类筛选、一键补签与直连开关）；商汤小浣熊滑块验证改为纯 Web 同源通用弹窗（Web / NAS / Docker / 桌面端一套实现）。
- **精准用量分析与多维曲线图**：概览新增「按供应商统计」（兼容外部导入映射）；用量曲线图支持 **`Tokens / Cost / 模型类型 / 提供商`** 四个维度，覆盖 `今天 / 24h / 7d / 30d / 60d / 全部` 全时间窗，并在全部 8 套主题下完成对比度（≥ 3:1）与网格/Tooltip 优化。
- **API Key 细粒度权限与外部额度协同**：客户端 key 支持模型/Combo 白名单（越权 403）与每日 Token 限额（超限 429，本地零点重置）；原生提供 `GET /api/usage/quotas` 与 `POST /api/external-quota/<source>`，与 [CreditDaddy](https://github.com/techysy/CreditDaddy) 深度协同（支持「同名认领」合并展示与剩余积分徽章）。

> ⚠️ **已下架 / 风险提示**：
> - **Atria Dawn（`atria`）**（v1.9.0）、**ZCode Start Plan 代理（`zcode-cn` / `zcode-free`）与活动奖励开关**（v1.8.9）已彻底下架，存量活跃连接在升级后会自动停用（保留历史记录）；官方付费 GLM Coding Plan（`glm` / `glm-cn`）不受影响。
> - **LobsterAI（`lobsterai`）** 与 **Meoo（`meoo`）** 及其 10Router 内置签到已在 v1.9.1 软下架隐藏（对应签到 API 返回 410）；LobsterAI 每日签到仍可在 CreditDaddy 中完成，桌面端用量导入（`--source lobsterai`）保持兼容。
> - **PhanthyCode（`phanthycode`）** 已停用查额度时的隐式签到以降低封号风险，建议留意供应商详情页的风控公告。

---

## 多主题与界面

10Router 内置 **8 套主题**，覆盖经典、毛玻璃与风格化三大分组（其中 `Classic` 与 `Glass` 支持「跟随系统」自动切换昼夜）：

| 分组 | 主题 | 说明 |
| --- | --- | --- |
| Classic | `Light` / `Dark` | 暖调浅色 / 中性暖暗色（默认跟随系统） |
| Glass | `Glass Light` / `Glass Dark` | 浅/深毛玻璃半透明模糊效果（支持跟随系统） |
| Stylized | `Brutal` / `Gruvbox` / `Nord` / `Dracula` | 粗野派 / 暖复古 / 北欧冷灰 / 暗紫经典配色 |

近期界面体验升级：
- **更新日志弹窗重构**：支持可折叠版本卡片、分类语义徽章、条目卡片、长文折叠、「最新 / 当前」与在线/本地兜底来源标识。
- **设置页 2-Tab 布局**：整合为「常规 / 安全与登录」（支持 URL 同步），并将安全设置、路由与网络及「请求限制」合并至清晰卡片层级。
- **公告条紧凑化与折叠**：供应商详情页长公告默认单行折叠并支持「更多 / 收起」，风控/封号类公告自动切换警告语义样式。
- **全主题图表适配**：用量曲线图与 PXPIPE 趋势图在全部 8 套主题下统一网格、坐标轴、Tooltip 底色与高对比度曲线色板。

供应商总览 — 一屏管理全部上游连接（OAuth / 免费额度 / API Key / 自定义端点）：

<img width="2560" alt="10Router 供应商总览（v1.9.1）" src="docs/images/dashboard-providers-light.png">

---

## 快速开始

### 方式一：CLI 安装（命令行推荐）

要求 **Node.js ≥ 20.18.1**（推荐 **Node 24 LTS**，详见 `.nvmrc`）：

**从 GitHub Release 安装最新版离线包（推荐，与最新正式版一致）：**

```bash
# 从 Releases 下载 techysy-10router-1.9.1-offline.tgz 后安装
npm i -g ./techysy-10router-1.9.1-offline.tgz
10router
```

**从 npm 在线源安装：**

```bash
npm i -g @techysy/10router
10router
```

启动成功后，管理仪表盘默认位于 `http://localhost:20128`。

> ⚠️ 注意：npm 官方包名为 **`@techysy/10router`**（带组织作用域），请勿安装无作用域的同名第三方包。  
> ℹ️ **版本提示**：受 npm Trusted Publishing 同步状态影响，在线源目前仍停留在 `1.8.5`；如需体验最新 `v1.9.1` CLI，请优先下载 Releases 中的 `techysy-10router-1.9.1-offline.tgz` 离线包（配套 `SHA256SUMS-cli-offline.txt` 校验）。  
> 💡 若 npm 11+ 提示 `allow-scripts` 警告，可通过 `npm install -g --allow-scripts=@techysy/10router` 消除，跳过亦不影响使用（启动时会自动按需补全 SQLite 驱动）。

### 方式二：Docker 容器部署

```bash
docker pull ghcr.io/techysy/10router:latest
docker run -d \
  --name 10router \
  -p 20128:20128 \
  -v ~/.10router:/app/data \
  ghcr.io/techysy/10router:latest
```

支持 `linux/amd64` 和 `linux/arm64` 架构。

> 💡 **内网容器互联（Issue #25）**：  
> 默认开启 SSRF 私网拦截。若需要在 Docker 内部打通其他私网代理服务，可注入环境变量放行：
> - `ALLOW_PRIVATE_HOSTS=1`：放行全部内网私有地址；
> - `PRIVATE_HOST_ALLOWLIST=cli-proxy-api-plus,host.docker.internal`：指定内网域名白名单。

### 方式三：飞牛 fnOS 应用包安装

1. 从 [Releases](https://github.com/techysy/10router/releases/latest) 下载对应架构的 `.fpk` 文件（推荐内嵌窗口版 `10Router-FnOS-Window-<版本>-<架构>.fpk`）。
2. 在飞牛 fnOS「应用中心」点击「手动安装」，选定文件按引导完成安装（默认端口 **`20127`**）。
3. 忘记面板密码时，可在 fnOS「应用中心 → 10Router → 应用设置」直接输入新密码重置保存。

### 方式四：Standalone 服务包部署

适用于无需完整构建源码的轻量 Linux 服务器：

```bash
tar xzf 10router-server.tar.gz -C /opt/10router
cd /opt/10router
node custom-server.js --port 20127
```

### 方式五：从源码开发与构建

```bash
git clone https://github.com/techysy/10router.git
cd 10router
cp .env.example .env
npm install
npm run dev                   # 默认端口 20127（热重载开发模式）
```

生产打包：

```bash
npm run build
PORT=20127 HOSTNAME=0.0.0.0 npm run start
```

> ℹ️ 端口说明：**源码运行与飞牛 fnOS** 默认端口为 **`20127`**；**Docker、桌面版与 npm CLI** 默认端口为 **`20128`**（均可通过 `PORT` / `--port` 覆盖）。

---

## 客户端接入示例

启动 10Router 后，直接在各类 CLI、插件或 Agent 中配置网关地址（以下以 `20128` 为例，源码 / fnOS 部署请改为 `20127`）：

### Claude Code CLI
```bash
export ANTHROPIC_BASE_URL="http://localhost:20128"
export ANTHROPIC_API_KEY="sk-your-key"  # 10Router 仪表盘创建的访问密钥
claude
```

### OpenAI 兼容客户端（Cursor / Cline / Roo Code / OpenClaw 等）
- **Base URL**: `http://localhost:20128/v1`
- **API Key**: 仪表盘创建的访问密钥（支持模型白名单与每日 Token 限额）
- **Model**: 直接填写模型 ID 或 10Router 自定义的组合/别名（如 `my-fast-model`）

---

## 🔌 用量同步插件（10router-sync）

10Router 仓库附带官方用量同步插件（位于 `zcode-plugin/`），能够把本机其它 AI 编码客户端的调用日志一键同步至 10Router 账本进行统一计费与审计，具备幂等去重与断点续传能力。

### 支持的数据源

| 数据源 | `--source` 标识 | 默认账本路径 |
| --- | --- | --- |
| **ZCode** | `zcode`（默认） | `~/.zcode/cli/db/db.sqlite` |
| **OpenCode** | `opencode` | `~/.local/share/opencode/opencode.db` |
| **Mira（mirasim）** | `mirasim` | `~/.mirasim/insights/usage-*.ndjson` |
| **小米 MiMo** | `mimo`（别名 `mimocode`） | `~/.local/share/mimocode/mimocode.db` |
| **LobsterAI** | `lobsterai` | `%APPDATA%\LobsterAI\lobsterai.sqlite`（mac/linux 见插件文档） |
| **跨实例 10r / 9r** | `10r`（别名 `10router` / `9r` / `9router`） | 目标实例的 `data.sqlite` |

> ℹ️ 使用量概览中 `mirasim` 来源的展示名称自 v1.9.1 起统一显示为 `Mira`；LobsterAI 代理虽已软下架，但其桌面端用量导入仍保持兼容。

### 同步命令示例

```bash
# 同步 ZCode 本机用量（默认）
node zcode-plugin/scripts/export-usage.mjs --endpoint http://127.0.0.1:20127 --key sk-…

# 指定同步 Mira、OpenCode 或 LobsterAI 数据
node zcode-plugin/scripts/export-usage.mjs --source mirasim --endpoint http://127.0.0.1:20127 --key sk-…
node zcode-plugin/scripts/export-usage.mjs --source opencode --endpoint http://127.0.0.1:20127 --key sk-…
node zcode-plugin/scripts/export-usage.mjs --source lobsterai --endpoint http://127.0.0.1:20127 --key sk-… --dry-run

# 命令行免打开浏览器查看 10Router 运行健康度
node zcode-plugin/scripts/status.mjs --endpoint http://127.0.0.1:20127 --password <面板密码>
```

> 详细配置、同实例防护与离线导出灌回流程参见 [zcode-plugin/README.md](zcode-plugin/README.md)。

---

## 🔄 同步上游

本仓库奉行**「单一干净历史，上游重写融合」**的维护原则。上游有新特性发布时，阅读对应实现理清机制，而后在本仓库重写并验证：

```bash
git remote add upstream https://github.com/decolua/9router.git
git fetch upstream
git show upstream/master:<path>    # 检视上游对应实现
```

> ⚠️ **规范警示**：请勿直接执行 `git merge`、`git cherry-pick` 或使用 tarball 覆盖代码，以避免引入上游未经验证的分支提交及脏依赖。改动后运行 `npm test` 确保基线全量通过。

---

## 📁 项目结构

```
10router/
├── src/                    # Next.js Web 仪表盘与管理服务
│   ├── app/                # App Router 页面与 API 端点 (/api/v1/*, /api/*)
│   ├── lib/                # SQLite 存储、Auth 鉴权、定价表、用量统计与数据迁移
│   ├── shared/             # 前端公共 UI 组件、主题选择器与纯函数工具库
│   ├── sse/                # SSE 处理、组合调度与签到服务
│   └── store/              # 前端状态管理（含 8 套主题 Store）
├── open-sse/               # 独立路由与协议翻译核心引擎
│   ├── executors/          # 专用供应商底层执行器（支持流式/私有协议/非 OpenAI 上游）
│   ├── translator/         # OpenAI ↔ Claude / Responses 双向格式翻译器
│   ├── providers/          # 194 条供应商注册表（178 家可用）与模型映射
│   └── rtk/                # RTK 智能 Token 节省与上下文压缩切削引擎
├── cli/                    # CLI 命令行启动器与离线打包脚本 (@techysy/10router)
├── desktop/                # 跨平台 Electron 桌面壳、托盘与更新器
├── fnos-packaging/         # 飞牛 fnOS (.fpk) 打包脚手架与管理面板
├── zcode-plugin/           # 10router-sync 跨宿主用量同步插件与运维脚本
├── skills/                 # Agent 技能模板（如 10router-add-provider）
├── scripts/                # 发布校验、审计、快照与构建辅助脚本
├── tests/                  # 单元测试与接口集成测试套件 (vitest)
├── docs/                   # 架构设计与双语工程专题文档
└── .github/workflows/      # 自动化测试与发布工作流 (Tests / Docker / Desktop / fpk / npm)
```

---

## 🧪 测试

测试套件位于 `tests/`（独立 ESM 包，使用 vitest）：

```bash
# 安装根依赖与测试套件依赖
npm install
npm --prefix tests install

# 运行测试套件
CI=1 npm test
```

> 💡 建议带上 `CI=1` 运行全量测试，避免本地环境误写 golden 快照文件。

---

## 🔗 相关项目与链接

- [🐣 CreditDaddy](https://github.com/techysy/CreditDaddy) — AI 编程工具多账号本地管理 + 每日积分自动领取助手，与 10Router 额度总览、外部推送及用量同步深度协同
- [GitHub 仓库](https://github.com/techysy/10router) — 主仓库
- [Gitee 镜像](https://gitee.com/techysy/10router) — 国内镜像
- [📚 技术文档](docs/README.md) — 架构 + 工程专题（中英双语导航）
- [上游项目 9Router](https://github.com/decolua/9router)
- [9Router 文档](https://9router.com)
- [9Router fnOS 应用包](https://github.com/techysy/9router-fnos)

---

## 👥 交流群与致谢

欢迎加入交流群反馈使用体验与问题（链接与仪表盘侧边栏保持同步，点击徽章即可一键加群）：

[![加入飞书 10router 群](https://img.shields.io/badge/飞书群-10router-00D3A7?logo=feishu&logoColor=white)](https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=629nc6fd-1ce9-4822-8242-239f87f471c3&qr_code=true)
[![加入飞书 CreditDaddy 群](https://img.shields.io/badge/飞书群-CreditDaddy-00D3A7?logo=feishu&logoColor=white)](https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=481hbb68-39fd-4568-9dfb-9173be3650e6&qr_code=true)
[![Discord](https://img.shields.io/badge/Discord-加入社区-5865F2?logo=discord&logoColor=white)](https://discord.gg/zDWT6YKav)
[![Telegram](https://img.shields.io/badge/Telegram-关注频道-26A5E4?logo=telegram&logoColor=white)](https://t.me/techysy)

### 贡献者致谢

<p>
  <a href="https://github.com/techysy" title="techysy — 主要维护者"><img src="https://github.com/techysy.png?size=160" width="80" height="80" alt="techysy" /></a>
  <a href="https://github.com/shiyangyuda" title="shiyangyuda — 代码优化"><img src="https://github.com/shiyangyuda.png?size=160" width="80" height="80" alt="shiyangyuda" /></a>
  <a href="https://github.com/Duseus" title="Duseus — 多个 PR 合入（AutoClaw / OrcaTerm / FreePi / Clixad / Croli / DuMate / settings 原子写入等）"><img src="https://github.com/Duseus.png?size=160" width="80" height="80" alt="Duseus" /></a>
  <a href="https://github.com/jy02534655" title="jy02534655 — 4 个 PR 合入（#245 智能路由修复 / #249 Trae 裁剪 / #250 / #252）"><img src="https://github.com/jy02534655.png?size=160" width="80" height="80" alt="jy02534655" /></a>
  <a href="https://github.com/binyangzhu000-sudo" title="binyangzhu000-sudo — 3 个 PR 合入（#165 / #195 Atlas Cloud / #246）"><img src="https://github.com/binyangzhu000-sudo.png?size=160" width="80" height="80" alt="binyangzhu000-sudo" /></a>
  <a href="https://github.com/aidumonkey" title="aidumonkey — 4 个 PR 合入（安全加固 / Antigravity / cline / combo 规格字段）+ issue 反馈"><img src="https://github.com/aidumonkey.png?size=160" width="80" height="80" alt="aidumonkey" /></a>
  <a href="https://github.com/ofri-peretz" title="ofri-peretz — PR #201 恒定时间 Token 比较 / PR #219 工具调用配对裁剪"><img src="https://github.com/ofri-peretz.png?size=160" width="80" height="80" alt="ofri-peretz" /></a>
  <a href="https://github.com/tianyao9hen" title="tianyao9hen — PR #263 商汤小浣熊积分去重与剩余积分徽章"><img src="https://github.com/tianyao9hen.png?size=160" width="80" height="80" alt="tianyao9hen" /></a>
  <a href="https://github.com/jperla" title="jperla — PR #244 TrustedRouter 供应商接入"><img src="https://github.com/jperla.png?size=160" width="80" height="80" alt="jperla" /></a>
  <a href="https://github.com/al-global-tech" title="al-global-tech — PR #237 MartLLM 供应商接入"><img src="https://github.com/al-global-tech.png?size=160" width="80" height="80" alt="al-global-tech" /></a>
  <a href="https://github.com/robpalumbowow" title="robpalumbowow — PR #225 Hopscotch 供应商接入"><img src="https://github.com/robpalumbowow.png?size=160" width="80" height="80" alt="robpalumbowow" /></a>
  <a href="https://github.com/leeeco610" title="leeeco610 — PR #208 Trae / Trae CN 连接校验修复"><img src="https://github.com/leeeco610.png?size=160" width="80" height="80" alt="leeeco610" /></a>
  <a href="https://github.com/UmanShahzad" title="UmanShahzad — PR #188 InternetData 出口回退源"><img src="https://github.com/UmanShahzad.png?size=160" width="80" height="80" alt="UmanShahzad" /></a>
  <a href="https://github.com/fenixggg" title="fenixggg — 累计 8 个 issue 反馈（豆包搜索提案 / token 轮换 / provider 校验等）"><img src="https://github.com/fenixggg.png?size=160" width="80" height="80" alt="fenixggg" /></a>
  <a href="https://github.com/gmplout" title="gmplout — 累计 6 个 issue（组合压缩 / 超大载荷降级 / tool_result 图片 / 隐私脱敏与组合开关 RFC）"><img src="https://github.com/gmplout.png?size=160" width="80" height="80" alt="gmplout" /></a>
  <a href="https://github.com/TIANXT97" title="TIANXT97 — 累计 5 个 issue（GLM 通道 content 空 / 代理死锁 / River AI 校验等）"><img src="https://github.com/TIANXT97.png?size=160" width="80" height="80" alt="TIANXT97" /></a>
  <a href="https://github.com/lan5635" title="lan5635 — 累计 4 个 issue 反馈"><img src="https://github.com/lan5635.png?size=160" width="80" height="80" alt="lan5635" /></a>
  <a href="https://github.com/gmshokz" title="gmshokz — 累计 3 个 issue（用量计量三缺陷 / Antigravity 验证盲区 / 卡片拖拽排序）"><img src="https://github.com/gmshokz.png?size=160" width="80" height="80" alt="gmshokz" /></a>
  <a href="https://github.com/IOPQWE51" title="IOPQWE51 — 2 个 PR + issue 反馈（CodeBuddy CN 相关）"><img src="https://github.com/IOPQWE51.png?size=160" width="80" height="80" alt="IOPQWE51" /></a>
  <a href="https://github.com/paynetsang" title="paynetsang — 累计 2 个 issue 反馈"><img src="https://github.com/paynetsang.png?size=160" width="80" height="80" alt="paynetsang" /></a>
  <a href="https://github.com/Osinglehh" title="Osinglehh — 累计 2 个 issue 反馈"><img src="https://github.com/Osinglehh.png?size=160" width="80" height="80" alt="Osinglehh" /></a>
  <a href="https://github.com/805889095-eng" title="805889095-eng — PR #95 brutal 粗野派主题（已合入）"><img src="https://github.com/805889095-eng.png?size=160" width="80" height="80" alt="805889095-eng" /></a>
  <a href="https://github.com/shadyrispy" title="shadyrispy — PR #79 订阅渠道探索"><img src="https://github.com/shadyrispy.png?size=160" width="80" height="80" alt="shadyrispy" /></a>
  <a href="https://github.com/sabercomo" title="sabercomo — #88 Qoder provider_error 误判成功定位"><img src="https://github.com/sabercomo.png?size=160" width="80" height="80" alt="sabercomo" /></a>
  <a href="https://github.com/itispip" title="itispip — #85 Docker 开机启动失败反馈"><img src="https://github.com/itispip.png?size=160" width="80" height="80" alt="itispip" /></a>
  <a href="https://github.com/ZIRAN456" title="ZIRAN456 — PR #66 translator 保留 tool name"><img src="https://github.com/ZIRAN456.png?size=160" width="80" height="80" alt="ZIRAN456" /></a>
  <a href="https://github.com/FavoriteYet" title="FavoriteYet — PR #11 codebuddy-cn 模型与视觉适配"><img src="https://github.com/FavoriteYet.png?size=160" width="80" height="80" alt="FavoriteYet" /></a>
  <a href="https://github.com/rua-aaa" title="rua-aaa — issue 反馈"><img src="https://github.com/rua-aaa.png?size=160" width="80" height="80" alt="rua-aaa" /></a>
  <a href="https://github.com/ThedoRap" title="ThedoRap — issue 反馈"><img src="https://github.com/ThedoRap.png?size=160" width="80" height="80" alt="ThedoRap" /></a>
  <a href="https://github.com/nansheng365" title="nansheng365 — issue 反馈"><img src="https://github.com/nansheng365.png?size=160" width="80" height="80" alt="nansheng365" /></a>
  <a href="https://github.com/windcloud01" title="windcloud01 — issue 反馈"><img src="https://github.com/windcloud01.png?size=160" width="80" height="80" alt="windcloud01" /></a>
  <a href="https://github.com/JasonXX89" title="JasonXX89 — issue 反馈"><img src="https://github.com/JasonXX89.png?size=160" width="80" height="80" alt="JasonXX89" /></a>
  <a href="https://github.com/weltyang1216" title="weltyang1216 — issue 反馈"><img src="https://github.com/weltyang1216.png?size=160" width="80" height="80" alt="weltyang1216" /></a>
  <a href="https://github.com/RyuuzakiLu2023" title="RyuuzakiLu2023 — 安全审计反馈"><img src="https://github.com/RyuuzakiLu2023.png?size=160" width="80" height="80" alt="RyuuzakiLu2023" /></a>
  <a href="https://github.com/alchohol" title="alchohol — issue 反馈"><img src="https://github.com/alchohol.png?size=160" width="80" height="80" alt="alchohol" /></a>
  <a href="https://github.com/iMissNan" title="iMissNan — issue 反馈"><img src="https://github.com/iMissNan.png?size=160" width="80" height="80" alt="iMissNan" /></a>
  <a href="https://github.com/techysy/CreditDaddy" title="CreditDaddy — 积分领取与额度/用量协同"><img src="https://raw.githubusercontent.com/techysy/CreditDaddy/main/desktop/icon.png" width="48" height="48" alt="CreditDaddy" /></a>
</p>

<sub>名单由 issue 与 PR 的贡献者及协同项目汇总，头像取自 GitHub 公开个人信息（CreditDaddy 用其应用图标）；PR 合入者另见 GitHub Contributors 统计；若有遗漏请随时提 issue 补充。</sub>

---

## ☕ 咖啡捐赠

感谢请 10Router 喝咖啡的每一位朋友（[爱发电](https://ifdian.net/a/10router)）。名单整理中，欢迎捐赠者在支持备注里留下昵称与头像地址（或 GitHub 用户名），确认后按下方格式补入：

<p>
  <!-- 捐赠名单模板：每位捐赠者一条，头像 80×80，与「贡献者致谢」同一套徽章样式
  <a href="https://github.com/<用户名>" title="<名称> — 咖啡捐赠"><img src="https://github.com/<用户名>.png?size=160" width="80" height="80" alt="<名称>" /></a>
  -->
  <sub>☕ 名单整理中，虚位以待。</sub>
</p>

---

## 📄 许可证

**AGPL-3.0**（自 v1.8.1 起）— 本项目在 v1.8.0 及更早版本使用 [MIT](https://github.com/techysy/10router/blob/v1.8.0/LICENSE)；自 v1.8.1 起改用 **GNU Affero General Public License v3.0**。

- **为什么**：本仓库的大量实现（协议逆向、指纹对齐、签到链路、executor 接入等）是真机调试的成果。AGPL 要求任何二次利用——包括网络服务形态——必须同样开源，防止这些成果被闭源拿走；而已发布的 MIT 版本不受影响。
- **方向不变**：[decolua/9router](https://github.com/decolua/9router) 为 MIT，吸收上游实现始终合法；反向（我们的实现被吸收回 MIT 主线）自 v1.8.1 起不再可行。上游派生部分的 MIT 声明按其条款保留在 [LICENSE](LICENSE) 中。
- 对完整 LICENSE 的任何疑问或商业授权需求，请提 issue。
