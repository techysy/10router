#!/usr/bin/env bash
# 10Router NAS 侧热替换脚本 —— 在 NAS 上跑(由 Windows 侧经 stdin 喂给 ssh):
#   ssh nas bash -s -- deploy   <BASE> <TS> <TAR> <DATA_DIR> <PORT> <BUILD_ID> [NEEDLE] < scripts/nas-remote-deploy.sh
#   ssh nas bash -s -- backups  <BASE>                                                      < scripts/nas-remote-deploy.sh
#   ssh nas bash -s -- rollback <BASE> <server.bak-…> <PORT>                               < scripts/nas-remote-deploy.sh
#   ssh nas bash -s -- prune    <BASE> <KEEP>                                               < scripts/nas-remote-deploy.sh
#
# 两个调用方共用这一份:scripts/nas-deploy.sh(Git Bash)与 `10router deploy --target nas`(Node)。
# 以前远端逻辑内嵌在 nas-deploy.sh 的 heredoc 里(本地展开 + 逐字符转义),与
# scripts/fpk-hot-replace.sh 是两套平行实现;现在参数一律走 argv,这里只看位置参数。
# 喂之前记得去掉 \r(Windows 检出在 autocrlf=true 下是 CRLF,远端 bash 会噎住)。
#
# 输出约定(调用方按行解析,前缀别改):
#   -- [NAS] …                      进度
#   FACT /api/version=<json>        现役服务自报(本机 loopback,不需要令牌)
#   FACT marker=<json>              /api/build/marker 的应答(给了 NEEDLE 时)
#   DEPLOY-DONE <TS>                部署且内置验证全部通过
#   ROLLED-BACK healthy=<0|1>       验证失败已自动换回旧版,及其后 health 是否就绪
#   BACKUP <name> <bytes>           backups 模式,每份备份一行
#   PRUNED <name>                   prune 模式,每删一份一行
#   ROLLBACK-DONE <name>            手动回滚完成
#
# 流程与铁律出自 docs/zh-CN/fnos-hot-replace-deploy.md §2:
# - **先换文件再重启**:appcenter-cli stop 之后 ~72s fnOS 守护会自动拉起,
#   "先停再慢慢解包"会让它读到半成品;
# - 预解包/属主都在应用还跑着时做,交换只剩两个 rename;
# - 服务用户是 10router,chown 不对就起不来;
# - 数据在 @appdata/10router,热替换只动 @appcenter 代码目录,不碰数据。
#
# 验证(装后闭环):health {"ok":true} + dashboard/login 200 + /v1/models + BUILD_ID 与本地 tar 一致
#   —— health 全绿但页面 500 真发生过(test-report-test17),只看 health 不够。
# 任一验证失败 → 自动换回 server.bak-<ts> 并重启回旧版,等 health 60s 并报告结果。
set -Eeuo pipefail

MODE="${1:-}"
shift || true
fail() { echo "✗ [NAS] $*"; exit 1; }
APPCTL=/usr/local/bin/appcenter-cli
PORT=""

# 等 health 出现 {"ok":true};成功把应答打到 stdout 返回 0,失败把最后一次应答打到 stdout 返回 1
health_wait() {
  local tries=$1 h=""
  for _ in $(seq 1 "$tries"); do
    h=$(curl -sf -m 3 "http://127.0.0.1:$PORT/api/health" 2>/dev/null) || h=""
    if printf '%s' "$h" | grep -q '"ok":true'; then printf '%s' "$h"; return 0; fi
    sleep 1
  done
  printf '%s' "$h"
  return 1
}

case "$MODE" in
deploy)
  [ $# -ge 6 ] || fail "deploy 需要 <BASE> <TS> <TAR> <DATA_DIR> <PORT> <BUILD_ID> [NEEDLE]"
  BASE=$1 TS=$2 TAR=$3 DATA_DIR=$4 PORT=$5 BUILD_ID=$6 NEEDLE="${7:-}"
  [ -f "$TAR" ] || fail "NAS 上没有 $TAR(上传没成功?)"
  # 任何出口(包括交换前的 fail)都不在 /tmp 留下这份 tar。
  trap 'rm -f "$TAR" || true' EXIT

  echo "-- [NAS] 预解包 → server.new(慢步骤,趁旧版还在服务时做)"
  sudo rm -rf "$BASE/server.new" && sudo mkdir -p "$BASE/server.new"
  sudo tar xzf "$TAR" -C "$BASE/server.new"
  [ -f "$BASE/server/.env" ] && sudo cp -a "$BASE/server/.env" "$BASE/server.new/.env" || true
  sudo chown -R 10router:10router "$BASE/server.new"
  V=$(grep -o '"version": "[^"]*"' "$BASE/server.new/package.json" | head -1 | sed 's/.*: "//;s/"//')
  B=$(cat "$BASE/server.new/.next/BUILD_ID")
  echo "-- [NAS] server.new: version=$V BUILD_ID=$B"
  [ "$B" = "$BUILD_ID" ] || fail "BUILD_ID 与本地不一致,终止(不动现役)"

  rollback() {
    # bak 存在才说明交换(至少第一个 mv)发生过;没交换就别动现役 server。
    # 两个 mv 之间崩的半残态(server 没了、bak 在)由 rm -rf 的 || true 兜住。
    [ -d "$BASE/server.bak-$TS" ] || { echo "-- [NAS] 交换未发生,无需回滚"; return 0; }
    echo "-- [NAS] 回滚 → server.bak-$TS"
    sudo "$APPCTL" stop 10router || true
    sudo rm -rf "$BASE/server" || true
    sudo mv "$BASE/server.bak-$TS" "$BASE/server"
    sudo "$APPCTL" start 10router || true
    # 换回去不等于活过来:等 health 并把结果报出去,调用方才知道该不该叫人。
    if h=$(health_wait 60); then
      echo "ROLLED-BACK healthy=1"
    else
      echo "ROLLED-BACK healthy=0"
      echo "✗ [NAS] 回滚后 health 60s 未就绪:$h"
    fi
    rm -f "$TAR" || true
  }
  # trap 必须在**第一个 mv 之前**装好:两个 mv 之间失败(磁盘满等)会留下"没有 server 目录"的半残态,
  # 装得晚就没人回滚了。
  trap 'rollback; exit 1' ERR

  echo "-- [NAS] 原子交换(两个 rename,瞬间;随后走 appcenter 重启)"
  sudo mv "$BASE/server" "$BASE/server.bak-$TS"
  sudo mv "$BASE/server.new" "$BASE/server"

  sudo "$APPCTL" stop 10router || true
  sudo "$APPCTL" start 10router

  echo "-- [NAS] 验证(health 最多 90s)"
  h=$(health_wait 90) || { echo "✗ [NAS] health 90s 未就绪:$h"; false; }
  echo "-- [NAS] health: $h"
  l=$(curl -s -o /dev/null -w '%{http_code}' -m 10 "http://127.0.0.1:$PORT/login")
  [ "$l" = 200 ] || { echo "✗ [NAS] login 页异常:$l"; false; }
  # dashboard 验证登录态(health 绿但页面 500 真发生过,test-report-test17)。
  # 用 initial-password 真登录拿 cookie;用户改过口令(401)时退化为"未登录必须 307 去 /login"——
  # 307 同样能证明 SSR 路由活着,且不会用错误口令穷举。
  PW=$(sudo head -1 "$DATA_DIR/initial-password" 2>/dev/null || true)
  JAR=/tmp/10rf-smoke-$TS.jar; rm -f "$JAR"
  d=""
  if [ -n "$PW" ] && printf '%s' "$PW" | grep -qE '^[A-Za-z0-9+/=._-]+$'; then
    lc=$(curl -s -o /dev/null -w '%{http_code}' -c "$JAR" -m 10 -H 'Content-Type: application/json' \
             -d "{\"password\":\"$PW\"}" "http://127.0.0.1:$PORT/api/auth/login")
    if [ "$lc" = 200 ]; then
      d=$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" -m 15 "http://127.0.0.1:$PORT/dashboard")
      [ "$d" = 200 ] && echo "-- [NAS] dashboard=200(登录态 SSR 通过)"
    else
      d=$(curl -s -o /dev/null -w '%{http_code}' -m 15 "http://127.0.0.1:$PORT/dashboard")
      [ "$d" = 307 ] && echo "-- [NAS] dashboard=307(口令已改,按未登录重定向判定通过)"
    fi
  else
    d=$(curl -s -o /dev/null -w '%{http_code}' -m 15 "http://127.0.0.1:$PORT/dashboard")
    [ "$d" = 307 ] && echo "-- [NAS] dashboard=307(未登录重定向,判定通过)"
  fi
  [ "$d" = 200 ] || [ "$d" = 307 ] || { echo "✗ [NAS] dashboard 异常:$d"; false; }
  rm -f "$JAR"
  # 不用 "| head -c 60" 截断:pipefail 下 head 先退会吃 SIGPIPE(curl exit 23)
  # 触发 ERR→回滚且无任何 ✗ 输出(test.26 部署实锤的竞态)。case 本来就只匹配前缀。
  # /v1/models 对接了 live 目录的 provider 逐个串行 await 上游解析器,冷启动首打
  # 可到 5-14s(test.13 两次部署实锤:-m 10 撞线空返回→误回滚;同一 bundle smoke
  # 与手测全绿)。放宽到 -m 30 并给两次机会——models 慢是上游延迟,不是包坏。
  m=""
  for _try in 1 2; do
    m=$(curl -s -m 30 "http://127.0.0.1:$PORT/v1/models" || true)
    case "$m" in '{"object"'*data*) break ;; esac
    m=""
    sleep 2
  done
  case "$m" in '{"object"'*data*) ;; *) echo "✗ [NAS] /v1/models 异常: $m"; false ;; esac
  echo "-- [NAS] login=200 dashboard=$d models=ok"
  # 事实交给调用方判(10router deploy --target nas 拿 build-nas.json 里的 commit/buildId 比对):
  # loopback 不需要令牌,/api/version 与 /api/build/marker 都在本机打。
  echo "FACT /api/version=$(curl -s -m 10 "http://127.0.0.1:$PORT/api/version" | tr -d '\n')"
  [ -z "$NEEDLE" ] || echo "FACT marker=$(curl -s -m 60 -G --data-urlencode "needle=$NEEDLE" "http://127.0.0.1:$PORT/api/build/marker" | tr -d '\n')"
  rm -f "$TAR"
  echo "DEPLOY-DONE $TS"
  ;;

backups)
  [ $# -ge 1 ] || fail "backups 需要 <BASE>"
  BASE=$1
  found=0
  for d in "$BASE"/server.bak-* "$BASE"/server.bak_*; do
    [ -d "$d" ] || continue
    found=1
    echo "BACKUP $(basename "$d") $(sudo du -sb "$d" | cut -f1)"
  done
  [ "$found" = 1 ] || echo "-- [NAS] 没有备份"
  ;;

rollback)
  [ $# -ge 3 ] || fail "rollback 需要 <BASE> <server.bak-…> <PORT>"
  BASE=$1 NAME=$2 PORT=$3
  case "$NAME" in
    server.bak[-_][A-Za-z0-9._-]*) ;;
    *) fail "只能回滚到 server.bak-* / server.bak_*(收到: $NAME)" ;;
  esac
  [ -d "$BASE/$NAME" ] || fail "备份不存在: $BASE/$NAME"
  TS=$(date +%s)
  echo "-- [NAS] 回滚 → $NAME(现役保留为 server.failed-$TS 以便复盘)"
  sudo "$APPCTL" stop 10router || true
  sudo mv "$BASE/server" "$BASE/server.failed-$TS"
  sudo mv "$BASE/$NAME" "$BASE/server"
  sudo "$APPCTL" start 10router
  if h=$(health_wait 90); then echo "-- [NAS] health: $h"; else fail "回滚后 health 90s 未就绪(现役在 server.failed-$TS)"; fi
  echo "FACT /api/version=$(curl -s -m 10 "http://127.0.0.1:$PORT/api/version" | tr -d '\n')"
  echo "ROLLBACK-DONE $NAME"
  ;;

prune)
  # 只在调用方明确要求时才删(10router deploy --target nas --keep-backups N --yes):保留最新 N 份,其余删掉。
  [ $# -ge 2 ] || fail "prune 需要 <BASE> <KEEP>"
  BASE=$1 KEEP=$2
  case "$KEEP" in ''|*[!0-9]*) fail "KEEP 必须是非负整数(收到: $KEEP)" ;; esac
  for d in $({ ls -1dt "$BASE"/server.bak-* "$BASE"/server.bak_* 2>/dev/null || true; } | tail -n +"$((KEEP + 1))"); do
    sudo rm -rf "$d"
    echo "PRUNED $(basename "$d")"
  done
  ;;

*)
  fail "未知模式: '${MODE}'(deploy | backups | rollback | prune)"
  ;;
esac
