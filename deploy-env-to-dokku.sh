#!/usr/bin/env bash
set -euo pipefail

# Push the variables in .env to the Dokku app's config.
# Usage: ./deploy-env-to-dokku.sh [--no-restart] [--live] [--real-money] [APP_NAME]
#   APP_NAME defaults to "stock-trader". ENV_FILE overrides the file (default .env).
#   --live is required to push DRY_RUN=false, the setting that makes the bot send orders.
#   --real-money is required to push MIRROR_<ID>_MODE=on, which lets a second account (real money, usually) trade.
#
# The values travel over the ssh connection's stdin and are never written to a file on the server.
# There they become arguments of `dokku config:set`, so while that one command runs they are visible
# in the server's process list to other accounts on that machine.

SSH_TARGET="${SSH_TARGET:-arkits@agnee}"
ENV_FILE="${ENV_FILE:-.env}"
RESTART=1
LIVE=0
REAL_MONEY=0
APP_NAME="stock-trader"
for arg in "$@"; do
  case "$arg" in
    --no-restart) RESTART=0 ;;
    --live) LIVE=1 ;;
    --real-money) REAL_MONEY=1 ;;
    -*) echo "Error: unknown option $arg." >&2; exit 1 ;;
    *) APP_NAME="$arg" ;;
  esac
done

# Variables of the old bot. Left in a local .env they are harmless, but they should not go back to the server.
RETIRED="OPENROUTER_MODEL TRADING_INTERVAL_MINUTES SYMBOLS RESEARCH_MODE RESEARCH_SYMBOLS_CAP MARKET_CONDITION_SYMBOLS MAX_ORDER_NOTIONAL"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Error: $ENV_FILE not found." >&2
  exit 1
fi

ltrim() { printf '%s' "${1#"${1%%[![:space:]]*}"}"; }
rtrim() { printf '%s' "${1%"${1##*[![:space:]]}"}"; }
DOUBLE_QUOTED='^"(.*)"[[:space:]]*(#.*)?$'
SINGLE_QUOTED="^'(.*)'[[:space:]]*(#.*)?\$"
NAME='^[A-Za-z_][A-Za-z0-9_]*$'

# Each line is read the way the bot reads it from a local .env: a leading `export` is dropped, quotes around the
# value are removed, and an unquoted value ends at a trailing ` # comment`.
lines=()
names=()
lineno=0
while IFS= read -r raw || [[ -n "$raw" ]]; do
  lineno=$((lineno + 1))
  line="$(ltrim "$raw")"
  [[ -z "$line" || "$line" == \#* ]] && continue
  [[ "$line" =~ ^export[[:space:]] ]] && line="$(ltrim "${line#export}")"
  name="$(rtrim "${line%%=*}")"
  if [[ "$line" != *=* || ! "$name" =~ $NAME ]]; then
    echo "Error: $ENV_FILE line $lineno is not NAME=value. Nothing was sent." >&2
    exit 1
  fi
  value="$(ltrim "${line#*=}")"
  if [[ "$value" =~ $DOUBLE_QUOTED || "$value" =~ $SINGLE_QUOTED ]]; then
    value="${BASH_REMATCH[1]}"
  else
    value="$(rtrim "${value%%[[:space:]]#*}")"
  fi

  if [[ " $RETIRED " == *" $name "* ]]; then
    echo "Skipping $name (not used by this bot)."
    continue
  fi
  if [[ "$name" == "ANTHROPIC_API_KEY" ]]; then
    echo "Error: $ENV_FILE sets ANTHROPIC_API_KEY. The bot refuses to start with it; remove it." >&2
    exit 1
  fi
  if [[ "$name" == "DRY_RUN" && "$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')" == "false" && $LIVE -eq 0 ]]; then
    echo "Error: $ENV_FILE sets DRY_RUN=false, which makes the bot send orders. Nothing was sent." >&2
    echo "Set DRY_RUN=true for a dry run, or pass --live to push it as it is." >&2
    exit 1
  fi
  if [[ "$name" == MIRROR_*_MODE && "$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')" == "on" && $REAL_MONEY -eq 0 ]]; then
    echo "Error: $ENV_FILE sets $name=on, which lets that account trade. Nothing was sent." >&2
    echo "Set it to off or dry-run, or pass --real-money to push it as it is." >&2
    exit 1
  fi
  lines+=("$name=$value")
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
