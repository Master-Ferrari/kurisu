#!/usr/bin/env bash
set -euo pipefail
src=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
export AMADEUS_CORE_DIR="$work/core" NAME="core-smoke-$$" ENGINE=${ENGINE:-docker}
export AMADEUS_HUB_URL='' NONINTERACTIVE=1 AMADEUS_SKIP_DOMAIN_CHECK=1
cleanup() {
  "$ENGINE" rm -f "$NAME" >/dev/null 2>&1 || :
  "$ENGINE" rm -f "$NAME-previous" >/dev/null 2>&1 || :
  "$ENGINE" volume rm "$NAME-data" >/dev/null 2>&1 || :
  rm -rf "$work"
}
trap cleanup EXIT
bash -n "$src/install.sh"
bash -n "$src/amadeus"
unset DOMAIN ADMIN_ID PORT CADDY BOT_FILE TEST_ONLY
printf '\nhttps://bad/path\ncore.example.org\nabc\n123456789\n9\n2\n\n70000\n\033[200~ 24993 \r\033[201~\ninvalid-token\n12345:abcdefghijklmnopqrstuvwxy\n' | NONINTERACTIVE=0 bash "$src/install.sh" --local
cli="$AMADEUS_CORE_DIR/amadeus"
image=$(sed -n '3p' "$AMADEUS_CORE_DIR/config")
test "$(stat -c %a "$AMADEUS_CORE_DIR/config")" = 600
"$ENGINE" exec "$NAME" test -s /data/telegram.token
if "$ENGINE" inspect "$NAME" | grep -F '12345:abcdefghijklmnopqrstuvwxy' >/dev/null; then exit 1; fi
curl -fsS http://127.0.0.1:24993/app/ -o /dev/null
key() { "$ENGINE" exec "$NAME" sha256sum /data/chat_api_key; }
initial=$(key)
bash "$src/install.sh" status
running_menu=$(printf '9\n0\n' | bash "$src/install.sh")
grep -Fq '1  stop' <<<"$running_menu"
! grep -Fq '1  start' <<<"$running_menu"
bash "$cli" stop
stopped_menu=$(printf '9\n0\n' | bash "$src/install.sh")
grep -Fq '1  start' <<<"$stopped_menu"
! grep -Fq '1  stop' <<<"$stopped_menu"
bash "$cli" start
"$ENGINE" tag "$image" "localhost/$NAME:next"
bash "$cli" deploy "localhost/$NAME:next"
test "$(key)" = "$initial"
curl -fsS http://127.0.0.1:24993/app/admin/ -o /dev/null
printf '0\n' | bash "$src/install.sh"
if [[ ${GITHUB_ACTIONS:-} == true ]]; then
  arch=$(docker image inspect --format '{{.Architecture}}' "$image")
  docker tag "$image" "localhost/amadeus-tested:core-$GITHUB_SHA"
  docker save "localhost/amadeus-tested:core-$GITHUB_SHA" | gzip -1 > "core-$arch.tar.gz"
fi
