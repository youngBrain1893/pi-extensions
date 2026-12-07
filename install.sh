#!/usr/bin/env bash
# install.sh — 把本仓库的两个扩展装进 ~/.pi/agent/extensions/
#
#   ./install.sh            软链（默认）：仓库是唯一真源，改完即时生效
#   ./install.sh --copy     拷贝：仓库与安装副本独立（适合 Desktop 被 iCloud 优化的场景）
#   ./install.sh --status   查看安装状态
#   ./install.sh --uninstall 删除安装目录 / 软链
#
# 注意：本脚本只装「扩展代码」。你的 custom-provider.json / provider-throttle.json
# 是按机器/项目放的本地配置，不在仓库里（见 .gitignore），换设备要另外准备。

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="${PI_EXTENSIONS_DIR:-${HOME}/.pi/agent/extensions}"
NAMES="custom-provider provider-throttle"
MODE="link"

usage() { sed -n '2,11p' "$0"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --link|-l) MODE="link" ;;
    --copy|-c) MODE="copy" ;;
    --status|-s) MODE="status" ;;
    --uninstall|--unlink|-u) MODE="uninstall" ;;
    --dir) shift; EXT_DIR="${1:?--dir needs a path}" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

timestamp() { date +%Y%m%d-%H%M%S; }

# 备份目录放在 extensions 外面：pi 会扫描 extensions/ 下的每个子目录，
# 留着 .bak-xxx 目录会被当成第二个扩展加载（命令重名、provider 重复注册）。
BACKUP_DIR="${EXT_DIR%/extensions}/extensions-backups/$(timestamp)"

# 备份已存在的安装目标（软链 / 目录都适用），并打印结果
backup_if_exists() {
  local dst="$1"
  if [ -L "$dst" ] || [ -e "$dst" ]; then
    mkdir -p "$BACKUP_DIR"
    local name; name="$(basename "$dst")"
    mv "$dst" "${BACKUP_DIR}/${name}"
    echo "   backed up $dst -> ${BACKUP_DIR}/${name}"
  fi
}

link_one() {
  local name="$1"
  local src="${REPO_DIR}/extensions/${name}"
  local dst="${EXT_DIR}/${name}"
  [ -d "$src" ] || { echo "!! missing source: $src" >&2; exit 1; }
  mkdir -p "$EXT_DIR"
  backup_if_exists "$dst"
  ln -s "$src" "$dst"
  echo "   linked $dst -> $src"
}

copy_one() {
  local name="$1"
  local src="${REPO_DIR}/extensions/${name}"
  local dst="${EXT_DIR}/${name}"
  [ -d "$src" ] || { echo "!! missing source: $src" >&2; exit 1; }
  mkdir -p "$EXT_DIR"
  backup_if_exists "$dst"
  cp -R "$src" "$dst"
  echo "   copied $src -> $dst"
}

remove_one() {
  local name="$1"
  local dst="${EXT_DIR}/${name}"
  if [ -L "$dst" ]; then
    rm -f "$dst"; echo "   removed link $dst"
  elif [ -d "$dst" ]; then
    rm -rf "$dst"; echo "   removed $dst"
  else
    echo "   $dst not installed"
  fi
}

status_one() {
  local name="$1"
  local dst="${EXT_DIR}/${name}"
  if [ -L "$dst" ]; then
    echo "   $name: symlink -> $(readlink "$dst")"
  elif [ -d "$dst" ]; then
    if diff -rq "${REPO_DIR}/extensions/${name}" "$dst" >/dev/null 2>&1; then
      echo "   $name: copied (in sync with repo)"
    else
      echo "   $name: copied (DIFFERS from repo — run ./install.sh --copy to update)"
    fi
  else
    echo "   $name: not installed"
  fi
}

echo "repo:   ${REPO_DIR}"
echo "target: ${EXT_DIR}"

case "$MODE" in
  link)
    for n in $NAMES; do link_one "$n"; done
    echo "installed (symlink). restart pi or run /reload"
    ;;
  copy)
    for n in $NAMES; do copy_one "$n"; done
    echo "installed (copy). restart pi or run /reload"
    ;;
  uninstall)
    for n in $NAMES; do remove_one "$n"; done
    echo "uninstalled (repo untouched)"
    ;;
  status)
    for n in $NAMES; do status_one "$n"; done
    ;;
esac