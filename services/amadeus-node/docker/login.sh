#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH="$HOME/.local/bin:$PATH"
mkdir -p "$HOME/.local/bin"
case "$1" in
  agy)
    if [[ ! -x "$AMADEUS_AGY_BIN" ]]; then
      installer=$(mktemp)
      trap 'rm -f "$installer"' EXIT
      curl --retry 3 -fsSL https://antigravity.google/cli/install.sh -o "$installer"
      bash "$installer" --dir "$HOME/.local/bin"
    fi
    agy --version
    [[ ${2:-} != install ]] || exit 0
    agy login --no-browser
    agy login --status
    ;;
  codex)
    if [[ ! -x "$AMADEUS_CODEX_BIN" ]]; then
      npm install -g --prefix "$HOME/.local" @openai/codex
    fi
    codex --version
    [[ ${2:-} != install ]] || exit 0
    codex login --device-auth
    codex login status
    ;;
  claude)
    if [[ ! -x "$AMADEUS_CLAUDE_BIN" ]]; then
      installer=$(mktemp)
      trap 'rm -f "$installer"' EXIT
      curl --retry 3 -fsSL https://claude.ai/install.sh -o "$installer"
      bash "$installer"
    fi
    claude --version
    [[ ${2:-} != install ]] || exit 0
    claude auth login
    claude auth status
    ;;
  *) exit 2 ;;
esac
touch "$HOME/.enabled-$1"
