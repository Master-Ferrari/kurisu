#!/usr/bin/env bash
# Runs on the Docker host. Never mount the Docker socket in a node.
set -euo pipefail
cd "$(dirname "$0")"
export MSYS_NO_PATHCONV=1 GIT_TERMINAL_PROMPT=0
compose() { docker compose "$@" </dev/null; }
engine=$(compose ps --status running -q engine)
link=$(compose ps --status running -q link)
[[ -n $engine && -n $link ]] || exit 0
if [[ ${1:-} != --migrate ]]; then
  docker exec "$engine" test -f /tmp/update-ready || exit 0
fi

repo=https://github.com/Master-Ferrari/kurisu.git
ref=refs/heads/amadeus-node-stable
if [[ ${1:-} == --test ]]; then
  revision=$(git rev-parse HEAD)
else
  revision=$(git ls-remote --exit-code "$repo" "$ref" | cut -f1)
fi
[[ $revision =~ ^[a-f0-9]{40}$ ]] || exit 1
label=org.opencontainers.image.revision
current() { docker inspect -f "{{index .Config.Labels \"$label\"}}" "$1"; }
if [[ $(current "$engine") == "$revision" && $(current "$link") == "$revision" ]]; then exit 0; fi

stage=$(mktemp -d)
locked=false
cleanup() {
  if $locked; then docker exec "$engine" rmdir /tmp/node-busy 2>/dev/null || true; fi
  rm -rf "$stage"
}
trap cleanup EXIT
if ! git cat-file -e "$revision^{commit}" 2>/dev/null; then
  git fetch --quiet --no-tags --no-write-fetch-head "$repo" "$ref"
fi
git -C ../../.. archive "$revision" services/amadeus-node services/amadeus-chat-api | tar -x -C "$stage"
context="$stage/services"
if command -v cygpath >/dev/null; then context=$(cygpath -m "$context"); fi
# Use only the two Dockerfile targets. The local Compose file owns mounts,
# project name and privileges, even when the published revision changes.
for service in link engine; do
  docker build --target "$service" --label "$label=$revision" -t "amadeus-candidate-$service:$revision" \
    -f "$context/amadeus-node/docker/Dockerfile" "$context"
done

oldEngine=$(docker inspect -f '{{.Image}}' "$engine")
oldLink=$(docker inspect -f '{{.Image}}' "$link")
engineTag=$(docker inspect -f '{{.Config.Image}}' "$engine")
linkTag=$(docker inspect -f '{{.Config.Image}}' "$link")
[[ $(compose ps --status running -q engine) == "$engine" && $(compose ps --status running -q link) == "$link" ]] || exit 0
if ! docker exec "$engine" mkdir /tmp/node-busy; then
  echo "node busy, retry on next check"
  [[ ${1:-} != --migrate ]] || exit 1
  exit 0
fi
locked=true
replace() {
  docker tag "$1" "$engineTag" && docker tag "$2" "$linkTag" &&
    compose up -d --no-build --force-recreate --wait --wait-timeout 120 link engine
}
if ! replace "amadeus-candidate-engine:$revision" "amadeus-candidate-link:$revision"; then
  echo "update failed, restoring previous images" >&2
  replace "$oldEngine" "$oldLink" || echo "rollback failed, check docker compose logs" >&2
  exit 1
fi
locked=false
for service in link engine; do docker image rm "amadeus-candidate-$service:$revision" || true; done
echo "Amadeus node updated to $revision"
