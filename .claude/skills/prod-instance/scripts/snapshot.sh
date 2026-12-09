#!/usr/bin/env bash
# One-shot overview of the deployed bot: health, status, account, positions, open theses,
# today's warnings/errors and LLM spend. Start here for "how's the bot doing?".
set -euo pipefail
source "$(dirname "$0")/env.sh"
here="$(dirname "$0")"
today=$(date -u +%Y-%m-%dT00:00:00.000Z)
echo "== health: $(curl -sS -m 10 -o /dev/null -w '%{http_code}' "$ST_URL/healthz")"
echo "== status"
bash "$here/api.sh" status.get | jq '{running, tradingEnabled, dryRun, marketOpen, provider, models, nextSlot, lastRun: (.lastRun | {id, kind, status, scheduledFor, finishedAt, error, summary})}'
echo "== account + positions"
bash "$here/api.sh" portfolio.overview | jq '{brokerError, account, dayPnl: (if .account then ((.account.equity - .account.lastEquity) * 100 | round / 100) else null end), cashPct: (if .account then (.account.cash / .account.equity * 1000 | round / 10) else null end), benchmarkStart, positions: [.positions[] | {symbol, qty, avgEntryPrice, currentPrice, marketValue, unrealizedPlPct, thesisId: .thesis.id}], latest: (.series | last)}'
echo "== open theses"
bash "$here/api.sh" theses.list '{}' | jq '[.[] | select(.status != "closed") | {id, symbol, status, qty, entryPrice, target: .current.targetPrice, stop: .current.stopPrice, confidence: .current.confidence}]'
echo "== warnings/errors since $today"
bash "$here/api.sh" log.events "{\"limit\":200,\"from\":\"$today\"}" | jq '[.items[] | select(.level != "info") | {id, ts, level, type, symbol, message}]'
echo "== LLM spend since $today"
bash "$here/api.sh" log.llmTotals "{\"from\":\"$today\"}"
