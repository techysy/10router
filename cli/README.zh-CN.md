# 10Router - 免费 AI 路由与 Token 节省器

**别让编码中断。用 RTK 节省 20-40% token，并自动回退到免费/廉价 AI 模型。**

**把所有 AI 编码工具（Claude Code、Cursor、Codex、Gemini、OpenCode、Cline、OpenClaw…）接到 170+ 供应商、1,200+ 唯一模型上。**

[![npm](https://img.shields.io/npm/v/@techysy/10router.svg)](https://www.npmjs.com/package/@techysy/10router)
[![Downloads](https://img.shields.io/npm/dm/@techysy/10router.svg)](https://www.npmjs.com/package/@techysy/10router)
[![GHCR](https://img.shields.io/badge/GHCR-techysy%2F10router-blue?logo=github)](https://github.com/techysy/10router/pkgs/container/10router)
[![License](https://img.shields.io/npm/l/@techysy/10router.svg)](https://github.com/techysy/10router/blob/main/LICENSE)

[English](https://github.com/techysy/10router/blob/main/cli/README.md) | **简体中文**

[📖 完整文档](https://github.com/techysy/10router)

---

## 🤔 为什么用 10Router？

**别再浪费钱、token 和额度：**

- ❌ 订阅额度每月用不完就作废
- ❌ 限流在编码中途打断你
- ❌ 工具输出（git diff、grep、ls…）疯狂烧 token
- ❌ API 太贵（每家每月 $20-50）

**10Router 的解法：**

- ✅ **RTK Token 节省器** — 自动压缩 tool_result，省 20-40% token
- ✅ **榨干订阅** — 跟踪配额，在重置前用尽每一点
- ✅ **自动回退** — 订阅 → 廉价 → 免费，零中断
- ✅ **多账号** — 同一供应商下多账号轮询
- ✅ **通用** — 兼容任何 OpenAI / Claude 协议的 CLI

---

## ⚡ 快速开始

**1. 安装** — 任选一种：

*npm（桌面推荐）：*

```bash
npm install -g @techysy/10router
10router

# 或直接用 npx 运行
npx @techysy/10router
```

> ⚠️ 包名是 **`@techysy/10router`**，不是 `10router` —— 后者在 npm 上是一个与本项目无关的 fork。

> ℹ️ **安装时看到 `npm warn install-scripts … @techysy/10router …`？** 安装本身是成功的。新版 npm 只对允许清单内的包执行安装脚本，被跳过的 `postinstall` 只是可选预热（把 SQLite / 托盘运行时预下载到 `~/.10router/runtime`）——首次运行 `10router` 会自动重做同样的预热，直接忽略警告即可。若想在安装时就预热：`npm i -g @techysy/10router --allow-scripts=@techysy/10router`，或永久放行：`npm config set allow-scripts=@techysy/10router --location=user`。（`--force` 对此无效——这是 npm 的脚本允许清单策略，不是依赖冲突。）

*Docker（服务器 / VPS）：*

```bash
docker run -d --name 10router -p 20128:20128 \
  -v "$HOME/.10router:/app/data" -e DATA_DIR=/app/data \
  ghcr.io/techysy/10router:latest
```

镜像地址：[GHCR](https://github.com/techysy/10router/pkgs/container/10router)（支持 amd64 / arm64）。

🎉 仪表盘会在 `http://localhost:20128` 打开

**2. 接入一个免费供应商（无需注册）：**

仪表盘 → Providers → 连接 **OpenCode Free**（免认证）或 **OpenRouter** / **Gemini** 等免费额度供应商 → 完成！

**3. 在你的 CLI 工具里使用：**

```
Claude Code / Codex / OpenClaw / Cursor / Cline 设置：
  Endpoint: http://localhost:20128/v1
  API Key:  [从仪表盘复制]
  Model:    <provider>/<model>  # 或自定义组合名
```

搞定，开始用免费模型写代码。

---

## 🚀 CLI 参数

```bash
10router                    # 用默认配置启动
10router --port 8080        # 自定义端口
10router --no-browser       # 不自动打开浏览器
10router --skip-update      # 跳过更新检查
10router --tray             # 以系统托盘模式运行
10router --no-tray          # 不创建托盘图标（无桌面环境）
10router --help             # 查看全部参数
```

**仪表盘**：`http://localhost:20128/dashboard`

### 无桌面 / 后台常驻（nohup / systemd）

没有终端时，`10router` 会忽略 `SIGHUP`：关掉终端或退出登录不再把网关一起带走，因此后台启动能活过启动它的那个 shell。服务器、容器、systemd 单元这类没有桌面可画图标的环境，加上 `--no-tray` 可以省掉注定失败的托盘初始化；`--no-browser` 则跳过同样打不开的浏览器：

```bash
# shell 退出后继续运行
nohup 10router --no-tray --no-browser >~/.10router/10router.log 2>&1 &
```

```ini
# ~/.config/systemd/user/10router.service
[Unit]
Description=10Router gateway
After=network-online.target

[Service]
ExecStart=%h/.local/share/npm/bin/10router --no-tray --no-browser
Restart=on-failure

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now 10router
```

---

## 🩺 排查问题

`10router doctor` 检查当前安装并打印问题所在，全程不改动任何东西：

```bash
10router doctor                 # 人类可读报告
10router doctor --json          # 结构稳定，便于贴进工单或 CI
10router doctor --port 20129    # 检查其他端口
```

它会核对三处版本(启动器、磁盘标记、真正在服务的那个)、上次构建残留的服务、
实际用了哪个 SQLite 驱动、运行时依赖、端口、托盘、构建是否完整、数据目录。
不会安装、修复、重启或结束任何进程；只要确实有问题就以非 0 退出码结束，
因此放进 CI 或直接贴到 issue 里都是安全的。

> 标红是「事实」，不一定都要修：在源码目录里跑 `doctor`，而服务由已安装的构建
> 提供，就会报版本不一致 —— 因为它们确实是两份不同的构建。

## 🤖 Agent 与自动化

四条只读命令，让脚本或 AI agent 不用抓取仪表盘、也不用获取登录会话，就能安装、升级和维护
10Router。它们只通过 HTTP 与正在运行的服务端对话，不启动、不停止、不修复任何东西，
并沿用与 `doctor` 相同的约定：`--json` 是带版本号（`schemaVersion`）的结构化输出，只含 ID
与原始事实；退出码 `0` 通过 · `1` 失败 · `2` 用法错误。

```bash
10router status [--json]         # 装了什么、哪个构建在应答
10router token [--json]          # api / verify 使用的 CLI 令牌
10router api <METHOD> <path>     # 调用仪表盘 API，如 PATCH /api/settings
10router verify [检查项…]        # 断言正在服务的就是你期望的那个构建
```

```bash
# 安装、升级或热替换之后的闭环验证
sha=$(git rev-parse --short HEAD)
10router verify --expect-version 1.9.0 --expect-sha "$sha" \
                 --marker "text-success-ink" --path dashboard/experimental

# 改一个开关，再读回来
10router api PATCH /api/settings --body '{"autoUpdateCheck":false}'
10router api GET /api/settings --json | jq '.body.autoUpdateCheck'
```

`verify` 的检查项都是可选的：`health`（`/api/health` 正常）、`version`（`--expect-version`）、
`commit`（`--expect-sha`，与构建所用提交做前缀匹配；没有构建身份的旧服务端会判失败，而不是
悄悄通过）、`page`（`/login` 与 `/dashboard` 能应答；用 `--no-page` 跳过）和 `marker`
（`--marker <字面量>` 存在于正在下发的客户端包里，可用 `--path` 缩小范围）。这些背后的构建身份
—— `{ commit, dirty, builtAt, buildId }` —— 由 `GET /api/version` 的 `build` 字段给出。服务端按构建
缓存 marker 的结果（以 `BUILD_ID` 为键），不同的标记每秒最多扫描一个，所以紧接着换一个
`--marker` 可能要多等一秒；该路由拒绝跨站的浏览器请求。

**目标与凭证。** 默认指向 `http://127.0.0.1:20128`；`--port <n>` 或 `--base-url <url>`
可以选择别的实例。对 loopback 目标，会自动从数据目录推导本机的 CLI 令牌并带上；这个令牌绝不发往
其他任何主机：操作 NAS 或别的机器时请传 `--token`（或设置 `TENROUTER_CLI_TOKEN`），
那台机器的令牌用它服务端数据目录里的两个文件推导：

```bash
10router token --machine-id "$(ssh nas cat /path/to/data/machine-id)" \
               --cli-secret  "$(ssh nas cat /path/to/data/auth/cli-secret)"
```

用另一个 `DATA_DIR` 启动的实例（第二个端口、测试、容器）有自己的密钥：每条命令都带上 `DATA_DIR=<dir>`，对 loopback 目标 CLI 会自己推导并带上该实例的令牌。不带的话，CLI 读到的是默认安装的令牌，并把它发给另一个实例。

服务端刚创建的数据目录还没有令牌——`token` 会输出 `null`——因为那两个文件是服务端第一次
**比对**令牌时才写的。先发一个随便带个令牌的请求引导它（`10router api GET /api/settings --port <n> --token x`
会得到 401），再推导真正的令牌。

> **Windows 上的 Git Bash** 会在 Node 看到参数之前，把开头的 `/api/…` 改写成
> `C:/Program Files/Git/api/…`。`10router api` 会自动修复这种形式以及 `//api/…`
> 这种转义写法；其他 shell 不受影响。

### 构建与部署测试包（仅限源码检出）

上面四条命令只与正在运行的服务端对话；这两条则从一个明确的提交做出构建、装到机器上。
它们需要仓库本身（`git`、`scripts/`、`desktop/`、`fnos-packaging/`），所以 npm 包里没有。
其余约定相同：`--json` 信封，退出码 `0` 通过 · `1` 失败 · `2` 用法错误。

```bash
10router build  --target desktop|nas --ref <sha> --version X.Y.Z-test.N [--out DIR] [--json]
10router deploy --target desktop|nas --build DIR [--yes] [--json]
```

`build` 只在隔离树里构建——桌面包用 detached worktree，fpk 用 WSL 克隆——工作树永远不会被盖号，
未提交的改动也进不了产物。它把 `--ref` 解析成唯一提交，在产物旁写下 `build-<target>.json`
（版本、提交、BUILD_ID、每个文件的 sha256），并拒绝把同一个版本号用在另一个提交上。
产物默认进 `$TENROUTER_TEST_PACKAGE_ROOT/10router-<版本>/`（设了该变量时），否则
`<仓库>/build-out/10router-<版本>/`。

`deploy` 不加 `--yes` 只是 dry-run：打印产物及哈希、目标、步骤与回滚方式，什么都不碰。
加了 `--yes` 才行动：先重新校验每个产物的哈希，上传前跑 fpk 闸门，装完再核对目标的
`/api/version` 是否报出构建时的提交与 BUILD_ID（给了 `--marker <字面量>` 还要查产物里有没有它）。
远端回滚或核对不上都退出 `1`。桌面：`--mode replace`（默认，整份换 `resources\app` + `app.asar`）·
`hot`（只同步应用侧构建）· `install`（跑 `Setup.exe`）。NAS：`--host <ssh 别名>`、`--keep-backups N`，
以及只读的 `--backups` / `--rollback server.bak-<ts>`。

```bash
out="$TENROUTER_TEST_PACKAGE_ROOT/10router-1.9.0-test.3"
10router build  --target desktop --ref "$(git rev-parse --short HEAD)" --version 1.9.0-test.3 --out "$out"
10router deploy --target desktop --build "$out" --marker "text-success-ink"            # 只看计划
10router deploy --target desktop --build "$out" --marker "text-success-ink" --yes      # 执行并给出闭环核对结论
```

部署会替换桌面安装或 NAS 上的服务——只在被要求时做。规格与设计记录：
`docs/zh-CN/spec-10router-build-deploy.md`。

**给 agent：** [`zcode-plugin/skills/10router-ops/SKILL.md`](../zcode-plugin/skills/10router-ops/SKILL.md)
把这六条命令写成了技能，ZCode、Claude Code 或任何认 `SKILL.md` 的宿主都能直接加载——
工作流、凭证、标记规则和每一种 `--json` 形态，`references/` 下有逐条实录的样例。

---

## 🔄 更新

更新方式取决于你当初是怎么装的。npm 上有新版本时仪表盘会显示提示条：**npm 安装**显示「立即更新」按钮；**fnOS（fpk）安装**会被运行时自动识别（启动脚本注入 `INSTALL_CHANNEL=fpk`），提示条自动把 npm 按钮换成「Get the fpk from Releases」下载入口。

**npm** —— 用仪表盘按钮，或者：

```bash
npm i -g @techysy/10router@latest
```

**Docker** —— 拉新镜像并重建容器。数据在挂载卷里，不受影响：

```bash
docker pull ghcr.io/techysy/10router:latest
docker rm -f 10router
docker run -d --name 10router -p 20128:20128 \
  -v "$HOME/.10router:/app/data" -e DATA_DIR=/app/data \
  ghcr.io/techysy/10router:latest
```

**fnOS（fpk）** —— 从 [Releases](https://github.com/techysy/10router/releases) 下载新的 `.fpk`，通过飞牛应用中心安装。仪表盘提示条会直接指向对应版本的 release 标签。

**Standalone** —— 从 [Releases](https://github.com/techysy/10router/releases) 下载新的 `10router-server.tar.gz`，停止服务后覆盖解压到安装目录。

> ⚠️ **Docker / standalone 用户请勿点击「立即更新」。** 该按钮执行的是 `npm i -g @techysy/10router@latest` 并通过 `npx` 重新拉起，会在全局 npm 目录里装出**第二份**。原来那份仍跑着旧版本，两者互不知晓。fpk 安装已被自动识别并改用 Releases 下载入口；Docker 和 standalone 暂无安装来源判断，属于已知待办。

`~/.10router/` 中的数据在所有更新路径下都会保留，无需迁移操作。

---

## 🛠️ 支持的 CLI 工具

Claude-Code • OpenClaw • Codex • OpenCode • Cursor • Antigravity • Cline • Continue • Droid • Roo • Copilot • Kilo Code • Gemini CLI • Qwen Code • iFlow • Crush • Crusher • Aider

任何支持 OpenAI / Claude 协议的工具都可以用。

---

## 💾 数据位置

- **macOS/Linux**：`~/.10router/db/data.sqlite`
- **Windows**：`%APPDATA%/10router/db/data.sqlite`
- **Docker**：`/app/data/db/data.sqlite`（挂载 `$HOME/.10router` 以持久化）

---

## 📚 文档

完整文档、进阶配置与开发指南：

- **GitHub**：https://github.com/techysy/10router
- **完整 README**：https://github.com/techysy/10router/blob/main/README.md
- **更新日志**：https://github.com/techysy/10router/blob/main/CHANGELOG.md

---

## 🙏 致谢

- **[9Router](https://github.com/decolua/9router)** —— 本项目基于其优化的上游项目
- **[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)** —— 最初的 Go 实现

## 📄 License

MIT License，详见 [LICENSE](https://github.com/techysy/10router/blob/main/LICENSE)。
