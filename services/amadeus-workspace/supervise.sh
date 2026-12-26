#!/usr/bin/env bash
set -euo pipefail
export PATH=/usr/local/bin:/usr/bin:/bin
boot=/opt/amadeus/amadeus-workspace/bootstrap.mjs
setpriv --reuid=wslink --regid=worker --clear-groups --no-new-privs env HOME=/identity /usr/local/bin/node "$boot" link &
link=$!
(
  exec setpriv --reuid=worker --regid=worker --clear-groups --no-new-privs env HOME=/tmp USER=worker bash -c 'cd /users && exec /usr/local/bin/node "$1" worker' bash "$boot"
) &
worker=$!
trap 'kill -TERM "$worker" "$link" 2>/dev/null || true; wait || true; exit 0' TERM INT
status=0
wait -n "$link" "$worker" || status=$?
kill -TERM "$worker" "$link" 2>/dev/null || true
wait 2>/dev/null || true
exit "$status"
