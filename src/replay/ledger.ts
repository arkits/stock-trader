import type { Archive, Fill } from "./archive";
import { minute, round } from "./broker";

/** Equal dollars at entry, equal proportion of remaining units at each sale. Fractional SPY, no fees. */
export function matchedSpy(archive: Archive, fills: Fill[]) {
  const spy = archive.benchmark ?? [];
  const end = archive.daily.SPY?.at(-1)?.c;
  if (!spy.length || !end) return null;
  let cash = archive.cash;
  const lots = new Map<string, { shares: number; units: number }>();
  for (const fill of fills) {
    const at = Math.floor(Date.parse(fill.at) / minute) * minute + minute;
    const price = spy.find((bar) => Date.parse(bar.t) === at)?.o;
    if (!price) return null;
    const lot = lots.get(fill.symbol) ?? { shares: 0, units: 0 };
    if (fill.side === "buy") {
      const dollars = fill.qty * fill.price;
      lot.shares += fill.qty;
      lot.units += dollars / price;
      cash -= dollars;
    } else {
      if (lot.shares < fill.qty) throw new Error(`Missing opening lot for ${fill.symbol}`);
      const units = lot.units * fill.qty / lot.shares;
      cash += units * price;
      lot.units -= units;
      lot.shares -= fill.qty;
    }
    lots.set(fill.symbol, lot);
  }
  return round(cash + [...lots.values()].reduce((v, lot) => v + lot.units * end, 0) - archive.cash);
}

export function replayLedger(archive: Archive) {
  if (!archive.ledger) throw new Error("Export with --ledger first");
  const { fills, fees, endEquity } = archive.ledger;
  let cash = archive.cash;
  const positions = new Map<string, number>();
  for (const { symbol, side, price, qty } of fills) {
    const delta = side === "buy" ? qty : -qty;
    const held = (positions.get(symbol) ?? 0) + delta;
    cash -= price * delta;
    if (held < 0 || cash < -0.01 || !Number.isFinite(cash) || !(price > 0 && qty > 0)) throw new Error(`Invalid ledger at ${symbol}`);
    positions.set(symbol, held);
  }
  let equity = cash - fees;
  for (const [symbol, qty] of positions) {
    if (!qty) continue;
    const bar = archive.daily[symbol]?.at(-1);
    if (bar?.t.slice(0, 10) !== archive.frames.at(-1)!.session.date) throw new Error(`Missing closing mark for ${symbol}`);
    equity += qty * bar.c;
  }
  return {
    fills: fills.length, cash: round(cash - fees), shares: Object.fromEntries([...positions].filter(([, n]) => n)),
    grossPnl: round(equity + fees - archive.cash), fees: round(fees), netPnl: round(equity - archive.cash),
    equity: round(equity), brokerEquity: endEquity, difference: round(equity - endEquity), matchedSpyPnl: matchedSpy(archive, fills),
  };
}
