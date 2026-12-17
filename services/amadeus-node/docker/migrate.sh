#!/usr/bin/env bash
# Copy the original Compose volumes exactly once. Source mounts are read-only.
set -euo pipefail
image=${1:?missing image}
project=${COMPOSE_PROJECT_NAME:-amadeus-node}
dest=${project}_data
docker volume inspect "${project}_identity" >/dev/null 2>&1 || exit 0
if docker volume inspect "$dest" >/dev/null 2>&1; then
  docker run --rm --network none --read-only --cap-drop ALL --entrypoint test -v "$dest:/data:ro" "$image" -e /data/.migrated || { echo "проверь существующий том $dest" >&2; exit 1; }
  exit 0
fi
args=()
for name in identity workspace guests profile; do
  volume="${project}_$name"
  docker volume inspect "$volume" >/dev/null
  args+=(--mount "type=volume,src=$volume,dst=/old/$name,readonly")
done
running=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=engine)
link=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=link)
if [[ -n $running$link ]]; then
  echo 'дождись завершения всех диалогов на старой ноде'
  read -rp 'остановить прежнюю ноду и скопировать данные? [y/n] ' answer
  [[ $answer == y ]] || exit 1
  docker stop $running $link
fi
docker volume create "$dest" >/dev/null
if ! docker run --rm --network none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE --cap-add CHOWN --cap-add FOWNER \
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
  if [[ -n $running$link ]]; then docker start $link $running; fi
  exit 1
fi
