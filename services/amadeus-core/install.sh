#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
engine=${ENGINE:-docker}
name=${NAME:-amadeus-core}
case "${1:-install}" in
  logs|start|stop|restart) exec "$engine" "$1" "$name";;
  status) exec "$engine" inspect --format '{{.State.Status}}' "$name";;
  install) ;;
  *) echo 'install | status | logs | start | stop | restart'; exit 1;;
esac
: "${DOMAIN:?set DOMAIN}" "${ADMIN_ID:?set ADMIN_ID}"
case "$DOMAIN" in *[!a-z0-9.-]*) exit 2;; esac
case "$ADMIN_ID" in *[!0-9]*|0*) exit 2;; esac
if [ -z "${BOT_FILE:-}" ] && [ "${TEST_ONLY:-0}" != 1 ]; then
  echo 'set BOT_FILE to a file with a dedicated Telegram bot token' >&2
  exit 2
fi
"$engine" build -t localhost/amadeus-core -f Dockerfile ..
export AMADEUS_TELEGRAM_BOT_TOKEN=""
if [ -n "${BOT_FILE:-}" ]; then
  AMADEUS_TELEGRAM_BOT_TOKEN=$(cat "$BOT_FILE")
  test -n "$AMADEUS_TELEGRAM_BOT_TOKEN"
fi
set -- -p "127.0.0.1:${PORT:-24881}:24781"
if [ -n "${HUB_NETWORK:-}" ]; then set -- "$@" --network "$HUB_NETWORK"; fi
if [ "${CADDY:-0}" = 1 ]; then
  "$engine" network create "$name-net"
  set -- --network "$name-net"
fi
"$engine" run -d --name "$name" --restart unless-stopped "$@" \
  -v "$name-data:/data" -e AMADEUS_ADMIN_ID="$ADMIN_ID" -e AMADEUS_TELEGRAM_BOT_TOKEN \
  -e AMADEUS_TG_POLLER="${POLL:-0}" -e AMADEUS_PUBLIC_URL="https://$DOMAIN" \
  -e AMADEUS_HUB_URL="${AMADEUS_HUB_URL-https://amadeus-hub.master-ferrari.com}" -e AMADEUS_HUB_KEY -e AMADEUS_HUB_MIRROR localhost/amadeus-core
if [ "${CADDY:-0}" = 1 ]; then
  "$engine" run -d --name "$name-caddy" --network "$name-net" --restart unless-stopped \
    -p 80:80 -p 443:443 -v "$name-tls:/data" docker.io/library/caddy:2 \
    caddy reverse-proxy --from "$DOMAIN" --to "$name:24781"
fi
