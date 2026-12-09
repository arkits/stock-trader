#!/usr/bin/env bash
# Logs from agnee.
#   bash logs.sh app [n]        # container stdout: one JSON event per line (default n=100)
#   bash logs.sh deploy [n]     # autodeploy cron journal (default n=50)
#   bash logs.sh dokku          # ps:report + running GIT_REV
set -euo pipefail
source "$(dirname "$0")/env.sh"
case "${1:-app}" in
  app)    ssh -o BatchMode=yes "$ST_SSH" "dokku logs $ST_APP -n ${2:-100}" | sed -E 's/^\x1b\[[0-9;]*m[^ ]+ app\[web\.1\]:\x1b\[0m //' ;;
  deploy) ssh -o BatchMode=yes "$ST_SSH" "journalctl -t stock-trader-autodeploy -n ${2:-50} --no-pager" ;;
  dokku)  ssh -o BatchMode=yes "$ST_SSH" "dokku ps:report $ST_APP | grep -E 'Deployed|Running|Status|restart'; dokku config:get $ST_APP GIT_REV" ;;
  *) echo "usage: logs.sh app|deploy|dokku [n]" >&2; exit 2 ;;
esac
