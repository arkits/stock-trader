import { createFakeAlpaca, isOpenStatus } from "../alpaca/fake";
import type { Bar } from "../alpaca/types";
import type { Archive } from "./archive";

export type Execution = { fill?: "open" | "touch" | "partial"; slippageBps?: number };
export const minute = 60_000;
export const round = (value: number) => Math.round(value * 100) / 100;

/** A bar is timestamped at its start. Its low and close become observable only a minute later. */
export function replayBroker(archive: Archive, options: Execution) {
  const { cash } = archive;
  const fake = createFakeAlpaca({ account: { cash, equity: cash, lastEquity: cash, tradingBlocked: false } });
  const { state, trading, applyFill } = fake;
  const byTime = new Map<number, Map<string, Bar>>();
  for (const [symbol, rows] of Object.entries(archive.minutes)) {
    for (const bar of rows) {
      const t = Date.parse(bar.t);
      if (!byTime.has(t)) byTime.set(t, new Map());
      byTime.get(t)!.set(symbol, bar);
    }
  }
  const times = [...byTime.keys()].sort((a, b) => a - b);
  let index = 0;
  let peak = cash;
  let drawdown = 0;
  let exposure = 0;
  let stopSlippage = 0;
  let missingBars = 0;
  let maxWeight = 0;
  let ambiguous = 0;
  const slip = (options.slippageBps ?? 0) / 10_000;
  const closes = new Set(archive.frames.map((f) => Date.parse(f.session.close)));
  const days: Record<string, number> = {};
  const latest = new Map<string, Bar>();

  function mark() {
    state.account.equity = state.account.cash + state.positions.reduce((v, p) => v + p.marketValue, 0);
  }

  function advance(at: number) {
    while (index < times.length && times[index]! + minute <= at) {
      const t = times[index++]!;
      const rows = byTime.get(t)!;
      state.clock.now = new Date(t + minute).toISOString();
      for (const [symbol, bar] of rows) latest.set(symbol, bar);
      for (const order of state.orders) {
        if (!isOpenStatus(order.status) || Date.parse(order.submittedAt) > t) continue;
        const bar = rows.get(order.symbol);
        // A thin stock can have no trade in the submission minute. Keep the sale working until a print or the close.
        if (order.type === "market" && order.side === "sell") {
          if (bar) applyFill(order, order.qty, bar.o * (1 - slip));
          else if (closes.has(t + minute)) order.status = "expired";
          continue;
        }
        if (order.type !== "stop") continue;
        if (!bar || bar.l > order.stopPrice!) continue;
        const price = Math.min(order.stopPrice!, bar.o) * (1 - slip);
        stopSlippage += order.qty * (order.stopPrice! - price);
        applyFill(order, order.qty, price);
      }
      for (const p of state.positions) {
        const bar = rows.get(p.symbol);
        if (!bar) { missingBars++; continue; }
        p.currentPrice = bar.c;
        p.marketValue = bar.c * p.qty;
        p.unrealizedPlPct = (bar.c / p.avgEntryPrice - 1) * 100;
      }
      mark();
      const { equity, cash } = state.account;
      peak = Math.max(peak, equity);
      drawdown = Math.max(drawdown, 1 - equity / peak);
      exposure += 1 - cash / equity;
      for (const p of state.positions) maxWeight = Math.max(maxWeight, p.marketValue / equity);
      days[state.clock.now.slice(0, 10)] = round(equity);
    }
    state.clock.now = new Date(at).toISOString();
  }

  const submit = trading.submitOrder;
  trading.submitOrder = async (req) => {
    if (req.type === "stop") return submit(req);
    const bar = byTime.get(Date.parse(state.clock.now))?.get(req.symbol);
    state.fillMode = "none";
    if (bar) {
      const buy = req.side === "buy";
      let price = bar.o * (buy ? 1 + slip : 1 - slip);
      if (buy && price > req.limitPrice! && bar.l <= req.limitPrice!) {
        ambiguous++;
        if (options.fill === "touch") price = req.limitPrice!;
      }
      if (!buy || price <= req.limitPrice!) {
        state.fillMode = buy && options.fill === "partial" ? { partial: Math.ceil(req.qty / 2) } : "full";
        state.trades[req.symbol] = price;
      }
    } else missingBars++;
    const order = await submit(req);
    mark();
    return order;
  };

  return {
    trading, state, advance, latest,
    stats: () => ({
      dailyEquity: days, maxDrawdownPct: round(drawdown * 100), avgExposurePct: round(exposure * 100 / (index || 1)),
      maxSymbolWeightPct: round(maxWeight * 100), stopSlippageUsd: round(stopSlippage), missingBars, ambiguous,
    }),
  };
}
