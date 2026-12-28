#!/usr/bin/env bash
# 10Router NAS 热替换部署线(在 Git Bash / Windows 侧跑;WSL 没有 ssh,别在 WSL 里跑本脚本):
#   预检 → 闸门 → 传 server tar → NAS 预解包 → 原子交换 → appcenter 重启 → 验证;验证失败自动回滚旧版
#   远端逻辑在 scripts/nas-remote-deploy.sh(与 `10router deploy --target nas` 共用同一份),经 stdin 喂给 ssh。
#
# 输入是 scripts/fpk-local.sh(WSL 打包线)导出的 server tar:
#   bash scripts/nas-deploy.sh [版本号] [--dry-run]
# 不传版本号 = fnos-packaging/ 里最新的 10router-*-server.tar.gz。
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
# 任一验证失败 → 自动换回 server.bak-<ts> 并重启回旧版。
set -euo pipefail

SSH_HOST="${NAS_SSH:-nas}"
BASE="${NAS_BASE:-/vol4/@appcenter/10router}"
DATA_DIR="${NAS_DATA_DIR:-/vol4/@appdata/10router}"
PORT="${NAS_PORT:-20127}"
DRY=0
VER=""
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    -h|--help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) VER="$a" ;;
  esac
done

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PKG="$REPO/fnos-packaging"
if [ -z "$VER" ]; then
  TAR=$(ls -1t "$PKG"/10router-*-server.tar.gz 2>/dev/null | head -1 || true)
  [ -n "$TAR" ] || { echo "✗ fnos-packaging/ 里没有 10router-*-server.tar.gz(先跑 WSL 打包线 scripts/fpk-local.sh)"; exit 1; }
else
  TAR="$PKG/10router-$VER-server.tar.gz"
  [ -f "$TAR" ] || { echo "✗ 找不到 $TAR"; exit 1; }
fi
VER=$(basename "$TAR" | sed 's/^10router-//;s/-server\.tar\.gz$//')

# tar 必须来自 fpk-local.sh 的完整流水线(组装校验+smoke+fnpack 都过了)。
# 只有 fnpack 真打了包才会留下同版本的 url fpk 与 SHA256SUMS——手搓散装 tar 在这里被拒。
[ -f "$PKG/10router-$VER-url-x86.fpk" ] || { echo "✗ 本地没有同版本 url fpk(10router-$VER-url-x86.fpk)——tar 可能来路不完整"; exit 1; }
[ -f "$PKG/SHA256SUMS-fpk-$VER.txt" ] || { echo "✗ 本地没有同版本 SHA256SUMS——tar 可能来路不完整"; exit 1; }

echo "== 部署 $VER($(du -h "$TAR" | cut -f1)) → $SSH_HOST:$BASE"
if [ "$DRY" = 1 ]; then echo "(dry-run:验证以上前置后退出,不连 NAS)"; exit 0; fi

echo "== 预检 ssh/sudo"
ssh -o BatchMode=yes "$SSH_HOST" "echo ok" >/dev/null || { echo "✗ ssh $SSH_HOST 不通"; exit 1; }
ssh -o BatchMode=yes "$SSH_HOST" "sudo -n true" 2>/dev/null || { echo "✗ sudo 不可用(nas 需免密 sudo)"; exit 1; }

# tar 由 `tar czf … .` 生成,成员名带 ./ 前缀;两种写法都试,防打包端形态变化
LOCAL_BID=$(tar xzOf "$TAR" ./.next/BUILD_ID 2>/dev/null || tar xzOf "$TAR" .next/BUILD_ID 2>/dev/null || true)
[ -n "$LOCAL_BID" ] || { echo "✗ tar 里读不到 .next/BUILD_ID"; exit 1; }
echo "== 本地 BUILD_ID: $LOCAL_BID"

# 文档(fnos-hot-replace-deploy.md §7)写明必跑的闸门,此前没有任何流程调用它:
# 体积/条目数/node_modules 真实文件数下限、绝对符号链接、版本必须是 -test.N、BUILD_ID。
node "$REPO/scripts/fpk-deploy-gate.mjs" "$TAR"

TS=$(date +%s)
# 唯一的远端临时名:固定名在两次部署撞车时会互相覆盖,而且旧脚本从不清理。
REMOTE_TAR="/tmp/10rf-deploy-$TS.tar.gz"
echo "== 上传 server tar → $SSH_HOST:$REMOTE_TAR"
scp -q -o BatchMode=yes "$TAR" "$SSH_HOST:$REMOTE_TAR"
NAS_MD5=$(ssh -o BatchMode=yes "$SSH_HOST" "md5sum '$REMOTE_TAR'" | cut -d' ' -f1)
LOC_MD5=$(md5sum "$TAR" | cut -d' ' -f1)
[ "$NAS_MD5" = "$LOC_MD5" ] || { echo "✗ 上传校验不一致(nas=$NAS_MD5 local=$LOC_MD5)"; exit 1; }
echo "== 上传完成(md5 一致)"

echo "== 远端:预解包 → 原子交换 → appcenter 重启 → 验证"
# 参数走 argv,远端脚本里不再有本地展开与 \$ 转义那一套(忘转义一行就会静默炸远程脚本)。
# tr 去 \r:Windows 检出在 autocrlf=true 下是 CRLF,远端 bash 会噎住。
# pipefail 下 ssh 的非零退出(含远端自动回滚后的 exit 1)会让本脚本在此终止。
tr -d '\r' < "$REPO/scripts/nas-remote-deploy.sh" \
  | ssh -o BatchMode=yes "$SSH_HOST" bash -s -- deploy "$BASE" "$TS" "$REMOTE_TAR" "$DATA_DIR" "$PORT" "$LOCAL_BID"

echo
echo "✅ $VER 部署完成且验证通过。回滚备份保留在 NAS:$BASE/server.bak-$TS(跑稳几天后删,一份约 85MB)"
