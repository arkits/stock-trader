#!/usr/bin/env bash
# Read-only SQL against the live SQLite database, run inside the app container with bun:sqlite.
#   bash sql.sh "select id, kind, status from runs order by id desc limit 5"
#   echo "select ..." | bash sql.sh
# The database is opened readonly, so writes fail. Prints a JSON array of rows.
# Pass a second argument `table` for a plain-text table instead of JSON.
set -euo pipefail
source "$(dirname "$0")/env.sh"
query="${1:-$(cat)}"
fmt="${2:-json}"
b64=$(printf '%s' "$query" | base64 | tr -d '\n')
js='const {Database}=require("bun:sqlite");const q=Buffer.from(process.argv[1],"base64").toString();const d=new Database("/app/data/trader.db",{readonly:true});const r=d.query(q).all();if(process.argv[2]==="table")console.table(r);else console.log(JSON.stringify(r,null,1));'
ssh -o BatchMode=yes "$ST_SSH" "dokku enter $ST_APP web bun -e '$js' '$b64' '$fmt'"
