import { and, eq, notInArray } from "drizzle-orm";
import type { Db } from "../db";
import { equitySnapshots, events, orders, theses, thesisVersions } from "../db/schema";
import { getSetting, setSetting } from "../db/settings";
import type { Intent } from "../decider/types";
import { DONE_STATUSES, type ExecDeps, clientOrderId } from "../execution/executor";
import { type EventLog, type Now, createEventLog } from "../log/events";
import { dailySummary } from "../pipeline/postclose";
import { reconcile } from "../pipeline/reconcile";
import { type TradeContext, executeIntents } from "../pipeline/trade";
import { getRisk } from "../risk/settings";
import { closeThesis, getOpenThesisBySymbol, getThesis, listTheses, reviseThesis } from "../thesis/store";
import type { Thesis, ThesisFields } from "../thesis/types";
import { type MirrorAccount, mirrorGate } from "./account";

export type { MirrorAccount } from "./account";

type MirrorDeps = { mirror: MirrorAccount; mainDb: Db; mainLog: EventLog; now: Now; sleep?: ExecDeps["sleep"]; /** DRY_RUN covers every account. */ forceDryRun: boolean };
type MirrorRun = TradeContext & {
  /** Everything the main account decided this run. Its exits and trims are followed whether or not they filled there. */
  intents: Intent[];
  /** The main account's buys that filled. Only these are followed: nobody reviews an unentered thesis as a holding. */
  filledBuys: Intent[];
  canTrade: boolean;
  /** The ET trading date. */
  date: string;
  spyPrice: number | null;
  postclose: boolean;
};

/** One mirror's part of a run. Never throws: a problem here must not fail the main account's run or another mirror's. */
export async function runMirror(deps: MirrorDeps, run: MirrorRun): Promise<void> {
  const { mirror, mainLog } = deps;
  const { id } = mirror.config;
  try {
    const log = createEventLog(mirror.db, run.runId, { now: deps.now, account: id });
    try {
      await follow(deps, run, log);
      setSetting(mirror.db, "failing", "false");
      const sent = mirror.db.select({ id: events.id }).from(events).where(and(eq(events.runId, run.runId), eq(events.type, "order.submitted"))).all().length;
      mainLog.emit({ type: "mirror.finished", message: `${id}: ${sent} orders`, data: { account: id, orders: sent } });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      mainLog.emit({ type: "mirror.failed", level: "warn", message: `${id}: ${message}`, data: { account: id } });
      log.emit({ type: "mirror.failed", level: "error", message, error: err });
      if (getSetting(mirror.db, "failing") !== "true") {
        setSetting(mirror.db, "failing", "true");
        await mirror.alerts.send("Account run failed", `${message}. Its stops stay at the broker. The next run tries again.`, 8);
      }
    }
  } catch (err) {
    mainLog.emit({ type: "mirror.failed", level: "warn", message: `${id}: ${err instanceof Error ? err.message : String(err)}`, data: { account: id } });
  }
}

async function follow(deps: MirrorDeps, run: MirrorRun, log: EventLog): Promise<void> {
  const { mirror, mainDb } = deps;
  const { db, trading, config } = mirror;
  const now = deps.now();
  const exec: ExecDeps = { db, trading, log, alerts: mirror.alerts, now: deps.now, sleep: deps.sleep };
  const gate = () => mirrorGate(mirror, { canTrade: run.canTrade, forceDryRun: deps.forceDryRun });
  const risk = getRisk(db);
  startDay(db, run.date);

  await recoverEntries(exec);
  const active = listTheses(db, "active");
  for (const thesis of active) copyRevision(deps, run.runId, thesis, log);
  await reconcile(exec, run.runId, gate());
  closeUnentered(db, log, now);

  const [account, positions, whole] = await Promise.all([trading.getAccount(), trading.getPositions(), mirror.raw.getPositions()]);
  log.emit({
    type: "mirror.preflight", message: gate().allowed ? "trading allowed" : `no orders this run: ${(gate() as { reason: string }).reason}`,
    data: { gate: gate(), equity: account.equity, cash: account.cash, lastEquity: account.lastEquity, allocationUsd: config.allocationUsd },
  });
  if (account.equity <= account.lastEquity * (1 - risk.dailyLossLimitPct) && getSetting(db, "loss_limit_alerted_on") !== run.date) {
    setSetting(db, "loss_limit_alerted_on", run.date);
    const message = `Equity $${account.equity.toFixed(2)} is at or under the daily loss limit (it started the day at $${account.lastEquity.toFixed(2)}). No new entries today; exits still run.`;
    log.emit({ type: "risk.daily_loss_limit", level: "warn", message });
    await mirror.alerts.send("Daily loss limit hit", message, 8);
  }

  const intents: Intent[] = [];
  for (const thesis of listTheses(db, "active")) {
    const exit = await exitFor(deps, run, thesis, log);
    if (exit) intents.push(exit);
  }
  for (const intent of run.filledBuys) {
    const why = account.tradingBlocked ? "the broker has blocked trading on this account" : prepareBuy(mainDb, db, intent, whole, run.runId, now);
    if (why) log.emit({ type: "mirror.skipped", symbol: intent.symbol, message: `${intent.action} not followed: ${why}`, data: { thesisId: intent.thesisId } });
    else intents.push(intent);
  }
  await executeIntents(exec, { ...run, intents, account, positions, risk, gate });

  const [end, endPositions] = await Promise.all([trading.getAccount(), trading.getPositions()]);
  const invested = endPositions.reduce((sum, p) => sum + p.marketValue, 0);
  setSetting(db, "last_pnl", String(end.equity - config.allocationUsd));
  db.insert(equitySnapshots).values({ runId: run.runId, ts: now.toISOString(), equity: end.equity, cash: end.cash, invested, spyPrice: run.spyPrice }).run();
  // A changed allocation is money moved, not a return, so the comparison with SPY starts again.
  if (run.spyPrice !== null && getSetting(db, "benchmark_allocation") !== String(config.allocationUsd)) {
    setSetting(db, "benchmark_allocation", String(config.allocationUsd));
    setSetting(db, "benchmark_start", now.toISOString());
    setSetting(db, "benchmark_spy_price", String(run.spyPrice));
    setSetting(db, "benchmark_equity", String(end.equity));
  }
  if (run.postclose) {
    await dailySummary({ db, alerts: mirror.alerts, log, now: deps.now }, { account: end, positions: endPositions, sessionOpenIso: run.sessionOpen, spyPrice: run.spyPrice });
  }
}

/** Fixes the figure today's loss limit is measured from, at the first run of each trading day. */
function startDay(db: Db, date: string): void {
  const open = JSON.parse(getSetting(db, "day_open") ?? "null") as { date: string } | null;
  if (open?.date !== date) setSetting(db, "day_open", JSON.stringify({ date, pnl: Number(getSetting(db, "last_pnl") ?? 0) }));
}

/** The main account's copy of this thesis, if it really is the same one and not an id reused by a fresh database. */
function original(mainDb: Db, thesis: Thesis): Thesis | null {
  const main = getThesis(mainDb, thesis.id);
  return main && main.symbol === thesis.symbol && main.createdAt === thesis.createdAt ? main : null;
}

/**
 * An entry that reached the broker although the process died before storing it. The scoped client hides it, because no
 * active thesis owns it, so it is looked up by the id it must have had. Reconcile then applies its fill and sets a stop.
 */
async function recoverEntries(exec: ExecDeps): Promise<void> {
  const { db, trading, log } = exec;
  for (const thesis of listTheses(db, "watching")) {
    if (db.select({ id: orders.id }).from(orders).where(eq(orders.thesisId, thesis.id)).get()) continue;
    const runId = db.select({ runId: thesisVersions.runId }).from(thesisVersions).where(and(eq(thesisVersions.thesisId, thesis.id), eq(thesisVersions.version, 1))).get()?.runId;
    if (runId == null) continue;
    const broker = await trading.getOrderByClientId(clientOrderId(runId, thesis.id, "entry"));
    if (!broker) continue;
    db.insert(orders).values({
      clientOrderId: broker.clientOrderId, alpacaOrderId: broker.id, thesisId: thesis.id, runId, symbol: thesis.symbol, side: "buy", role: "entry",
      type: broker.type, qty: broker.qty, limitPrice: broker.limitPrice, stopPrice: null,
      // Not the broker's status: reconcile only looks at unfinished orders, and this one's fill is still to be applied.
      status: "new", submittedAt: broker.submittedAt, filledQty: 0, raw: { intent: null, broker },
    }).run();
    log.emit({ type: "order.recovered", level: "warn", symbol: thesis.symbol, thesisId: thesis.id, message: `entry order ${broker.clientOrderId} had reached the broker without being stored` });
  }
}

/** Carries the main thesis's latest stop, target and reasoning over to a held position. */
function copyRevision(deps: MirrorDeps, runId: number, thesis: Thesis, log: EventLog): void {
  const main = original(deps.mainDb, thesis);
  if (!main || main.status !== "active") return;
  // Same floor as reviseThesis applies, so an unchanged thesis does not get a new version every run.
  const fields: ThesisFields = { ...main.current, stopPrice: Math.max(main.current.stopPrice, thesis.entryStopPrice ?? 0) };
  if (Bun.deepEquals(fields, thesis.current)) return;
  reviseThesis(deps.mirror.db, thesis.id, fields, runId, deps.now());
  if (fields.stopPrice !== thesis.current.stopPrice) {
    log.emit({ type: "mirror.stop_changed", symbol: thesis.symbol, thesisId: thesis.id, message: `stop ${thesis.current.stopPrice} → ${fields.stopPrice}, as in the main account` });
  }
}

/** A copy whose entry did not fill is done with: the bot does not chase, and the main thesis will not ask to enter again. */
function closeUnentered(db: Db, log: EventLog, now: Date): void {
  for (const thesis of listTheses(db, "watching")) {
    if (db.select({ id: orders.id }).from(orders).where(and(eq(orders.thesisId, thesis.id), notInArray(orders.status, DONE_STATUSES))).get()) continue;
    closeThesis(db, thesis.id, "invalidated", { exitPrice: null, now });
    log.emit({ type: "thesis.closed", symbol: thesis.symbol, thesisId: thesis.id, message: "never entered here", data: { closeReason: "invalidated" } });
  }
}

/** What to sell of a held position: what the main account decided now, or a sale it already made and this account missed. */
async function exitFor(deps: MirrorDeps, run: MirrorRun, thesis: Thesis, log: EventLog): Promise<Intent | null> {
  const main = original(deps.mainDb, thesis);
  const decided = main && run.intents.find((i) => i.thesisId === thesis.id && (i.action === "exit" || i.action === "trim"));
  if (decided?.action === "exit") return decided;
  if (main && main.status === "active") return decided ?? null;
  if (main?.status === "closed" && main.closeReason !== "manual") {
    return {
      thesisId: thesis.id, symbol: thesis.symbol, action: "exit", trimFraction: null, source: "rule", closeReason: main.closeReason,
      reason: `the main account closed this position (${main.closeReason})`,
    };
  }
  // The paper position vanished by hand, or the paper database was replaced. That says nothing about this stock, so
  // nothing is sold; but nobody reviews the position any more, and the owner has to know.
  const { db, alerts } = deps.mirror;
  const key = `unfollowed_alerted_on:${thesis.id}`;
  if (getSetting(db, key) !== run.date) {
    setSetting(db, key, run.date);
    const message = `The main account no longer tracks ${thesis.symbol}, for a reason that was not a trading decision. The ${thesis.qty} shares here are kept with their stop at ${thesis.current.stopPrice}. Sell them by hand if you do not want them.`;
    log.emit({ type: "mirror.unfollowed", level: "warn", symbol: thesis.symbol, thesisId: thesis.id, message });
    await alerts.send(`${thesis.symbol} is on its own`, message, 8);
  }
  return null;
}

/** Makes the thesis a buy needs in this account. Returns why the buy cannot be followed, or null when it can. */
function prepareBuy(mainDb: Db, db: Db, intent: Intent, whole: { symbol: string; qty: number }[], runId: number, now: Date): string | null {
  const own = getThesis(db, intent.thesisId);
  if (intent.action === "add") return own?.status === "active" && original(mainDb, own) ? null : "the position is not held here";
  const main = getThesis(mainDb, intent.thesisId);
  if (!main) return "the main thesis is gone";
  if (own) return "this thesis was already handled here";
  if (getOpenThesisBySymbol(db, main.symbol)) return `an earlier ${main.symbol} position is still open here`;
  // The broker keeps one position per symbol. Mixing the bot's shares with the owner's would make both hard to tell apart.
  if (whole.some((p) => p.symbol === main.symbol && p.qty !== 0)) return `the account already holds ${main.symbol} that the bot did not buy`;
  db.transaction((tx) => {
    tx.insert(theses).values({
      id: main.id, symbol: main.symbol, status: "watching", direction: "long", createdAt: main.createdAt, currentVersion: 1, catalystPrice: main.catalystPrice, qty: 0, adds: 0,
    }).run();
    tx.insert(thesisVersions).values({ thesisId: main.id, version: 1, createdAt: now.toISOString(), runId, ...main.current }).run();
  });
  return null;
}
