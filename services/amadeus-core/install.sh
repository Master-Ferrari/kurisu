#!/usr/bin/env bash
# bash <(curl -fsSL https://amadeus-hub.master-ferrari.com/core/install.sh)
set -e
if [ -z "${BASH_VERSION:-}" ]; then exec bash "$0" "$@"; fi
set -uo pipefail
umask 077
export MSYS_NO_PATHCONV=1
dest=${AMADEUS_CORE_DIR:-"$HOME/.amadeus-core"}
mkdir -p "$dest"
dest=$(cd "$dest" && pwd)
if [[ -f "$dest/config" && -f "$dest/amadeus" && ${1:-} != update ]]; then
  case ${1:-} in
    install|--local|'') exec bash "$dest/amadeus" menu ;;
    *) exec bash "$dest/amadeus" "$@" ;;
  esac
fi
restart_mode=${AMADEUS_RESTART_MODE:-normal}
if [[ ${1:-} == update && -n ${2:-} ]]; then
  case "$2" in
    --normal) restart_mode=normal ;;
    --fast|--drain) restart_mode=fast ;;
    --hard|--force) restart_mode=hard ;;
    *) echo "unknown update flag: $2 (expected --normal, --fast, or --hard)" >&2; exit 2 ;;
  esac
fi
case ${1:-} in
  install|--local|update|'') ;;
  status|logs|start|stop|restart)
    # Compatibility with containers created before the interactive setup.
    engine=${ENGINE:-docker}
    name=${NAME:-amadeus-core}
    if [[ $1 == status ]]; then exec "$engine" inspect --format '{{.State.Status}}' "$name"; fi
    exec "$engine" "$1" "$name" ;;
  *) echo 'core is not installed yet — run the installer first' >&2; exit 2 ;;
esac
engine=${ENGINE:-docker}
if [[ -f "$dest/config" ]]; then read -r engine < "$dest/config"; fi
[[ $engine == docker || $engine == podman ]] || exit 2
tmp=$(mktemp -d "$dest/.install.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
base=https://raw.githubusercontent.com/Master-Ferrari/kurisu
download() { curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 10 --speed-limit 100 --speed-time 30 --retry 3 "$1" > "$2"; }
digest() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi
}
if [[ ${1:-} == --local || ( -n ${DOMAIN:-} && -f "$(dirname "$0")/Dockerfile" && ${1:-} != update ) ]]; then
  src=$(cd "$(dirname "$0")" && pwd)
  cp "$src/amadeus" "$tmp/amadeus"
  image=localhost/amadeus-core:local-$(date +%s)
  env -u MSYS_NO_PATHCONV "$engine" build --build-arg "IMAGE_COMMIT=${GITHUB_SHA:-}" --build-arg "IMAGE_BUILD=${GITHUB_RUN_NUMBER:-}" -t "$image" -f "$src/Dockerfile" "$src/.."
else
  arch_raw=$("$engine" info --format '{{.Architecture}}' 2>/dev/null || "$engine" info --format '{{.Host.Arch}}' 2>/dev/null || true)
  case "${arch_raw%$'\r'}" in
    amd64|x86_64) arch=amd64 ;;
    arm64|aarch64) arch=arm64 ;;
    *) echo 'docker or podman must be running on amd64 or arm64' >&2; exit 1 ;;
  esac
  download "$base/amadeus-core-releases/image.txt" "$tmp/image.txt"
  read -r sha number amd64 arm64 cli < "$tmp/image.txt"
  cli=${cli%$'\r'}
  [[ $sha =~ ^[a-f0-9]{40}$ && $number =~ ^[0-9]+$ && ${!arch} =~ ^[a-f0-9]{64}$ && $cli =~ ^[a-f0-9]{64}$ ]]
  download "$base/$sha/services/amadeus-core/amadeus" "$tmp/amadeus"
  actual=$(digest "$tmp/amadeus")
  [[ ${actual%% *} == "$cli" ]] || { echo 'checksum verification failed for cli script' >&2; exit 1; }
  [[ -s "$tmp/amadeus" ]] && bash -n "$tmp/amadeus" || { echo 'syntax verification failed for cli script' >&2; exit 1; }
  image="ghcr.io/master-ferrari/amadeus-core:$sha"
  if ! "$engine" image inspect "$image" >/dev/null 2>&1 && ! "$engine" pull "$image"; then
    echo 'pulling verified core image from github releases...'
    download "https://github.com/Master-Ferrari/kurisu/releases/download/amadeus-core-$number/core-$arch.tar.gz" "$tmp/image.tar.gz"
    actual=$(digest "$tmp/image.tar.gz")
    [[ ${actual%% *} == "${!arch}" ]] || { echo 'checksum verification failed for core image' >&2; exit 1; }
    "$engine" load < "$tmp/image.tar.gz"
    "$engine" tag "localhost/amadeus-tested:core-$sha" "$image"
  fi
fi
open_menu=0
if [[ -t 0 && ${1:-} != update && ${NONINTERACTIVE:-0} != 1 ]]; then open_menu=1; fi
export AMADEUS_CORE_DIR="$dest" ENGINE="$engine" AMADEUS_OPEN_MENU="$open_menu" AMADEUS_RESTART_MODE="$restart_mode"
bash "$tmp/amadeus" deploy "$image" "--$restart_mode"
chmod 700 "$tmp/amadeus"
mv "$tmp/amadeus" "$dest/amadeus"
if [[ $open_menu == 1 ]]; then
  bash "$dest/amadeus" menu
fi
printf '\nmanage  bash "%s/amadeus"\n' "$dest"
