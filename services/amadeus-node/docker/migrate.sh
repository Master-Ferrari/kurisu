#!/usr/bin/env bash
# Copy the original Compose volumes exactly once. Source mounts are read-only.
set -euo pipefail
image=${1:?missing image}
project=${COMPOSE_PROJECT_NAME:-${AMADEUS_NODE_NAME:-amadeus-node}}
dest=${AMADEUS_NODE_VOLUME:-${project}_data}

read_env_engine() {
  local file="$1" line
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    if [[ "$line" == AMADEUS_ENGINE=* ]]; then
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

saved_engine=$(read_env_engine "$(dirname "$0")/.env")
if [[ -z "$saved_engine" ]]; then
  saved_engine=$(read_env_engine "$PWD/.env")
fi
engine=${ENGINE:-${AMADEUS_ENGINE:-$saved_engine}}
if [[ -z "$engine" ]]; then
  engine=$(detect_engine) || { echo 'нужен запущенный docker или podman' >&2; exit 1; }
fi
[[ "$engine" == docker || "$engine" == podman ]] || { echo "неподдерживаемый движок: $engine" >&2; exit 2; }

"$engine" volume inspect "${project}_identity" >/dev/null 2>&1 || exit 0
if "$engine" volume inspect "$dest" >/dev/null 2>&1; then
  "$engine" run --rm --network none --read-only --cap-drop ALL --entrypoint test -v "$dest:/data:ro" "$image" -e /data/.migrated || { echo "проверь существующий том $dest" >&2; exit 1; }
  exit 0
fi
args=()
for name in identity workspace guests profile; do
  volume="${project}_$name"
  "$engine" volume inspect "$volume" >/dev/null
  args+=(--mount "type=volume,src=$volume,dst=/old/$name,readonly")
done
running=$("$engine" ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=engine 2>/dev/null || true)
link=$("$engine" ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=link 2>/dev/null || true)
if [[ -n $running$link ]]; then
  if [[ ${NONINTERACTIVE:-0} != 1 ]]; then
    echo 'дождись завершения всех диалогов на старой ноде'
    read -rp 'остановить прежнюю ноду и скопировать данные? [y/n] ' answer
    [[ $answer == y ]] || exit 1
  fi
  "$engine" stop $running $link
fi
"$engine" volume create "$dest" >/dev/null
if ! "$engine" run --rm --network none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE --cap-add CHOWN --cap-add FOWNER \
  --security-opt no-new-privileges --entrypoint /bin/bash "${args[@]}" -v "$dest:/data" "$image" -ec '
    cp -a /old/workspace/. /data/repo/
    cp -a /old/guests/. /data/workspaces/
    cp -a /old/profile/. /data/profile/
    cp -a /old/identity/. /data/identity/
    chown -hR link:node /data/identity
    chmod 700 /data/identity
    touch /data/.migrated
  '; then
  echo "перенос не завершён, проверь том $dest перед повторной попыткой" >&2
  if [[ -n $running$link ]]; then "$engine" start $link $running; fi
  exit 1
fi
