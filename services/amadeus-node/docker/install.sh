#!/usr/bin/env bash
# Run from the published bundle or via bash <(curl -fsSL .../install.sh).
set -euo pipefail
export MSYS_NO_PATHCONV=1
base=https://raw.githubusercontent.com/Master-Ferrari/kurisu
dest=${AMADEUS_DIR:-"$HOME/.amadeus-node"}
umask 077
mkdir -p "$dest"
cd "$dest"
docker compose version >/dev/null
case "$(docker info --format '{{.Architecture}}')" in
  x86_64|amd64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo "поддерживаются amd64 и arm64" >&2; exit 1 ;;
esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --retry 3 "$base/amadeus-node-releases/image.txt" -o "$tmp/image.txt"
read -r sha number amd64 arm64 < "$tmp/image.txt"
[[ $sha =~ ^[a-f0-9]{40}$ && $number =~ ^[0-9]+$ && $amd64 =~ ^[a-f0-9]{64}$ && $arm64 =~ ^[a-f0-9]{64}$ ]]
for f in amadeus compose.yaml compose.apparmor.yaml seccomp.json apparmor migrate.sh LICENSE.moby; do
  curl -fsSL --retry 3 "$base/$sha/services/amadeus-node/docker/$f" -o "$tmp/$f"
done

export AMADEUS_IMAGE="ghcr.io/master-ferrari/amadeus-node:$sha"
if ! docker image inspect "$AMADEUS_IMAGE" >/dev/null 2>&1 && ! docker pull "$AMADEUS_IMAGE"; then
  echo 'загрузка образа из github releases'
  curl --retry 3 -fL "https://github.com/Master-Ferrari/kurisu/releases/download/amadeus-node-$number/node-$arch.tar.gz" -o "$tmp/image.tar.gz"
  if command -v sha256sum >/dev/null; then
    actual=$(sha256sum "$tmp/image.tar.gz")
  else
    actual=$(shasum -a 256 "$tmp/image.tar.gz")
  fi
  [[ ${actual%% *} == "${!arch}" ]] || { echo 'ошибка контрольной суммы' >&2; exit 1; }
  docker load -i "$tmp/image.tar.gz"
  docker tag "amadeus-tested:node-$sha" "$AMADEUS_IMAGE"
fi
if docker info --format '{{json .SecurityOptions}}' | grep -q apparmor; then
  command -v apparmor_parser >/dev/null || [[ -x /usr/sbin/apparmor_parser ]] || { echo 'нужен apparmor_parser на хосте docker' >&2; exit 1; }
  echo 'для изоляции гостей нужен профиль apparmor только для Amadeus'
  read -rp 'установить профиль в /etc/apparmor.d/amadeus-node? [y/n] ' answer
  [[ $answer == y ]] || exit 1
  admin=()
  if (( EUID )); then admin=(sudo); fi
  if "${admin[@]}" apparmor_parser --version | grep -Eq 'version [23]\.'; then
    sed -i '/^  userns,$/d' "$tmp/apparmor"
  fi
  "${admin[@]}" apparmor_parser -r "$tmp/apparmor"
  "${admin[@]}" install -m 0644 "$tmp/apparmor" /etc/apparmor.d/amadeus-node
  touch .amadeus-apparmor
else
  rm -f .amadeus-apparmor
fi
for f in amadeus compose.yaml compose.apparmor.yaml seccomp.json apparmor migrate.sh LICENSE.moby; do
  mv "$tmp/$f" "$f"
done
printf 'AMADEUS_IMAGE=%s\n' "$AMADEUS_IMAGE" > .env
bash migrate.sh "$AMADEUS_IMAGE"
bash amadeus
