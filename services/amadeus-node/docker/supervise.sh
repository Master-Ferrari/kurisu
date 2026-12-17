#!/usr/bin/env bash
# Never resolve supervisor commands via the writable CLI profile.
set -euo pipefail
export PATH=/usr/local/bin:/usr/bin:/bin
boot=/opt/amadeus/amadeus-node/docker/bootstrap.mjs
setpriv --reuid=link --regid=node --clear-groups --no-new-privs env HOME=/identity node "$boot" link &
link=$!
(
  exec setpriv --reuid=node --regid=node --clear-groups --no-new-privs env PATH="/home/node/.local/bin:$PATH" bash -c 'cd /repo && exec /usr/local/bin/node "$1" engine' bash "$boot"
) &
engine=$!
# Docker restarts both processes together, also clearing their private tmpfs.
trap 'kill -TERM "$engine" "$link" 2>/dev/null || true; wait || true; exit 0' TERM INT
wait -n "$link" "$engine"
