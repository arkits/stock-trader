import { expect, test } from "bun:test";
import type { Position } from "../alpaca/types";
import { RISK_DEFAULTS } from "./settings";
import type { Intent } from "../decider/types";
import { TEST_FIELDS } from "../testing";
import type { Thesis, ThesisFields } from "../thesis/types";
import { type RiskInput, evaluate } from "./engine";

const thesis = (fields: Partial<ThesisFields> = {}, over: Partial<Thesis> = {}): Thesis => ({
  id: 7, symbol: "XYZ", status: "watching", createdAt: "2026-12-08T15:00:00.000Z", closedAt: null, closeReason: null, currentVersion: 1,
  catalystPrice: 100, entryPrice: null, entryStopPrice: null, enteredAt: null, qty: 0, adds: 0, exitPrice: null,
  current: { ...TEST_FIELDS, stopPrice: 96, entryMaxPrice: 101, confidence: 0.7, ...fields }, ...over,
});
const active = (fields: Partial<ThesisFields> = {}, over: Partial<Thesis> = {}) =>
  thesis(fields, { status: "active", entryPrice: 100, entryStopPrice: 96, qty: 20, enteredAt: "2026-12-08T15:00:00.000Z", ...over });
const intent = (action: Intent["action"], trimFraction: number | null = null): Intent => ({
  thesisId: 7, symbol: "XYZ", action, trimFraction, reason: "r", source: "review", closeReason: action === "exit" ? "thesis_exit" : null,
});
const position = (symbol: string, qty: number, price = 100): Position => ({
  symbol, qty, avgEntryPrice: price, marketValue: qty * price, currentPrice: price, unrealizedPlPct: 0,
});
const base: RiskInput = {
  intent: intent("enter"), thesis: thesis(), price: 100, decisionPrice: 100,
  account: { equity: 100_000, lastEquity: 100_000, cash: 100_000, tradingBlocked: false }, positions: [], committedCash: 0,
  entriesToday: 0, stoppedOutRecently: false, minutesToClose: 120, settings: RISK_DEFAULTS,
};
const rule = (input: RiskInput) => {
  const d = evaluate(input);
  return d.ok ? `ok:${d.qty}` : d.rule;
};
const withAccount = (over: Partial<RiskInput["account"]>): RiskInput => ({ ...base, account: { ...base.account, ...over } });

test("base enter: 49 shares at 100.20", () => {
  expect(evaluate(base)).toEqual({ ok: true, side: "buy", qty: 49, limitPrice: 100.2 });
});

test("risk-limited: stop 90 → floor(500 / 10) = 50; stop 99 → cap by position 49; price 400 stop 380 → min(12, 25) = 12", () => {
  expect(rule({ ...base, thesis: thesis({ stopPrice: 90, targetPrice: 120 }) })).toBe("ok:50");
  expect(rule({ ...base, thesis: thesis({ stopPrice: 99 }) })).toBe("ok:49");
  expect(rule({ ...base, thesis: thesis({ stopPrice: 92 }) })).toBe("ok:50");
  expect(rule({ ...base, thesis: thesis({ stopPrice: 85 }), price: 94, decisionPrice: 94 })).toBe("ok:53");
  expect(evaluate({ ...base, price: 400, thesis: thesis({ stopPrice: 380, entryMaxPrice: 404, targetPrice: 450 }) })).toEqual({
    ok: true, side: "buy", qty: 12, limitPrice: 400.8,
  });
  expect(rule({ ...base, price: 20, decisionPrice: 20, thesis: thesis({ stopPrice: 18, entryMaxPrice: 21 }) })).toBe("ok:250");
});

test("a buy is blocked when the price fell after the decision; a rise or a tick of noise is fine", () => {
  for (const action of ["enter", "add"] as const) {
    const input = { ...base, intent: intent(action), thesis: action === "enter" ? thesis() : active({}, { qty: 0 }) };
    expect(evaluate({ ...input, price: 99.89 })).toMatchObject({ ok: false, rule: "price_dropped" });
    expect(evaluate({ ...input, price: 99.9 })).toMatchObject({ ok: true });
    expect(evaluate({ ...input, price: 100.5 })).toMatchObject({ ok: true });
  }
  expect(evaluate({ ...base, price: 99.5, settings: { ...RISK_DEFAULTS, maxEntryDropPct: 0.01 } })).toMatchObject({ ok: true });
});

test("a buy with no known decision price is blocked; a sell never is", () => {
  expect(rule({ ...base, decisionPrice: null })).toBe("no_price");
  const held = { ...base, thesis: active(), positions: [position("XYZ", 20)], price: 90 };
  expect(rule({ ...held, intent: intent("exit") })).toBe("ok:20");
  expect(rule({ ...held, intent: intent("trim", 0.5), price: null, decisionPrice: null })).toBe("ok:10");
});

test("a buy on an old price is blocked; a sell is not", () => {
  expect(evaluate({ ...base, price: null, stalePrice: "too old" })).toEqual({ ok: false, rule: "price_stale", detail: "too old" });
  expect(rule({ ...base, thesis: active(), positions: [position("XYZ", 20)], intent: intent("exit"), price: null, stalePrice: "too old" })).toBe("ok:20");
});

test("limit never exceeds entryMaxPrice", () => {
  expect(evaluate({ ...base, thesis: thesis({ entryMaxPrice: 100.1 }) })).toMatchObject({ ok: true, limitPrice: 100.1 });
});

test("price above entryMaxPrice → price_above_entry_max", () => {
  expect(evaluate({ ...base, price: 101.5, thesis: thesis({ stopPrice: 97 }) })).toMatchObject({ ok: false, rule: "price_above_entry_max" });
  expect(rule({ ...base, price: 101, thesis: thesis({ stopPrice: 97 }) })).toBe("ok:49");
});

test("stop 99.5 → stop_invalid; stop 89 → stop_invalid; stop 101 → stop_invalid", () => {
  for (const stopPrice of [99.5, 89, 101]) expect(rule({ ...base, thesis: thesis({ stopPrice }) })).toBe("stop_invalid");
});

test("equity 98000 vs lastEquity 100000 → daily_loss_limit; 98001 passes", () => {
  expect(rule(withAccount({ equity: 98_000 }))).toBe("daily_loss_limit");
  expect(rule(withAccount({ equity: 98_001 }))).toBe("ok:48");
});

test("minutesToClose 29 → entry_cutoff; 30 passes; null → entry_cutoff", () => {
  expect(rule({ ...base, minutesToClose: 29 })).toBe("entry_cutoff");
  expect(rule({ ...base, minutesToClose: 30 })).toBe("ok:49");
  expect(rule({ ...base, minutesToClose: null })).toBe("entry_cutoff");
});

test("entriesToday 4 → max_entries_per_day", () => {
  expect(rule({ ...base, entriesToday: 4 })).toBe("max_entries_per_day");
  expect(rule({ ...base, entriesToday: 3 })).toBe("ok:49");
});

test("8 positions → max_open_positions; fractional dust does not count", () => {
  const eight = Array.from({ length: 8 }, (_, i) => position(`P${i}`, 1));
  expect(rule({ ...base, positions: eight })).toBe("max_open_positions");
  expect(rule({ ...base, positions: [...eight.slice(0, 7), position("DUST", 0.14)] })).toBe("ok:49");
});

test("stoppedOutRecently → cooldown", () => {
  expect(rule({ ...base, stoppedOutRecently: true })).toBe("cooldown");
});

test("confidence 0.59 → min_confidence", () => {
  expect(rule({ ...base, thesis: thesis({ confidence: 0.59 }) })).toBe("min_confidence");
  expect(rule({ ...base, thesis: thesis({ confidence: 0.6 }) })).toBe("ok:49");
});

test("invested 58000 leaves room for floor(2000 / 100.2) = 19 shares", () => {
  expect(rule({ ...base, positions: [position("BIG", 580)] })).toBe("ok:19");
});

test("invested 60000 → max_invested", () => {
  expect(rule({ ...base, positions: [position("BIG", 600)] })).toBe("max_invested");
});

test("an entry needs the target at least minRewardRisk times the risk; adds do not", () => {
  // Price 100, stop 96: 4 of risk, so the target must be at least 106.
  expect(rule({ ...base, thesis: thesis({ targetPrice: 106 }) })).toBe("ok:50");
  expect(rule({ ...base, thesis: thesis({ targetPrice: 105.9 }) })).toBe("reward_risk");
  expect(rule({ ...base, intent: intent("add"), thesis: active({ targetPrice: 101 }), positions: [position("XYZ", 20)] })).toBe("ok:29");
});

test("sector cap: an entry is refused at maxPositionsPerSector; size is cut to the sector's room; unknown sector is not capped", () => {
  const tech = (positions: number, exposure: number) => ({ name: "Technology", positions, exposure });
  expect(rule({ ...base, sector: tech(3, 0) })).toBe("sector_cap");
  expect(rule({ ...base, sector: tech(2, 0) })).toBe("ok:49");
  // 35% of 100000 is 35000; 32000 in the sector leaves room for 29 shares at 100.20.
  expect(rule({ ...base, sector: tech(2, 32_000) })).toBe("ok:29");
  expect(rule({ ...base, sector: tech(2, 35_000) })).toBe("sector_cap");
  expect(rule({ ...base, sector: null })).toBe("ok:49");
  // An add is not refused by the position count, only by exposure.
  expect(rule({ ...base, intent: intent("add"), thesis: active(), positions: [position("XYZ", 20)], sector: tech(3, 2_000) })).toBe("ok:29");
});

test("risk_off lowers the invested cap to riskOffInvestedPct; caution and risk_on keep maxInvestedPct", () => {
  // 26000 invested: the 30% risk-off cap leaves room for 39 shares at 100.20; the 60% cap does not bind.
  const in26k = { ...base, positions: [position("BIG", 260)] };
  expect(rule({ ...in26k, regime: "risk_off" })).toBe("ok:39");
  expect(rule({ ...in26k, regime: "caution" })).toBe("ok:49");
  expect(rule({ ...base, positions: [position("BIG", 300)], regime: "risk_off" })).toBe("max_invested");
  expect(evaluate({ ...base, positions: [position("BIG", 300)], regime: "risk_off" })).toMatchObject({ detail: expect.stringContaining("risk_off") });
  // A cap already lower than the risk-off one stays in force.
  expect(rule({ ...in26k, regime: "risk_off", settings: { ...RISK_DEFAULTS, maxInvestedPct: 0.2 } })).toBe("max_invested");
});

test("cash 1000 → floor(1000 / 100.2) = 9 shares; cash 50 → insufficient_cash", () => {
  expect(rule(withAccount({ cash: 1000 }))).toBe("ok:9");
  expect(rule(withAccount({ cash: 50 }))).toBe("insufficient_cash");
});

test("committedCash reduces both headroom and cash", () => {
  expect(rule({ ...base, committedCash: 59_000 })).toBe("ok:9");
  expect(rule({ ...withAccount({ cash: 60_000 }), committedCash: 59_500 })).toBe("ok:4");
  expect(rule({ ...base, committedCash: 60_000 })).toBe("max_invested");
});

test("price 59000 → zero_size", () => {
  expect(rule({ ...base, price: 59_000, thesis: thesis({ stopPrice: 57_600, entryMaxPrice: 61_000, targetPrice: 70_000 }) })).toBe("zero_size");
});

test("add tops up to target minus held; a second add → add_limit", () => {
  const add = { ...base, intent: intent("add"), positions: [position("XYZ", 20)] };
  expect(evaluate({ ...add, thesis: active() })).toEqual({ ok: true, side: "buy", qty: 29, limitPrice: 100.2 });
  expect(rule({ ...add, thesis: active({}, { adds: 1 }) })).toBe("add_limit");
  expect(rule({ ...add, thesis: active(), positions: [position("XYZ", 50)] })).toBe("zero_size");
  expect(rule({ ...add, thesis: active(), entriesToday: 4, stoppedOutRecently: true })).toBe("ok:29");
});

test("maxAdds allows more adds per thesis", () => {
  const add = { ...base, intent: intent("add"), positions: [position("XYZ", 20)], settings: { ...base.settings, maxAdds: 3 } };
  expect(rule({ ...add, thesis: active({}, { adds: 2 }) })).toBe("ok:29");
  expect(rule({ ...add, thesis: active({}, { adds: 3 }) })).toBe("add_limit");
});

test("trim 0.5 of 11 shares sells 5; trim 0.01 sells 1; trim 1.0 is a full exit", () => {
  const held = { ...base, thesis: active({}, { qty: 11 }), positions: [position("XYZ", 11)] };
  expect(evaluate({ ...held, intent: intent("trim", 0.5) })).toEqual({ ok: true, side: "sell", qty: 5, isFullExit: false });
  expect(evaluate({ ...held, intent: intent("trim", 0.01) })).toEqual({ ok: true, side: "sell", qty: 1, isFullExit: false });
  expect(evaluate({ ...held, intent: intent("trim", 1) })).toEqual({ ok: true, side: "sell", qty: 11, isFullExit: true });
  expect(evaluate({ ...held, intent: intent("trim", 0.5), positions: [position("XYZ", 1)] })).toEqual({ ok: true, side: "sell", qty: 1, isFullExit: true });
});

test("exit sells the whole position with isFullExit", () => {
  expect(evaluate({ ...base, intent: intent("exit"), thesis: active(), positions: [position("XYZ", 20.4)] })).toEqual({
    ok: true, side: "sell", qty: 20, isFullExit: true,
  });
});

test("exit or trim with no position → no_position", () => {
  expect(rule({ ...base, intent: intent("exit"), thesis: active() })).toBe("no_position");
  expect(rule({ ...base, intent: intent("trim", 0.5), thesis: active(), positions: [position("XYZ", 0.4)] })).toBe("no_position");
  expect(rule({ ...base, intent: intent("exit"), thesis: active(), positions: [position("OTHER", 5)] })).toBe("no_position");
});

test("price null → no_price for buys; a sell does not need a price", () => {
  expect(rule({ ...base, price: null })).toBe("no_price");
  expect(rule({ ...base, price: 0 })).toBe("no_price");
  expect(rule({ ...base, price: null, intent: intent("exit"), thesis: active(), positions: [position("XYZ", 20)] })).toBe("ok:20");
});

test("exits pass even when the daily loss limit is hit", () => {
  const bad = { ...withAccount({ equity: 90_000 }), minutesToClose: 5, positions: [position("XYZ", 20)], thesis: active() };
  expect(rule({ ...bad, intent: intent("exit") })).toBe("ok:20");
  expect(rule({ ...bad, intent: intent("trim", 0.5) })).toBe("ok:10");
  expect(rule({ ...bad, intent: intent("add") })).toBe("daily_loss_limit");
});

test("an intent that does not fit the thesis state → thesis_state", () => {
  expect(rule({ ...base, thesis: active() })).toBe("thesis_state");
  expect(rule({ ...base, thesis: thesis({}, { status: "closed" }) })).toBe("thesis_state");
  expect(rule({ ...base, intent: intent("add") })).toBe("thesis_state");
  expect(rule({ ...base, intent: intent("exit"), positions: [position("XYZ", 5)] })).toBe("thesis_state");
});

test("the first failing rule wins, in the documented order", () => {
  const everythingWrong: RiskInput = {
    ...withAccount({ equity: 90_000, cash: 0 }), minutesToClose: 5, entriesToday: 9, stoppedOutRecently: true,
    thesis: thesis({ confidence: 0.1, stopPrice: 150, entryMaxPrice: 50 }),
  };
  expect(rule(everythingWrong)).toBe("daily_loss_limit");
  expect(rule({ ...everythingWrong, account: { ...everythingWrong.account, equity: 100_000 } })).toBe("entry_cutoff");
  expect(rule({ ...base, thesis: thesis({ confidence: 0.1, entryMaxPrice: 50 }) })).toBe("min_confidence");
  expect(rule({ ...base, thesis: thesis({ stopPrice: 150, entryMaxPrice: 50 }) })).toBe("price_above_entry_max");
});

test("every rejection explains itself", () => {
  const d = evaluate({ ...base, thesis: thesis({ stopPrice: 99.5 }) });
  expect(d).toMatchObject({ ok: false, rule: "stop_invalid" });
  expect(!d.ok && d.detail).toMatch(/99\.5/);
});

test("the entry limit never rounds above the thesis maximum, and sub-dollar limits keep four decimals", () => {
  const d = evaluate({ ...base, price: 100.9, thesis: thesis({ entryMaxPrice: 101.005 }) });
  expect(d).toMatchObject({ ok: true, limitPrice: 101 });
  const penny = evaluate({ ...base, price: 0.5123, decisionPrice: 0.5123, thesis: thesis({ entryMaxPrice: 0.52, stopPrice: 0.47, targetPrice: 0.6 }) });
  expect(penny).toMatchObject({ ok: true, limitPrice: 0.5133 });
});

test("a tight stop sizes at the worst permitted fill and an untradeable rounded limit fails closed", () => {
  const settings = { ...RISK_DEFAULTS, maxPositionPct: 1, riskPerTradePct: 0.001 };
  expect(evaluate({ ...base, settings, thesis: thesis({ stopPrice: 99 }) })).toEqual({ ok: true, side: "buy", qty: 83, limitPrice: 100.2 });
  expect(rule({ ...base, price: 0.0001, decisionPrice: 0.0001, thesis: thesis({ entryMaxPrice: 0.0001, stopPrice: 0.0000999 }) })).toBe("stop_invalid");
});
