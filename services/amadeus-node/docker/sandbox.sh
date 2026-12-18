#!/bin/bash
# Preserve private procfs inside the guest PID namespace (requires Docker
# systempaths=unconfined) and normalize /data/profile/.local bind targets.
set -eu
args=()
while (($#)); do
  case "$1" in
    --ro-bind)
      # npm creates a relative link from .local/bin into .local/lib.
      # realpath resolves HOME via /data/profile outside the guest.
      case "$3" in
        /data/profile/.local/lib/node_modules/@openai/*)
          lib=/home/node/.local/lib/node_modules/@openai
          args+=(--ro-bind "$lib" "$lib") ;;
        /data/profile/.local/*) args+=(--ro-bind "$2" "/home/node/${3#/data/profile/}") ;;
        *) args+=("$1" "$2" "$3") ;;
      esac
      shift 3 ;;
    --) break ;;
    *) args+=("$1"); shift ;;
  esac
done
exec /usr/bin/bwrap "${args[@]}" "$@"
