#!/usr/bin/env bash
# Read-only SQL against the live SQLite database, through the db.query endpoint (no SSH needed).
#   bash sql.sh "select id, kind, status from runs order by id desc limit 5"
#   echo "select ..." | bash sql.sh
# SELECT, WITH and EXPLAIN only; at most 1000 rows and 5 seconds. Prints a JSON array of rows.
# ST_ACCOUNT=<id> queries a mirror account's own database instead of the main one.
# Pass a second argument `table` for a plain-text table instead of JSON.
set -euo pipefail
query="${1:-$(cat)}"
fmt="${2:-json}"
out=$(bash "$(dirname "$0")/api.sh" db.query "$(jq -n --arg sql "$query" --arg account "${ST_ACCOUNT:-main}" '{sql: $sql, limit: 1000, account: $account}')")
if [ "$(jq .truncated <<<"$out")" = true ]; then echo "warning: more rows exist than were returned" >&2; fi
if [ "$fmt" = table ]; then jq .rows <<<"$out" | bun -e 'console.table(await Bun.stdin.json())'; else jq .rows <<<"$out"; fi
