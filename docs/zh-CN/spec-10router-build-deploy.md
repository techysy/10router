# 规格与实现：`10router build` / `10router deploy`

> 归属：面板 CLI 计划的第二步——第一步（`status` / `token` / `api` / `verify`）让「装没装对」可验证，
> 这一步让「怎么装」可执行；第三步已把它们写成 agent 技能
> [`zcode-plugin/skills/10router-ops/SKILL.md`](../../zcode-plugin/skills/10router-ops/SKILL.md)
> （`tests/unit/zcode-plugin-ops-skill.test.js` 把技能里敲的每条命令、每个选项、每段 JSON 样例钉在 CLI 的真实命令面上）。
> **已实现**：`cli/src/cli/dev/`（`shared` / `manifest` / `build` / `deploy` / `index`）与四个测试文件
> （`tests/unit/cli-dev-build.test.js`、`cli-dev-deploy.test.js`、`shell-scripts-syntax.test.js`、
> `fpk-deploy-gate-json.test.js`，共 111 例）。操作手册在
> [`local-build-and-verify.md` §1b](local-build-and-verify.md)；这里讲**为什么这样设计**。
> 与 [`spec-10router-doctor.md`](spec-10router-doctor.md) 同类：给维护者一份可直接贴进 issue 的稿子。

## 为什么要它

第一步之后，「给定一个提交，把它装到机器上并证明装对了」仍是四五个脚本的链条。本轮自己作为 agent
走一遍就卡了四次：

- `fpk-local.sh` 的同步锚是 Windows 主检出的**本地 `main`**（可能陈旧或分叉），要靠临时脚本绕过去；
- `fpk-local.sh` 结尾提示「把 tar 路径传给 `nas-deploy.sh`」，而后者只认版本号；`--out` 导出到别处的产物
  它找不到；
- 文档写明「必跑」的闸门 `scripts/fpk-deploy-gate.mjs` 没有任何流程调用它；
- `test-local.ps1` 在**开发者的工作树**里盖号，回号失败就会把测试号提交进去。

每一处都是「知道的人能走通，不知道的人静默出错」。目标：**给定 `--ref` + `--version`，一条命令产出
可部署的构建；一条命令部署并自动闭环验证。**

## 命令面

```
10router build  --target desktop|nas --ref <rev> --version <X.Y.Z-test.N> [--out <dir>] [--repo <path>] [--json]
                desktop: [--package full|dir|none] [--worktree <dir>]
                nas:     [--wsl-distro <name>] [--clone <dir>] [--no-smoke]

10router deploy --target desktop|nas --build <dir> [--yes] [--json]          # 默认 dry-run，--yes 才动
                desktop: --mode replace|hot|install [--marker <lit>] [--stop-timeout <s>] [--cleanup]
                nas:     [--host <ssh alias>] [--port <n>] [--marker <lit>] [--keep-backups <n>]
                nas:     --backups | --rollback <server.bak-…> [--yes]
```

- 沿用 `doctor` / ops 的约定：`--json` 是带 `schemaVersion` 的信封，只含 ID 与原始事实；退出码
  `0` 通过 · `1` 失败（含已回滚 / 不匹配）· `2` 用法错误；子进程输出走 stderr，stdout 只有结果。
- 只能在源码检出里用：找不到 `scripts/test-build-version.mjs` 即退出 2 并说明（npm 包没有源码）。
- 在 `cli.js` 里排在 ops 之后、运行时自愈与磁盘版本标记之前分发；与 ops 分开放是因为 ops 按约定只读、
  不起子进程，而这两条命令要起 git / npm / wsl / ssh / PowerShell。

## 设计决策

**1. 只在隔离树里构建，开发者的检出永远不是构建树。**
桌面 = 可复用的 detached worktree（默认 `<仓库>/../<仓库名>-build`）。每次复用都
`checkout --detach` → `reset --hard` → `clean -fdx`（保留 `node_modules`），再断言 HEAD 与干净树。
目录若不是本仓库的 linked worktree，**在任何改动性 git 调用之前**就拒绝（`git worktree list --porcelain`
说了算）。NAS = WSL 克隆按引用抓取（`fpk-local.sh --ref`）。于是工作树不会被盖号，未提交的改动进不了产物。

**2. 显式输入，不做推导。** `--ref` 解析成唯一一个 40 位提交并断言；`--version` 必须形如
`X.Y.Z-test.N`——正式版本号由发版流程盖，`build` / `deploy` 都不提供 `--allow-release`
（传了是用法错误；闸门 `fpk-deploy-gate.mjs` 自己的 `--allow-release` 仍保留，那是它单独的一个选项）。分支名可以，但构建的和记录的都是它
此刻指向的提交。不在任何远程分支上的提交照常构建，只提示一句。

**2b. `--json` 的失败信封带原因码。** 失败（退出 1）时信封是
`{ schemaVersion, ok: false, target, reason, step?, facts?, error }`：`reason` 是稳定的英文 ID（`ref-unknown` /
`version-reused` / `gate-failed` / `step-<id>-failed` / `worktree-unsafe` / `head-mismatch` / `tree-dirty` /
`git-failed` / `windows-only` / `no-npm` / `no-engine` / `toolchain-missing` / `artifacts-incomplete` /
`need-package` / `no-worktree` / `staged-tree-bad` / `not-nas-build` / `sums-bad` / `ssh-refused` /
`md5-mismatch` / `failed`），`step` / `facts` 出现时给出更多机器可读的上下文；`error` 是随机器语言的
人类文本（人读的，不要按字符串匹配分支）。用法错误仍是退出 2 + stderr，不产 JSON。

**2c. POSIX 路径在 Git Bash 下不会被改写成别的东西。** `--base`、`--data-dir`、`--clone`、`verify --path`
在 Git Bash 里若被 MSYS 改写（`/vol4/x` → `C:/Program Files/Git/vol4/x`），按 shell 自报的
`EXEPATH` 根前缀还原并在 stderr 提示；还原不了的（不是 MSYS 根前缀、或本就不是 POSIX 路径）
拒绝并列明出路（`MSYS_NO_PATHCONV=1` 或双斜杠 `//vol4/x`）。`verify --path` 是资源 URL 子串，
允许相对值，只修复被改写的那两种形状。

**3. 一个版本号只对应一份产物。** 同一个 `--out` 里已经有**另一个提交**的同号记录时，`build` 拒绝。
这是 [local-build-and-verify.md §0](local-build-and-verify.md) 那条铁律（1.0.8：四份安装包三个内容）
的机器版；同一个提交可以重建。

**4. `build-<target>.json` 是部署唯一信的东西。** 记录 `version / ref / commit / buildId / worktree /
winUnpacked / packaging / artifacts[{name, bytes, sha256}]`。`deploy` 据此决定放什么、拒什么、装完核对什么。
按目标分文件，桌面包与 fpk 可以放同一个目录（测试包的习惯）。写之前校验，读不出或不可用是用法错误。

**5. 改动类默认 dry-run。** 不加 `--yes`：重新校验产物哈希、打印计划（产物连同大小与哈希、目标、步骤、
怎么回滚），然后停下——一个子进程都不起。唯一例外是 `--backups`：只读，照常执行。

**6. 桌面的进程与文件操作仍交给 `test-local.ps1`。** 那里面全是踩出来的坑（`Start-Process` vs
`cmd start`、`/S` 直接执行、`ELECTRON_RUN_AS_NODE`、robocopy 退出码、改名式交换）。Node 负责所有跨
shell 的编排：从构建 worktree 以 `-SkipAppBuild -NoRevert -StopTimeoutSec 180`（按模式再加
`-Marker` / `-PrebuiltSetup` / `-PrebuiltUnpacked`）调用它，参数全程走 argv 数组。

**7. NAS：引擎 = `fpk-local.sh --ref`，远端逻辑 = `scripts/nas-remote-deploy.sh`。** 后者经 stdin 喂给
`ssh <host> bash -s -- <mode> <args…>`（去 `\r` 的 LF 副本），参数走 argv——带空格的标记也是一个参数。
`nas-deploy.sh` 与 CLI 共用这一份，结束两套平行实现。

**8. NAS 装完的核对走 ssh 回环的 FACT 行。** 远端脚本在 NAS 本机打 `/api/version` 与
`/api/build/marker`（都是 loopback 免令牌的路由），以 `FACT /api/version=<json>` / `FACT marker=<json>`
打印；Node 拿构建记录里的 `commit` / `buildId` 来判。不需要 NAS 令牌，不碰登录态。

**9. 轮次账本要分两处处理。** `test-build-version.mjs` 的 N+1 检查排在「已盖过」短路**之前**，
所以同一个号第二次盖必被拒——而 `deploy desktop` 经 ps1 第 2 步会再盖一次。

- 桌面：子进程拿到的是一份每次命令都清空的**临时账本**（脚本自带的 `TEST_BUILD_ROUND_FILE` 覆盖口），
  开发者自己的账本碰都不碰。
- WSL 克隆：那本账是构建机的历史（哪个核心版本用到第几轮），要留着。`--ref` 路径只把**该核心版本**的
  已用最高轮次压到「请求轮次 − 1」：同一个号可重试，更老的号照旧拒，其余条目不动；盖章后脚本写回请求轮次。

**10. NAS 的来源仓库取主工作树。** linked worktree 的 `.git` 是一个文件，里面写的是 `F:/…` 这种
宿主路径，WSL 里的 Linux git 读不了（实测 `fatal: not a git repository`）。所有 worktree 的对象与
普通引用本来就在主仓库（`--git-common-dir` 所在处）的对象库里，所以 `--source` 传主工作树。

**11. 旧脚本一个不删。** `test-local.ps1`、`fpk-local.sh`、`nas-deploy.sh` 命令行接口全部保留，只做了
小修：`fpk-local.sh` 加 `--ref` / `--source`、依赖随 lockfile、清陈旧产物；`nas-deploy.sh` 改为复用
远端脚本、临时名唯一、回滚后验活；`test-local.ps1` 停进程超时可配、支持预构建产物；闸门加 `--json`。

## 流程

### `build --target desktop`（Windows）

1. 解析 `--ref` → 提交；检查 `--out` 里没有另一个提交的同号记录。
2. worktree：创建，或重置到该提交并清掉构建树；断言 HEAD 与干净树。
3. 依赖：`node_modules/.10router-lock` 记着上次安装时的 lockfile 哈希，没变不装；变了才
   `node <npm-cli.js> ci`。共三处，和手工流程一样：根目录、`cli/`（它是个独立包，`buildMitm.js`
   要的 esbuild 只在它自己的 `node_modules` 里）、打包时的 `desktop/`。`cli/` 那次带
   `--ignore-scripts`——它的 `postinstall` 会去「预热」用户自己的 `~/.10router/runtime`，不是这棵
   构建树该做的事（esbuild 的平台二进制是可选依赖包，不靠脚本也在）。
   装完先探测 `esbuild` / `electron-builder` 能否解析：它们只在构建的最后一步用到，缺了不该等
   编译跑完四分钟才知道。
4. 盖号（临时账本先清空）→ `node cli/scripts/build-cli.js` → 读 `cli/app/.next-cli-build/BUILD_ID`。
5. 打包（`--package` 不是 `none` 时）：`electron-builder --win nsis portable --x64` 或 `--win --dir`，
   输出目录在 `%TEMP%` 下（工作区里的文件监视会抓住 `app.asar` 句柄）。
6. 产物拷进 `--out`，写 `build-desktop.json`。

### `build --target nas`

1. 解析 `--ref`；清理残留的 `refs/10router-build/*`，为这个提交打一个临时引用（裸 sha 不能 fetch）。
2. `fpk-local.sh` 的 LF 副本交给 `wsl.exe -u root --exec bash`，参数 `--ref <临时引用> --source <主工作树>
   --version … --out …`：抓取 → detached → 断言 HEAD → 账本压一轮 → 依赖随 lockfile → `rm -rf .next`
   干净构建 → 组装 → smoke（20139）→ fnpack 双变体 → sha256 → 导出。
3. 临时引用删除（成功失败都删）。
4. 闸门 `fpk-deploy-gate.mjs <server.tar.gz> --json` 必须过；取它报的 BUILD_ID。
5. 写 `build-nas.json`。

### `deploy --target desktop`

读记录 → 按模式证明要部署的那棵树还是记录里的那棵（`hot` 看 worktree 的 `cli/app`，`replace` 看
`win-unpacked/resources/app`：BUILD_ID 与版本都要对得上，被重建过就拒）→ 打印计划 → `--yes` →
`test-local.ps1` → 本机回环取 `/api/version`（与 `--marker`）→ 核对。

`--cleanup`：核对全绿后删除记录里的构建 worktree——先过 `assertDisposableWorktree`（必须是本仓库的
**linked、非 main** worktree；记录里的路径被人改过或指向主检出时一律不删，报告 `cleanupRefused`）。

### `deploy --target nas`

读记录 → 每个产物重新算 sha256 → `SHA256SUMS-fpk-*.txt` 逐行对 → 打印计划 → `--yes` → 闸门 →
`ssh sudo -n true` 预检 → `scp` 到 `/tmp/10rf-deploy-<ts>.tar.gz` → `md5sum` 对账 → 远端脚本
（预解包 → BUILD_ID 核对 → 原子交换 → 重启 → health/login/dashboard/models，失败自动回滚并报
`ROLLED-BACK healthy=0|1`）→ 解析 FACT 行核对 → `--keep-backups N` 裁剪旧备份。

## 构建记录（`build-<target>.json`，`schemaVersion: 1`）

```json
{
  "schemaVersion": 1,
  "target": "desktop",
  "version": "1.9.0-test.3",
  "ref": "feat/x",
  "commit": "<40 位>",
  "pushed": true,
  "dirty": false,
  "builtAt": "2026-12-28T02:30:00.000Z",
  "buildId": "<BUILD_ID>",
  "worktree": "…\\repo-build",
  "winUnpacked": "…\\win-unpacked",
  "packaging": "full",
  "artifacts": [{ "name": "10Router-Win-Setup-1.9.0-test.3.exe", "bytes": 0, "sha256": "<64 位>" }],
  "toolchain": { "node": "v22.23.2", "platform": "win32 x64" }
}
```

nas 记录没有 `worktree` / `winUnpacked` / `packaging`，多 `platform`（fpk 文件名里的架构）与 `gate`。
桌面 `--package none` / `dir` 的记录 `artifacts` 为空（部署的是树，锚点是树的 BUILD_ID），此时必须带
`worktree`。字段一旦发布视为契约，演进靠 `schemaVersion`。

## 与初版方案的出入

| 初版 | 落地 | 为什么 |
|---|---|---|
| `build.json` 一份 | `build-<target>.json` 按目标分文件 | 两个目标的产物习惯放同一个目录，一份文件会互相覆盖 |
| 桌面默认 `--mode hot` | 默认 `replace` | `hot` 只同步应用侧构建；提交动了 `desktop/**` 时它装不全，而核对（版本 / 提交 / BUILD_ID 都来自 bundle）照样通过——静默半装。`replace` 的成本（electron-builder）在构建期已经付过 |
| 记录写 `buildId`，核对只比版本与提交 | 核对版本 · 提交 · BUILD_ID（· 标记） | 同一提交重建也会得到新的 BUILD_ID，能发现「装的是上一次的构建」 |
| 实机步骤含 `deploy desktop --mode hot --yes` | 未执行，等指令 | 任何真部署都只在用户明确要求时做 |

## 验证

### 单测（全部注入 runner / fetch：不起子进程、不连网、不碰真检出）

| 文件 | 例数 | 钉住什么 |
|---|---|---|
| `tests/unit/cli-dev-build.test.js` | 54 | 参数必填与格式；`resolveRef`；非 linked worktree 在任何改动前被拒；lockfile 决定是否 `npm ci`（三处依赖，`cli/` 带 `--ignore-scripts`）；工具探测在盖号之前；记录往返与校验；`judgeServed`；desktop / nas 两条 `run()` 的 argv 逐项；三语键一致、占位符一致、无孤儿键；`cli.js` 分发顺序 |
| `tests/unit/cli-dev-deploy.test.js` | 30 | **没有 `--yes` 时 runner 零调用**；被改动的产物 / 对不上的校验和在任何 ssh 之前退出 1；闸门失败后不上传；ssh 被拒、md5 不一致各自停在自己那步；回滚与不匹配退出 1；远端脚本经 stdin 为 LF、参数为 argv；`--backups` / `--rollback` 的闸门 |
| `tests/unit/shell-scripts-syntax.test.js` | 21 | 提交的 `.sh` 是 LF 且能过 `bash -n`；远端脚本的输出前缀与 `parseFacts` 一致、模式集合与 `runRemote` 一致；`fpk-local.sh` / `test-local.ps1` 接受 CLI 传的每个开关；账本「压一轮」逻辑对着真账本副本跑 |
| `tests/unit/fpk-deploy-gate-json.test.js` | 6 | `--json` 只输出一个 JSON 对象；退出码即结论；两种模式结论一致 |

写测试时抓出 5 个真 bug（`depsUpToDate` ENOENT、导出目录缺失时 `readdirSync` ENOENT、计划里
`sha256 undefined`、校验和文件丢失时崩溃、远端输出带 `\r` 时 FACT 行全丢）；对齐真实脚本时抓出 7 处
（见提交说明）；实机又抓出 3 处（`cli/` 依赖未装、提示的命令形式错误、查账输出被回显）。

### 实机记录（2026-12-28，Windows 10 · Node 22.23.2 · WSL archlinux；被验证的提交 `13d456b3d`）

两个目标的产物放进同一个目录，全程没有碰正在运行的桌面应用与 NAS。

| 步骤 | 结果 |
|---|---|
| `build --target nas` | 约 5 分钟：抓取 → 盖号 → 干净构建 → smoke（20139）全绿 → fpk 双变体 → 导出校验和 OK → 闸门过（35.1 MB / 5772 条目 / 2113 个 node_modules 文件）→ `build-nas.json`，BUILD_ID `KZpWTtnyq3oOMl5ntXGTR`。临时引用两侧无残留；克隆干净、版本已回退、账本 `1.9.0 = 3`（16 个条目全在） |
| `build --target desktop` 第一次 | **失败，暴露真问题**：编译跑完后 `build-cli.js` 最后一步的 `buildMitm.js` 找不到 `esbuild`——`cli/` 是独立包，新 worktree 没装它的依赖（主检出能跑，是因为过去在 `cli/` 下装过一次）。修法即上面流程第 3 步：三处依赖、`cli/` 用 `--ignore-scripts`、构建前探测 |
| `build --target desktop` 第二次 | 约 4.7 分钟：复用 worktree，根目录与 `desktop/` 的依赖跳过，`cli/` 2 秒装完，盖号从干净的 `1.8.9` 起，MITM 打包成功，electron-builder 出 Setup / blockmap / Portable → `build-desktop.json` |
| `build --target desktop` 第三次 | **305 秒**，纯复用：三处依赖全部跳过；输出干净（无查账回显、`git clean` 零行）。同一提交得到新的 BUILD_ID |
| `deploy --target nas` dry-run | 真产物逐个重算 sha256 与记录一致、`SHA256SUMS` 逐行对；中 / 英 / `--json` 三种输出；零子进程 |
| `deploy --target desktop` dry-run | `replace` / `hot` / `install`：待部署的树的 BUILD_ID 与版本对得上、113 MB 安装包哈希对得上；零子进程 |
| 反例 | 篡改一字节的 tar 加 `--yes` → 在任何 ssh 之前退出 1；**陈旧记录**（第二次的记录配第三次重建的树）→ `replace` / `hot` 加 `--yes` 也被拒并指出路，`install` 照常；缺桌面记录 → 退出 2 点名 `build-desktop.json`；未知 ref → 退出 1；同号换提交 → 退出 1 |
| 旧脚本 | `bash scripts/nas-deploy.sh 1.9.0-test.3 --dry-run`（显式版本 / 取最新 / 帮助 / 缺文件）照常 |

实机还改掉两处：`fpk-local.sh` 结尾提示与五个脚本注释把命令写成了位置参数形式（`10router deploy nas`），
照着敲是用法错误——统一为 `--target nas`；`resolveRef` 的查账输出此前会被当成进度回显。

**没有做（等指令）**：`deploy --target nas --backups`（会连 NAS）、任何 `--yes` 的真部署。

## 非目标

- 不做 CI 发版（tag → Release → npm）——那是 `release-checklist.md` 的事，`--version` 的形态约束和闸门
  的 `-test.N` 检查正是为了把测试包挡在发版路径之外。
- 不重写 `test-local.ps1` 与 `fpk-local.sh` 的内部逻辑；不为单个客户端做特化。
- 不自动判断「该 hot 还是 replace」——取决于改了什么，由调用方选；默认选保守的那个。
