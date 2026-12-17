#!/bin/bash
# Nested procfs mounts fail under Docker's masked /proc. Never bind the
# outer process table, even read-only. Keep a separate PID namespace.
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
    --proc) [[ $2 == /proc ]]; args+=(--tmpfs /proc); shift 2 ;;
    --) break ;;
    *) args+=("$1"); shift ;;
  esac
done
exec /usr/bin/bwrap "${args[@]}" "$@"
