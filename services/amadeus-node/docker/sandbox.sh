#!/bin/bash
# Nested procfs mounts fail under Docker's masked /proc. Never bind the
# outer process table, even read-only. Keep a separate PID namespace.
set -eu
args=()
while (($#)); do
  case "$1" in
    --proc) [[ $2 == /proc ]]; args+=(--tmpfs /proc); shift 2 ;;
    --) break ;;
    *) args+=("$1"); shift ;;
  esac
done
exec /usr/bin/bwrap "${args[@]}" "$@"
