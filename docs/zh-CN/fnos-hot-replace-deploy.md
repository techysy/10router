# fnOS/NAS 热替换部署：不重装 fpk 更新 10Router

> 适用：把新构建的 server 产物换到一台**已安装** 10Router 的 fnOS 上（如 31.101）。
> 与 `local-build-and-verify.md` 的分工：那篇 §3 的 fpk 通道验证的是**安装器本身**；
> 日常只更新代码用本文的**热替换**——换产物 → 重启，等价于 Windows 的 §2.2 就地替换。
> 首次来源：2026-09-12 把 31.101 从 1.1.0 热替换到 1.1.1-test.1（产物出自 31.31 构建机）。

## 0. 拓扑与资源

| 机器 | 角色 |
|---|---|
| `ssh nas`（192.168.31.101，yangyu，免密 sudo） | 目标机：fpk 应用在 `/vol4/@appcenter/10router/`（`server/` = 代码，数据在 `/vol4/@appdata/10router`），端口 **20127**，应用日志 `/var/log/apps/10router.log` |
| `ssh arch`（192.168.31.31，yangyu） | 构建机：repo `~/projects/10router`，组装目录 `~/projects/10router-fnos`（其 `app/server` = 补拷完外部目录的完整 standalone）；对 NAS 免密 ssh，可直传 |

服务生命周期管理一律走 `sudo /usr/local/bin/appcenter-cli {list,status,stop,start} 10router`
（root 专属二进制；`fnpack` 只有 build/create，管不了装包/启停）。

## 1. 产物从哪来

两条路，终点都是「补拷过外部目录的 standalone」：

1. **用现成的**：arch `~/projects/10router-fnos/app/server` 是上次组装留下的完整产物。
   先核对 `package.json` 的 version 和 `.next/BUILD_ID` 是不是你要的那次构建，别拿旧产物当新的。
2. **新构建**（repo 内 `npm run build`，postbuild 自动补 static/public/custom-server.js），
   然后手动补拷 **standalone 不包含**的外部目录——漏了运行时直接 module not found。
   清单以 `.github/workflows/build-fpk.yml` 的 COPY 步为准：

   ```bash
   cd <repo>/.next/standalone
   cp -r ../../open-sse .
   cp -r ../../src/mitm src/
   mkdir -p node_modules
   cp -r ../../node_modules/{node-forge,sql.js,next,better-sqlite3} node_modules/
cp ../../announcements.json .   # 公告数据源(客户端从 GitHub raw 直读,本地副本仅兜底)
   ```

   **测试构建必须盖印版本号**（否则仪表盘/manifest 显示的是 release 版本号，
   与线上 release 产物无法区分——2026-09-27 前的热替换曾全部漏盖）：

   ```bash
   node scripts/test-build-version.mjs 1.2.2-test.N   # 盖印 package.json×3 + manifest（不提交）
   npm run build
   # 测完: node scripts/test-build-version.mjs --revert
   ```

### 1b. 构建机被其他分支占用时：隔离 worktree + 补丁

构建机的 `~/projects/10router` 可能正被另一个会话用在别的分支上（2026-09-26：停在 `2.0.0`、带未提交的
fnos-packaging 改动）。**不要在那个检出里 `git am` / `rm -rf .next` / 构建**，也不必为部署而推送 origin：

```bash
# 本机：把要部署的提交导成补丁（<base> = 构建机上已有的提交）
git format-patch -q <base>..main -o /tmp/10r-patches && scp /tmp/10r-patches/*.patch arch:/tmp/10r-patches/

# 构建机：独立 worktree 里构建，不碰主检出
cd ~/projects/10router && git worktree add --detach ~/projects/10router-main-build <base>
cd ~/projects/10router-main-build && git am /tmp/10r-patches/*.patch
node scripts/test-build-version.mjs 1.2.1-test.N
cp ../10router/package-lock.json . && npm ci        # 仓库没提交 lockfile；两分支依赖一致时复用
npm run build                                        # 新 worktree 没有旧 .next，天然干净
# … 按 §1 补拷外部目录、打包 …
git -C ~/projects/10router worktree remove --force ~/projects/10router-main-build   # 用完即删
```

## 2. 部署：预解包 → 原子交换 → 生命周期重启

```bash
# arch 上打包直传
cd ~/projects/10router-fnos/app/server
tar czf /tmp/10rf-server.tar.gz .
scp /tmp/10rf-server.tar.gz yangyu@192.168.31.101:/tmp/
```

NAS 上（sudo）分三段：

```bash
BASE=/vol4/@appcenter/10router

# ① 预解包（慢步骤，应用照跑；version/BUILD_ID 先验一遍再往下走）
sudo rm -rf $BASE/server.new && sudo mkdir -p $BASE/server.new
sudo tar xzf /tmp/10rf-server.tar.gz -C $BASE/server.new
[ -f $BASE/server/.env ] && sudo cp -a $BASE/server/.env $BASE/server.new/.env   # ★ 有就必须保留；31.101 的 fpk 没有 server/.env（密钥在数据目录 jwt-secret 等），跳过即可
sudo chown -R 10router:10router $BASE/server.new       # 服务用户是 10router，属主不对起不来
grep -o '"version": "[^"]*"' $BASE/server.new/package.json
cat $BASE/server.new/.next/BUILD_ID

# ② 原子交换（两个 rename，瞬间完成；运行中进程靠 fd 访问旧目录，不受影响）
sudo mv $BASE/server $BASE/server.bak_<旧版本>
sudo mv $BASE/server.new $BASE/server

# ③ 走 fnOS 生命周期重启（别手动 kill node，会脱离管理）。
# stop 和 start 两条都要执行 —— stop 之后应用就是停着的，不会自己起来；
# 漏了 start 服务就停在那里（2026-11-05 实测踩过：只发了 stop，服务挂到人工拉起）。
sudo /usr/local/bin/appcenter-cli stop 10router
sudo /usr/local/bin/appcenter-cli start 10router
```

**为什么这么排**：预解包/chown 都是慢步骤，放在应用还跑着时做；真正的交换只剩两个 rename。
stop 的处理在守护侧耗时可达 ~72 秒（TRIMEVENT 日志可查）——所以必须「先换完文件再重启」，
反过来「先停再慢慢换」会让窗口里的 start 读到半成品。

## 3. 验证闭环

```bash
curl -s http://127.0.0.1:20127/api/health                                  # {"ok":true}
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:20127/dashboard  # 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:20127/login      # 200
curl -s http://127.0.0.1:20127/v1/models | head -c 200                     # 200 + 模型列表(本机免鉴权)
cat $BASE/server/.next/BUILD_ID                                            # 与构建机一致
sudo grep "BG_TOKEN_REFRESH\] Scheduler started" /var/log/apps/10router.log /vol4/@appdata/10router/logs/app-$(date +%F).log | tail -1
                                                                           # ≥1.2.1：重启后数秒内出现，无需打开页面
```

再从局域网另一台机器打一遍 health/dashboard（排除网络层问题）；换完代码但行为没变时，
按 `local-build-and-verify.md` §4 的正/反向标记法在 `$BASE/server` 里 grep 字面量。
浏览器记得 **Ctrl+Shift+R 硬刷新**：chunk 哈希变了，旧缓存会让你看到旧 UI，极易误判「没更上」。

## 4. 回滚

```bash
sudo /usr/local/bin/appcenter-cli stop 10router
sudo rm -rf $BASE/server && sudo mv $BASE/server.bak_<旧版本> $BASE/server
sudo /usr/local/bin/appcenter-cli start 10router
```

新版本跑稳几天后删掉 `server.bak_*`（一份 ~286MB）。

## 5. 坑清单

| 现象 / 陷阱 | 原因与做法 |
|---|---|
| 改了源码 / scp 单文件不生效 | 运行时加载 `.next` 编译 chunk；必须整包重建+替换，别手改 chunk |
| 换完起来配置全丢 | 忘了保留 `server/.env`（JWT_SECRET / INITIAL_PASSWORD / 密钥类都在里面） |
| stop 之后应用自己又起来 | fnOS 守护 ~72s 自动拉起，属正常机制；靠 stop+start 加载新文件即可 |
| 起来后 module not found | standalone 缺外部目录，按 §1 补拷（open-sse / src/mitm / node-forge / sql.js / next / better-sqlite3） |
| 起来后读不了文件 | 没做 `chown -R 10router:10router` |
| 数据会不会丢 | 不会——数据在 `/vol4/@appdata/10router`，热替换只动 `@appcenter` 下的代码目录 |
| `appcenter-cli status` 看着像脱离管理 | 其输出格式和 `list` 不同；判状态用 `sudo appcenter-cli list` |
| 想看进程环境变量 | `/proc/<pid>/environ` 连 root 都读不了（fnOS ptrace 保护）；去看应用的配置文件 |
| **装上去的是旧代码**（marker 缺失/功能没出现） | **构建机 checkout 不自动跟 main**：只 fetch 没 pull 就构建=旧代码；增量 `.next` 还会让部分新字符串假命中。铁律：构建前 `git pull --ff-only` 并核对 HEAD==origin/main；服务端有变更 `rm -rf .next` 干净重建；marker 按 dashboard(`.next/server/`)/open-sse(源文件) 两处各验一个。走 `10router build --target nas --ref <sha>` 则没有这一步可漏：只构建指定提交、断言克隆 HEAD、一律干净重建（[local-build-and-verify.md §1b](local-build-and-verify.md)）。详见 `test-report-nas-stale-checkout.md` |

## 6. 相关文件

| 路径 | 用途 |
|---|---|
| `docs/zh-CN/local-build-and-verify.md` | 测试版本号规则（`X.Y.Z-test.N`）、Windows 就地替换、fpk 全量安装通道、验证方法论 |
| `.github/workflows/build-fpk.yml` | standalone 需补拷的外部目录权威清单（§1） |
| `docs/zh-CN/test-report-INDEX.md` | 事故复盘总索引（含 NAS 场景报告，一篇一文件） |
| 31.31: `~/.hermes/skills/productivity/fnos-app-development/references/nextjs-standalone-hotfix-redeploy.md` | 本流程的原始出处（Hermes skill，含 10Router 诊断经验） |
| 31.31: `~/.hermes/skills/productivity/fnos-app-development/references/appcenter-auto-restart.md` | 72s 自动拉起的排查记录（TRIMEVENT） |
| `scripts/fpk-deploy-gate.mjs` / `scripts/fpk-hot-replace.sh` | 热替换两道门禁：构建侧预检（上传前）/ NAS 侧部署 + 自动回滚 |
| `scripts/nas-remote-deploy.sh` / `scripts/nas-deploy.sh` | Windows 侧热替换：远端逻辑（经 stdin 喂给 ssh，参数走 argv）与 Git Bash 入口；`10router deploy --target nas` 共用同一份远端脚本（§7） |
| `docs/zh-CN/spec-10router-build-deploy.md` | `10router build` / `deploy` 的规格：显式 ref 隔离构建、默认 dry-run、闭环核对 |

## 7. 门禁与自动回滚（2026-11-07 事故后固化）

> **用 CLI 时两道门禁自动串联**（[local-build-and-verify.md §1b](local-build-and-verify.md)）：
> `10router build --target nas --ref <sha> --version X.Y.Z-test.N` 只构建指定提交，出构建时跑第 1 道；
> `10router deploy --target nas --build <out>` 默认只打印计划，加 `--yes` 才跑第 2 道（经 stdin 喂给 ssh 的
> `scripts/nas-remote-deploy.sh`），结束后在 NAS 本机回环取 `/api/version`，核对 `commit` / `BUILD_ID`
> 与构建记录一致，给了 `--marker` 再查产物里有没有该字面量。远端自动回滚、核对不上都退出 1。
> 下面的手工两步原样保留。

热替换必须过两道门禁，任何一道失败都不许继续：

1. **构建侧预检**（上传前，build 机器上跑）：

   ```bash
   node scripts/fpk-deploy-gate.mjs <server.tar.gz> \
     --expect-file open-sse/services/qoderModels.js --expect-regex <本次commit特征串> \
     --expect-file node_modules/@swc/helpers/package.json
   ```

   体积下限 / 条目数 / node_modules 实体文件数 / **绝对符号链接投毒** / 版本号必须 `-test.N` / BUILD_ID 非空 / 按 commit 定制标记（从 tar 包内提取验证，不信构建盘上的文件——盘上检查会顺着 symlink 假通过）。2026-11-07 抓出过 11.5MB 的悬空链接毒包。

2. **NAS 侧部署 + 自动回滚**：

   ```bash
   scp scripts/fpk-hot-replace.sh nas:/tmp/
   ssh nas 'sudo bash /tmp/fpk-hot-replace.sh /tmp/10rf-server.tar.gz'
   ```

   解包后复检（node_modules 实体文件数、绝对符号链接）→ 原子交换 → stop+start 同会话 → **health 轮询 90s + /login、/dashboard 冒烟，失败自动 stop+mv 回滚+start**（退出码 0=成功，2=已自动回滚且健康，3=回滚后仍不健康需人工）。

红线：worktree 构建时 node_modules 必须**真拷贝**（`cp -a`）——symlink 会让 standalone 原样保留绝对链接，tar 打包后成悬空链接，NAS 上起不来；assemble 只**增补**不 `rm`——`rm -rf standalone/node_modules` 会连 Next trace 出的运行时依赖（`@swc/helpers` 等）一起删掉（2026-11-07 两次死服都是这两只手）。
