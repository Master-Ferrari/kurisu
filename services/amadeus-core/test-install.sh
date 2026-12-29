#!/usr/bin/env bash
set -euo pipefail
src=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
export AMADEUS_CORE_DIR="$work/core" NAME="core-smoke-$$" ENGINE=${ENGINE:-docker}
export AMADEUS_HUB_URL='' NONINTERACTIVE=1 AMADEUS_SKIP_DOMAIN_CHECK=1
cleanup() {
  for n in "$NAME" "$NAME-lan" "$NAME-multi"; do
    "$ENGINE" rm -f "$n" "$n-previous" "$n-caddy" >/dev/null 2>&1 || :
    "$ENGINE" volume rm "$n-data" "$n-caddy-cfg" "$n-tls" >/dev/null 2>&1 || :
    "$ENGINE" network rm "$n-net" >/dev/null 2>&1 || :
  done
  rm -rf "$work"
}
trap cleanup EXIT
bash -n "$src/install.sh"
bash -n "$src/amadeus"

# The in-container Hub client can use a local HTTP mirror. CLI downloads require HTTPS.
(
  export AMADEUS_CORE_DIR="$work/update" AMADEUS_HUB_CHANNEL=beta
  mkdir "$AMADEUS_CORE_DIR"
  curl() { printf '%s\n' "${!#}" > request; return 22; }
  export -f curl
  for mirror in http://127.0.0.1:24880 https://mirror.example.org; do
    printf '%s\n' "$ENGINE" "$NAME" image example.org none 0 24993 1 \
      https://amadeus-hub.master-ferrari.com '' "$mirror" '' > "$AMADEUS_CORE_DIR/config"
    expected=https://amadeus-hub.master-ferrari.com
    if [[ $mirror == https://* ]]; then expected=$mirror; fi
    rc=0
    bash "$src/amadeus" update --normal || rc=$?
    test "$rc" = 22
    test "$(cat "$AMADEUS_CORE_DIR/request")" = "$expected/core/beta/install.sh"
  done
)

unset DOMAIN DOMAINS LAN_ONLY LAN_ADDRESS LAN_ENABLED LAN_NODES ADMIN_ID PORT CADDY BOT_FILE TEST_ONLY
printf '\n9\n3\n\nhttps://bad/path\ncore.example.org\nabc\n123456789\n\n70000\n\033[200~ 24993 \r\033[201~\ninvalid-token\n12345:abcdefghijklmnopqrstuvwxy\n' | NONINTERACTIVE=0 bash "$src/install.sh" --local
cli="$AMADEUS_CORE_DIR/amadeus"
image=$(sed -n '3p' "$AMADEUS_CORE_DIR/config")
test "$(stat -c %a "$AMADEUS_CORE_DIR/config")" = 600
"$ENGINE" exec "$NAME" test -s /data/telegram.token
if "$ENGINE" inspect "$NAME" | grep -F '12345:abcdefghijklmnopqrstuvwxy' >/dev/null; then exit 1; fi
! curl -fsS http://127.0.0.1:24993/app/admin/ -o /dev/null 2>/dev/null
curl -fsS -H 'Host: core.example.org' -H 'X-Forwarded-Proto: https' http://127.0.0.1:24993/app/ -o /dev/null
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
bash "$cli" restart --normal
curl -fsS -H 'Host: core.example.org' -H 'X-Forwarded-Proto: https' http://127.0.0.1:24993/app/ -o /dev/null
"$ENGINE" tag "$image" "localhost/$NAME:next"
bash "$cli" deploy "localhost/$NAME:next" --fast
test "$(key)" = "$initial"
curl -fsS -H 'Host: core.example.org' -H 'X-Forwarded-Proto: https' http://127.0.0.1:24993/app/admin/ -o /dev/null
printf '0\n' | bash "$src/install.sh"
bash "$cli" stop --fast

# LAN-only interactive install (no domain, private/local address validation)
printf '1\n123456789\n24994\n\n8.8.8.8:24994\n0x08080808:24994\n010.010.010.010:24994\n127.0.0.1:24994\n' | \
  AMADEUS_CORE_DIR="$work/core-lan" NAME="$NAME-lan" TEST_ONLY=1 NONINTERACTIVE=0 \
  bash "$src/install.sh" --local
curl -fsS http://127.0.0.1:24994/app/ -o /dev/null
curl -fsS http://127.0.0.1:24994/app/admin/ -o /dev/null
lan_status=$(AMADEUS_CORE_DIR="$work/core-lan" NONINTERACTIVE=0 AMADEUS_SKIP_DOMAIN_CHECK=0 bash "$src/install.sh" status)
grep -Fq 'local network (http)' <<<"$lan_status"
grep -Fq 'http://127.0.0.1:24994/app/' <<<"$lan_status"
! grep -Fq 'not reachable' <<<"$lan_status"
"$ENGINE" exec "$NAME-lan" test -s /data/proxy_token
"$ENGINE" exec "$NAME-lan" grep -Fq 'admin off' /caddy-cfg/Caddyfile
AMADEUS_CORE_DIR="$work/core-lan" bash "$work/core-lan/amadeus" stop

# Multi-domain non-interactive install
AMADEUS_CORE_DIR="$work/core-multi" NAME="$NAME-multi" DOMAINS="a.example.org,b.example.org" \
  ADMIN_ID=123456789 CADDY=0 PORT=24995 TEST_ONLY=1 NONINTERACTIVE=1 \
  bash "$src/install.sh" --local
curl -fsS -H 'Host: a.example.org' -H 'X-Forwarded-Proto: https' http://127.0.0.1:24995/app/ -o /dev/null
multi_status=$(AMADEUS_CORE_DIR="$work/core-multi" bash "$src/install.sh" status)
grep -Fq 'https://a.example.org/app/' <<<"$multi_status"
grep -Fq 'https://b.example.org/app/' <<<"$multi_status"
"$ENGINE" exec "$NAME-multi" grep -Fq 'admin off' /caddy-cfg/Caddyfile
"$ENGINE" exec "$NAME-multi" grep -Fq 'a.example.org, b.example.org' /caddy-cfg/Caddyfile
"$ENGINE" exec "$NAME-multi" grep -Fq "reverse_proxy $NAME-multi:24781" /caddy-cfg/Caddyfile
"$ENGINE" exec "$NAME-multi" grep -Fq 'header_up X-Amadeus-Proxy-Token ' /caddy-cfg/Caddyfile
AMADEUS_CORE_DIR="$work/core-multi" bash "$work/core-multi/amadeus" stop

if [[ ${GITHUB_ACTIONS:-} == true ]]; then
  docker run --rm "$image" node -e 'const meta = require("/srv/image.json"); if (meta.commit !== process.argv[1] || meta.build !== process.argv[2]) process.exit(1)' "$GITHUB_SHA" "$GITHUB_RUN_NUMBER"
  arch=$(docker image inspect --format '{{.Architecture}}' "$image")
  docker tag "$image" "localhost/amadeus-tested:core-$GITHUB_SHA"
  docker save "localhost/amadeus-tested:core-$GITHUB_SHA" | gzip -1 > "core-$arch.tar.gz"
fi
