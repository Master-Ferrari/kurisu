#!/usr/bin/env bash
# Run from a clean checkout after the tests. No CLI homes or state directories.
set -euo pipefail
cd "$(dirname "$0")/../.."
out=${1:-"$PWD/dist-server"}
mkdir -p "$out"
out=$(realpath "$out")
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
api=services/amadeus-chat-api
relay=services/kurisu-relay
worker=services/amadeus-node
mkdir -p "$stage/core/$api" "$stage/core/$relay" "$stage/node/$api/public/modules" "$stage/node/$worker/docker"
for file in "$api"/*.mjs "$relay"/*.mjs; do
  case "${file##*/}" in test*.mjs|*.test.mjs) continue;; esac
  cp "$file" "$stage/core/$file"
done
cp -r "$api"/{public,persona,routes,plugin-sqlite.py} "$stage/core/$api/"
cp "$worker"/{worker.mjs,node-version.mjs,README.md} "$stage/node/$worker/"
for file in "$worker"/docker/*; do
  case "${file##*/}" in test*) continue;; esac
  cp "$file" "$stage/node/$worker/docker/"
done
cp "$api"/{agy-engine,agy-process-queue,claude-engine,codex-engine,context-usage,diff-utils,media-store,sandbox,amadeus-pc-mcp,amadeus-mcp-bridge,user-scope,node-wire,node-files}.mjs "$stage/node/$api/"
cp "$api"/public/modules/{mcp-descriptions,prompt-templates}.js "$stage/node/$api/public/modules/"
cp -r "$api/persona" "$stage/node/$api/"
cp "$api/public/framemono-guide.html" "$stage/node/$api/public/"
if [[ -f services/amadeus-workspace-server/amadeus-workspace-server ]]; then
  cp services/amadeus-workspace-server/amadeus-workspace-server "$stage/core/"
fi
for role in core node; do
  (
    cd "$stage/$role"
    if [[ $role == core ]]; then
      node --input-type=module -e "await import('./$api/server.mjs'); await import('./$relay/relay.mjs')"
    else
      node --input-type=module -e "await import('./$worker/worker.mjs'); await import('./$worker/docker/release.mjs'); await import('./$api/agy-engine.mjs'); await import('./$api/claude-engine.mjs'); await import('./$api/codex-engine.mjs')"
    fi
    echo "${GITHUB_SHA:-development}" > REVISION
    tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -czf "$out/amadeus-$role.tar.gz" .
  )
done
cd "$out"
sha256sum amadeus-{core,node}.tar.gz > SHA256SUMS
