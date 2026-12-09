#!/usr/bin/env bash
# Changes the live bot. Only run after the user explicitly asked for this exact action in this conversation.
#   bash mutate.sh trading off     # kill switch: runs continue, no orders are sent
#   bash mutate.sh trading on
#   bash mutate.sh run-now         # start a manual run now (409 CONFLICT if one is already running)
set -euo pipefail
source "$(dirname "$0")/env.sh"
post() { curl -sS -m 300 ${ST_CURL_AUTH[@]+"${ST_CURL_AUTH[@]}"} -X POST -H 'content-type: application/json' --data "$2" "$ST_URL/trpc/$1" | jq '.result.data // .error'; }
case "${1:-}" in
  trading)
    case "${2:-}" in on) post status.setTradingEnabled '{"enabled":true}' ;; off) post status.setTradingEnabled '{"enabled":false}' ;; *) echo "usage: mutate.sh trading on|off" >&2; exit 2 ;; esac ;;
  run-now) post status.runNow '{}' ;;
  *) echo "usage: mutate.sh trading on|off | run-now" >&2; exit 2 ;;
esac
