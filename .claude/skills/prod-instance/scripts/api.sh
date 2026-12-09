#!/usr/bin/env bash
# Read-only tRPC query against the deployed bot.
#   bash api.sh <procedure> [json-input]
#   bash api.sh status.get
#   bash api.sh log.events '{"limit":20,"level":"warn"}'
# Prints the procedure's data (the `result.data` envelope is unwrapped). Pipe to jq as needed.
# Mutations (status.setTradingEnabled, status.runNow) are refused here on purpose: see SKILL.md.
set -euo pipefail
source "$(dirname "$0")/env.sh"
proc="${1:?usage: api.sh <procedure> [json-input]}"
input="${2:-}"
case "$proc" in
  status.setTradingEnabled|status.runNow) echo "refusing mutation $proc: use mutate.sh after the user confirms" >&2; exit 2 ;;
esac
url="$ST_URL/trpc/$proc"
if [ -n "$input" ]; then
  url="$url?input=$(printf '%s' "$input" | jq -sRr @uri)"
fi
body=$(curl -sS -m 30 ${ST_CURL_AUTH[@]+"${ST_CURL_AUTH[@]}"} "$url")
if printf '%s' "$body" | jq -e '.error' >/dev/null 2>&1; then
  printf '%s\n' "$body" | jq '.error.json // .error' >&2
  exit 1
fi
printf '%s\n' "$body" | jq '.result.data'
