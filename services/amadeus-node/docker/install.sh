#!/usr/bin/env bash
# bash <(curl -fsSL https://amadeus-hub.master-ferrari.com/node/install.sh)
set -e
if [ -z "${BASH_VERSION:-}" ]; then exec bash "$0" "$@"; fi
set -uo pipefail
umask 077
export MSYS_NO_PATHCONV=1

base=https://raw.githubusercontent.com/Master-Ferrari/kurisu
dest=${AMADEUS_NODE_DIR:-${AMADEUS_DIR:-"$HOME/.amadeus-node"}}
mkdir -p "$dest"
dest=$(cd "$dest" && pwd)
cd "$dest"

read_env_value() {
  local key="$1" file="$2" line
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    if [[ "$line" == "$key="* ]]; then
      printf '%s' "${line#*=}"
      return 0
    fi
  done < "$file"
}

detect_engine() {
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    printf 'docker'
  elif command -v podman >/dev/null 2>&1 && podman info >/dev/null 2>&1; then
    printf 'podman'
  else
    return 1
  fi
}

saved_engine=$(read_env_value AMADEUS_ENGINE "$dest/.env")
if [[ -z "$saved_engine" && -f "$dest/config" ]]; then
  read -r saved_engine < "$dest/config" || true
  saved_engine=${saved_engine%$'\r'}
fi

engine=${ENGINE:-${AMADEUS_ENGINE:-$saved_engine}}
if [[ -z "$engine" ]]; then
  engine=$(detect_engine) || { echo 'нужен запущенный docker или podman' >&2; exit 1; }
fi
[[ "$engine" == docker || "$engine" == podman ]] || { echo "неподдерживаемый движок: $engine (ожидается docker или podman)" >&2; exit 2; }
"$engine" info >/dev/null 2>&1 || { echo "движок $engine недоступен или демон не отвечает" >&2; exit 1; }

saved_name=$(read_env_value AMADEUS_NODE_NAME "$dest/.env")
saved_volume=$(read_env_value AMADEUS_NODE_VOLUME "$dest/.env")
saved_host_gw=$(read_env_value AMADEUS_ALLOW_HOST_GATEWAY "$dest/.env")
node_name=${AMADEUS_NODE_NAME:-${saved_name:-amadeus-node}}
node_volume=${AMADEUS_NODE_VOLUME:-${saved_volume:-${node_name}_data}}
allow_host_gw=${AMADEUS_ALLOW_HOST_GATEWAY:-${saved_host_gw:-0}}
[[ "$node_name" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || { echo "некорректное имя контейнера: $node_name" >&2; exit 2; }

if [[ "$engine" == podman ]]; then
  arch_raw=$("$engine" info --format '{{.Host.Arch}}' 2>/dev/null || "$engine" info --format '{{.Architecture}}' 2>/dev/null || true)
else
  arch_raw=$("$engine" info --format '{{.Architecture}}' 2>/dev/null || "$engine" info --format '{{.Host.Arch}}' 2>/dev/null || true)
fi
arch_raw=${arch_raw%$'\r'}
case "$arch_raw" in
  x86_64|amd64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo "поддерживаются amd64 и arm64 (получено: ${arch_raw:-unknown})" >&2; exit 1 ;;
esac

download() {
  curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 10 --speed-limit 100 --speed-time 30 --retry 3 "$1" -o "$2"
}

digest() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

apparmor_enabled() {
  if [[ "$engine" == podman ]]; then
    "$engine" info --format '{{json .Host.Security.AppArmorEnabled}}' 2>/dev/null | grep -qi true
  else
    "$engine" info --format '{{json .SecurityOptions}}' 2>/dev/null | grep -qi apparmor
  fi
}

find_apparmor_parser() {
  if command -v apparmor_parser >/dev/null 2>&1; then
    command -v apparmor_parser
  elif [[ -x /usr/sbin/apparmor_parser ]]; then
    printf '/usr/sbin/apparmor_parser'
  elif [[ -x /sbin/apparmor_parser ]]; then
    printf '/sbin/apparmor_parser'
  else
    return 1
  fi
}

apparmor_profile_loaded() {
  if [[ -r /sys/kernel/security/apparmor/profiles ]]; then
    grep -Eq '^amadeus-node($| )' /sys/kernel/security/apparmor/profiles 2>/dev/null && return 0
  fi
  if command -v aa-status >/dev/null 2>&1; then
    aa-status 2>/dev/null | grep -Eq '^[[:space:]]*amadeus-node($| )' && return 0
  fi
  return 1
}

tmp=$(mktemp -d "$dest/.install.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT

files=(amadeus compose.yaml compose.apparmor.yaml seccomp.json apparmor migrate.sh LICENSE.moby)
if [[ ${1:-} == --local && -f "$(dirname "$0")/Dockerfile" ]]; then
  src=$(cd "$(dirname "$0")" && pwd)
  for f in "${files[@]}"; do
    cp "$src/$f" "$tmp/$f"
  done
  if [[ -n "${AMADEUS_IMAGE:-}" ]]; then
    export AMADEUS_IMAGE
  else
    export AMADEUS_IMAGE="localhost/amadeus-node:local-$(date +%s)"
    env -u MSYS_NO_PATHCONV "$engine" build -f "$src/Dockerfile" -t "$AMADEUS_IMAGE" "$src/../.."
  fi
else
  download "$base/amadeus-node-releases/image.txt" "$tmp/image.txt"
  read -r sha number amd64 arm64 < "$tmp/image.txt"
  arm64=${arm64%$'\r'}
  [[ $sha =~ ^[a-f0-9]{40}$ && $number =~ ^[0-9]+$ && $amd64 =~ ^[a-f0-9]{64}$ && $arm64 =~ ^[a-f0-9]{64}$ ]]
  for f in "${files[@]}"; do
    download "$base/$sha/services/amadeus-node/docker/$f" "$tmp/$f"
  done

  export AMADEUS_IMAGE="ghcr.io/master-ferrari/amadeus-node:$sha"
  if ! "$engine" image inspect "$AMADEUS_IMAGE" >/dev/null 2>&1 && ! "$engine" pull "$AMADEUS_IMAGE"; then
    echo 'загрузка образа из github releases'
    download "https://github.com/Master-Ferrari/kurisu/releases/download/amadeus-node-$number/node-$arch.tar.gz" "$tmp/image.tar.gz"
    actual=$(digest "$tmp/image.tar.gz")
    [[ ${actual%% *} == "${!arch}" ]] || { echo 'ошибка контрольной суммы' >&2; exit 1; }
    "$engine" load < "$tmp/image.tar.gz"
    if "$engine" image inspect "amadeus-tested:node-$sha" >/dev/null 2>&1; then
      "$engine" tag "amadeus-tested:node-$sha" "$AMADEUS_IMAGE"
    elif "$engine" image inspect "localhost/amadeus-tested:node-$sha" >/dev/null 2>&1; then
      "$engine" tag "localhost/amadeus-tested:node-$sha" "$AMADEUS_IMAGE"
    else
      echo "не найден загруженный образ amadeus-tested:node-$sha" >&2
      exit 1
    fi
  fi
fi

validate_seccomp() {
  local file="$1"
  [[ -s "$file" ]] || return 1
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json,sys; d=json.load(open(sys.argv[1],"r",encoding="utf-8")); assert isinstance(d,dict) and d.get("defaultAction")=="SCMP_ACT_ERRNO" and isinstance(d.get("syscalls"),list)' "$file" >/dev/null 2>&1 || return 1
  elif command -v jq >/dev/null 2>&1; then
    jq -e 'type == "object" and .defaultAction == "SCMP_ACT_ERRNO" and (.syscalls | type == "array")' "$file" >/dev/null 2>&1 || return 1
  elif command -v node >/dev/null 2>&1; then
    node -e 'const d=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if(!d||d.defaultAction!=="SCMP_ACT_ERRNO"||!Array.isArray(d.syscalls)) process.exit(1);' "$file" >/dev/null 2>&1 || return 1
  else
    grep -q '"defaultAction"[[:space:]]*:[[:space:]]*"SCMP_ACT_ERRNO"' "$file" && grep -q '"syscalls"' "$file" || return 1
  fi
}

for f in "${files[@]}"; do
  [[ -s "$tmp/$f" ]] || { echo "пустой или отсутствующий файл установки: $f" >&2; exit 1; }
done
bash -n "$tmp/amadeus" || { echo "ошибка синтаксиса в скачанном скрипте amadeus" >&2; exit 1; }
bash -n "$tmp/migrate.sh" || { echo "ошибка синтаксиса в скачанном скрипте migrate.sh" >&2; exit 1; }
validate_seccomp "$tmp/seccomp.json" || { echo "некорректный профиль seccomp.json" >&2; exit 1; }

apparmor_flag=0
if apparmor_enabled; then
  aa_parser=$(find_apparmor_parser || true)
  profile_present=0
  if [[ -f /etc/apparmor.d/amadeus-node ]] || apparmor_profile_loaded; then
    profile_present=1
  fi
  admin=()
  if (( EUID )); then admin=(sudo); fi
  if [[ -n "$aa_parser" ]]; then
    if "$aa_parser" --version 2>/dev/null | grep -Eq 'version [23]\.'; then
      sed -i '/^  userns,$/d' "$tmp/apparmor"
    fi
  fi
  if [[ ${NONINTERACTIVE:-0} == 1 ]]; then
    if [[ $profile_present == 1 ]]; then
      if [[ -n "$aa_parser" ]] && { (( EUID == 0 )) || sudo -n true >/dev/null 2>&1; }; then
        if (( EUID )); then aa_admin=(sudo -n); else aa_admin=(); fi
        "${aa_admin[@]}" "$aa_parser" -r "$tmp/apparmor" >/dev/null 2>&1 || true
        "${aa_admin[@]}" install -m 0644 "$tmp/apparmor" /etc/apparmor.d/amadeus-node >/dev/null 2>&1 || true
      fi
      apparmor_flag=1
    elif [[ -n "$aa_parser" ]] && { (( EUID == 0 )) || sudo -n true >/dev/null 2>&1; }; then
      if (( EUID )); then aa_admin=(sudo -n); else aa_admin=(); fi
      "${aa_admin[@]}" "$aa_parser" -r "$tmp/apparmor"
      "${aa_admin[@]}" install -m 0644 "$tmp/apparmor" /etc/apparmor.d/amadeus-node
      apparmor_flag=1
    else
      echo 'нужен профиль apparmor /etc/apparmor.d/amadeus-node (установите вручную или запустите интерактивно)' >&2
      exit 1
    fi
  else
    [[ -n "$aa_parser" ]] || { echo "нужен apparmor_parser на хосте $engine" >&2; exit 1; }
    if [[ $profile_present == 1 ]] && [[ -f /etc/apparmor.d/amadeus-node ]] && cmp -s "$tmp/apparmor" /etc/apparmor.d/amadeus-node && apparmor_profile_loaded; then
      apparmor_flag=1
    else
      echo 'для изоляции гостей нужен профиль apparmor только для Amadeus'
      read -rp 'установить профиль в /etc/apparmor.d/amadeus-node? [y/n] ' answer
      [[ "$answer" == y ]] || exit 1
      if "${admin[@]}" "$aa_parser" --version | grep -Eq 'version [23]\.'; then
        sed -i '/^  userns,$/d' "$tmp/apparmor"
      fi
      "${admin[@]}" "$aa_parser" -r "$tmp/apparmor"
      "${admin[@]}" install -m 0644 "$tmp/apparmor" /etc/apparmor.d/amadeus-node
      apparmor_flag=1
    fi
  fi
  touch "$dest/.amadeus-apparmor"
else
  rm -f "$dest/.amadeus-apparmor"
fi

for f in "${files[@]}"; do
  mv "$tmp/$f" "$dest/$f"
done
chmod 700 "$dest/amadeus" "$dest/migrate.sh"

cat > "$dest/.env.new" <<EOF
AMADEUS_ENGINE=$engine
AMADEUS_IMAGE=$AMADEUS_IMAGE
AMADEUS_NODE_NAME=$node_name
AMADEUS_NODE_VOLUME=$node_volume
AMADEUS_APPARMOR=$apparmor_flag
AMADEUS_ALLOW_HOST_GATEWAY=$allow_host_gw
EOF
mv "$dest/.env.new" "$dest/.env"

# Smooth transition from legacy docker compose container (keeps amadeus-node_data intact).
legacy_compose="${node_name}-node-1"
if "$engine" container inspect "$legacy_compose" >/dev/null 2>&1; then
  echo "остановка прежнего compose-контейнера $legacy_compose (том $node_volume сохраняется)..."
  "$engine" stop "$legacy_compose" >/dev/null 2>&1 || true
  "$engine" rm "$legacy_compose" >/dev/null 2>&1 || true
fi

ENGINE="$engine" AMADEUS_NODE_NAME="$node_name" AMADEUS_NODE_VOLUME="$node_volume" bash "$dest/migrate.sh" "$AMADEUS_IMAGE"

if [[ ${NONINTERACTIVE:-0} == 1 ]]; then
  AMADEUS_NODE_DIR="$dest" bash "$dest/amadeus" start
else
  AMADEUS_NODE_DIR="$dest" bash "$dest/amadeus"
fi
