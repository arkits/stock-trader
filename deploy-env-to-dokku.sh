#!/usr/bin/env bash
set -euo pipefail

# Push the variables in .env to the Dokku app's config.
# Usage: ./deploy-env-to-dokku.sh [--no-restart] [APP_NAME]
#   APP_NAME defaults to "stock-trader". ENV_FILE overrides the file (default .env).
#
# The values travel over the ssh connection's stdin straight into `dokku config:set`:
# they are never written to a file on the server and never appear on a command line.

SSH_TARGET="${SSH_TARGET:-arkits@agnee}"
ENV_FILE="${ENV_FILE:-.env}"
RESTART=1
APP_NAME="stock-trader"
for arg in "$@"; do
  case "$arg" in
    --no-restart) RESTART=0 ;;
    *) APP_NAME="$arg" ;;
  esac
done

# Variables of the old bot. Left in a local .env they are harmless, but they should not go back to the server.
RETIRED="OPENROUTER_MODEL TRADING_INTERVAL_MINUTES SYMBOLS RESEARCH_MODE RESEARCH_SYMBOLS_CAP MARKET_CONDITION_SYMBOLS MAX_ORDER_NOTIONAL"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Error: $ENV_FILE not found." >&2
  exit 1
fi

lines=()
names=()
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
  name="${line%%=*}"
  if [[ " $RETIRED " == *" $name "* ]]; then
    echo "Skipping $name (not used by this bot)."
    continue
  fi
  if [[ "$name" == "ANTHROPIC_API_KEY" ]]; then
    echo "Error: $ENV_FILE sets ANTHROPIC_API_KEY. The bot refuses to start with it; remove it." >&2
    exit 1
  fi
  lines+=("$line")
  names+=("$name")
done < "$ENV_FILE"

if [[ ${#lines[@]} -eq 0 ]]; then
  echo "Error: nothing to set in $ENV_FILE." >&2
  exit 1
fi

echo "Setting ${#names[@]} variables on Dokku app '$APP_NAME' at $SSH_TARGET: ${names[*]}"
printf '%s\n' "${lines[@]}" |
  ssh "$SSH_TARGET" "bash -c 'set -e; lines=(); while IFS= read -r l; do lines+=(\"\$l\"); done; test \${#lines[@]} -gt 0; dokku config:set --no-restart $APP_NAME \"\${lines[@]}\" >/dev/null'"

if [[ $RESTART -eq 1 ]]; then
  ssh "$SSH_TARGET" "dokku ps:restart $APP_NAME"
  echo "Done. Config updated and '$APP_NAME' restarted."
else
  echo "Done. Config updated; it takes effect on the next deploy or restart."
fi
