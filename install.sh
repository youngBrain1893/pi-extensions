#!/usr/bin/env bash
# install.sh — 把本仓库收录的 pi 资源装进 ~/.pi/agent/
#
# 支持四类资源（目录里没有的类型自动跳过）：
#   extensions/<name>/     → ~/.pi/agent/extensions/<name>     目录
#   skills/<name>/         → ~/.pi/agent/skills/<name>         目录（含 SKILL.md）
#   prompts/<name>.md      → ~/.pi/agent/prompts/<name>.md     文件
#   themes/<name>.json     → ~/.pi/agent/themes/<name>.json    文件
#
#   ./install.sh            软链（默认）：仓库是唯一真源，改完即时生效
#   ./install.sh --copy     拷贝：仓库与安装副本独立（适合 Desktop 被 iCloud 优化的场景）
#   ./install.sh --status   查看安装状态
#   ./install.sh --uninstall 删除安装目标（软链/拷贝），不动仓库
#
# 注意：本脚本只装「资源代码」。你的 custom-provider.json / provider-throttle.json
# 是按机器/项目放的本地配置，不在仓库里（见 .gitignore），换设备要另外准备。

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="${PI_AGENT_DIR:-${HOME}/.pi/agent}"
MODE="link"

usage() { sed -n '2,15p' "$0"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --link|-l) MODE="link" ;;
    --copy|-c) MODE="copy" ;;
    --status|-s) MODE="status" ;;
    --uninstall|--unlink|-u) MODE="uninstall" ;;
    --dir) shift; AGENT_DIR="${1:?--dir needs a path}" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

timestamp() { date +%Y%m%d-%H%M%S; }

# 备份目录放在资源发现目录外面：pi 会扫描每个子目录，
# 留着 .bak-xxx 会被当成第二个扩展/skill 加载（命令重名、provider 重复注册）。
backup_dir_for() { echo "${AGENT_DIR}/$1-backups/$(timestamp)"; }

# 备份已存在的安装目标（软链 / 文件 / 目录都适用）
backup_if_exists() {
  local dst="$1" type="$2"
  if [ -L "$dst" ] || [ -e "$dst" ]; then
    local dir; dir="$(backup_dir_for "$type")"
    mkdir -p "$dir"
    mv "$dst" "${dir}/$(basename "$dst")"
    echo "   backed up $dst -> ${dir}/$(basename "$dst")"
  fi
}

# 列出某类资源在仓库里的条目：目录类传 "extensions"，文件类传 "themes"
list_entries() {
  local type="$1" dir="${REPO_DIR}/$1"
  [ -d "$dir" ] || return 0
  case "$type" in
    prompts|themes)
      ls -1 "$dir" 2>/dev/null | while read -r name; do
        [ -f "${dir}/${name}" ] && echo "$name"
      done
      ;;
    *) # extensions / skills：每个子目录是一条
      ls -1 "$dir" 2>/dev/null | while read -r name; do
        [ -d "${dir}/${name}" ] && echo "$name"
      done
      ;;
  esac
}

install_one() {
  local type="$1" name="$2"
  local src="${REPO_DIR}/${type}/${name}"
  local dst="${AGENT_DIR}/${type}/${name}"
  [ -e "$src" ] || { echo "!! missing source: $src" >&2; exit 1; }
  mkdir -p "${AGENT_DIR}/${type}"
  backup_if_exists "$dst" "$type"
  if [ "$MODE" = "copy" ]; then
    rm -rf "$dst"
    cp -R "$src" "$dst"
    echo "   copied $type/$name"
  else
    ln -s "$src" "$dst"
    echo "   linked $type/$name -> $src"
  fi
}

remove_one() {
  local type="$1" name="$2"
  local dst="${AGENT_DIR}/${type}/${name}"
  if [ -L "$dst" ] || [ -e "$dst" ]; then
    rm -rf "$dst" && echo "   removed $type/$name"
  else
    echo "   $type/$name not installed"
  fi
}

status_one() {
  local type="$1" name="$2"
  local dst="${AGENT_DIR}/${type}/${name}"
  if [ -L "$dst" ]; then
    echo "   $type/$name: symlink -> $(readlink "$dst")"
  elif [ -d "$dst" ] || [ -f "$dst" ]; then
    if diff -rq "${REPO_DIR}/${type}/${name}" "$dst" >/dev/null 2>&1; then
      echo "   $type/$name: copied (in sync with repo)"
    else
      echo "   $type/$name: copied (DIFFERS from repo — run ./install.sh --copy to update)"
    fi
  else
    echo "   $type/$name: not installed"
  fi
}

echo "repo:   ${REPO_DIR}"
echo "target: ${AGENT_DIR}"

installed=0
for type in extensions skills prompts themes; do
  entries="$(list_entries "$type")"
  [ -n "$entries" ] || continue
  echo "── $type"
  for name in $entries; do
    case "$MODE" in
      link|copy) install_one "$type" "$name" ;;
      uninstall) remove_one "$type" "$name" ;;
      status) status_one "$type" "$name" ;;
    esac
    installed=$((installed + 1))
  done
done

if [ "$installed" -eq 0 ]; then
  echo "   (repo 里还没有可安装的资源；往 extensions/ skills/ prompts/ themes/ 加内容)"
fi

case "$MODE" in
  link|copy) echo "installed ($MODE). restart pi or run /reload" ;;
  uninstall) echo "uninstalled (repo untouched)" ;;
esac