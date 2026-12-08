#!/usr/bin/env bash
# Runs on agnee from cron. Deploys the newest commit on GitHub main to the Dokku app,
# but only once the "ci" workflow has passed on that exact commit, and only when it is
# ahead of what is running (so a hand-pushed newer build is never rolled back).
#
# Install: see deploy/README.md. Logs go to syslog under the tag stock-trader-autodeploy.
set -euo pipefail

APP=stock-trader
REPO=arkits/stock-trader
BRANCH=main
WORKFLOW=ci.yml
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/stock-trader-autodeploy"
API="https://api.github.com/repos/$REPO"

mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
flock -n 9 || exit 0 # a deploy is already in progress

sha=$(git ls-remote "https://github.com/$REPO.git" "refs/heads/$BRANCH" | cut -f1)
[ -n "$sha" ] || { echo "could not read $BRANCH from GitHub"; exit 1; }

running=$(dokku config:get "$APP" GIT_REV 2>/dev/null || true)
[ "$sha" = "$running" ] && exit 0

# A commit already judged not deployable stays skipped until main moves on.
[ "$sha" = "$(cat "$STATE_DIR/skipped" 2>/dev/null || true)" ] && exit 0
skip() { echo "$sha: $1, not deploying"; echo "$sha" > "$STATE_DIR/skipped"; exit 0; }

run=$(curl -fsS -H "Accept: application/vnd.github+json" "$API/actions/workflows/$WORKFLOW/runs?head_sha=$sha&per_page=1")
status=$(jq -r '.workflow_runs[0].status // "missing"' <<<"$run")
conclusion=$(jq -r '.workflow_runs[0].conclusion // ""' <<<"$run")
case "$status" in
  completed) [ "$conclusion" = success ] || skip "ci finished with '$conclusion'" ;;
  missing) exit 0 ;; # the workflow has not registered yet; try again next tick
  *) exit 0 ;;       # queued or in progress
esac

if [ -n "$running" ]; then
  ahead=$(curl -fsS -H "Accept: application/vnd.github+json" "$API/compare/$running...$sha" | jq -r '.status' || echo unknown)
  [ "$ahead" = ahead ] || skip "main is '$ahead' relative to the running $running"
fi

echo "deploying $sha (was ${running:-nothing})"
dokku git:sync --build "$APP" "https://github.com/$REPO.git" "$sha"
dokku config:get "$APP" GIT_REV >/dev/null && echo "deployed $(dokku config:get "$APP" GIT_REV)"
