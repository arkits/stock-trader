import { join } from "node:path";
import type { Alerts } from "../alerts";
import { createTradingClient } from "../alpaca/trading";
import type { Account, Position, TradingClient } from "../alpaca/types";
import { type Config, LIVE_URL, type MirrorConfig } from "../config";
import { type Db, openDb } from "../db";
import { orders } from "../db/schema";
import { getSetting } from "../db/settings";
import type { TradeGate } from "../execution/executor";
import { etDate } from "../lib/time";
import type { Now } from "../log/events";
import { BOT_ORDER_ID } from "../pipeline/reconcile";
import { listTheses } from "../thesis/store";

export type MirrorAccount = {
  config: MirrorConfig;
  /** This account's own database: its theses, orders, events, settings and equity. Nothing is shared with the main one. */
  db: Db;
  /** The whole account as the broker reports it, the owner's own holdings included. Only for looking. */
  raw: TradingClient;
  /** The bot's share of the account. Everything that trades goes through this. */
  trading: TradingClient;
  alerts: Alerts;
};

export const mirrorDbFile = (dataDir: string, id: string): string => join(dataDir, `mirror-${id}.db`);
export const isRealMoney = (config: MirrorConfig): boolean => config.alpaca.baseUrl === LIVE_URL;

export function createMirror(config: MirrorConfig, a: { db: Db; raw: TradingClient; alerts: Alerts; now: Now }): MirrorAccount {
  return {
    config, db: a.db, raw: a.raw, trading: scopedTrading(a.raw, a.db, config.allocationUsd, a.now),
    alerts: { send: (title, message, priority) => a.alerts.send(`[${config.id}] ${title}`, message, priority) },
  };
}

export const createMirrors = (config: Config, alerts: Alerts, now: Now): MirrorAccount[] =>
  config.mirrors.map((m) => createMirror(m, { db: openDb(mirrorDbFile(config.dataDir, m.id)), raw: createTradingClient(m.alpaca), alerts, now }));

/** Orders need the mode `on` and the account's own switch, which starts off: a missing setting means no. */
export function mirrorGate(mirror: MirrorAccount, a: { canTrade: boolean; forceDryRun: boolean }): TradeGate {
  if (a.forceDryRun || mirror.config.mode !== "on") return { allowed: false, reason: "dry_run" };
  if (getSetting(mirror.db, "trading_enabled") !== "true") return { allowed: false, reason: "kill_switch" };
  return a.canTrade ? { allowed: true } : { allowed: false, reason: "run_no_trade" };
}

/**
 * Money the bot's orders have moved in this account. Shares it bought that are gone without a bot order (the owner sold
 * them by hand, at a price unknown here) count at what they cost, so they read as neither a gain nor a loss.
 */
export function cashFlow(db: Db, held: Position[]): number {
  const active = new Map(listTheses(db, "active").map((t) => [t.id, t.symbol]));
  const byThesis = new Map<number, { net: number; bought: number; cost: number }>();
  let flow = 0;
  for (const o of db.select().from(orders).all()) {
    if (o.filledQty <= 0) continue;
    const value = o.filledQty * (o.filledAvgPrice ?? o.limitPrice ?? o.stopPrice ?? 0);
    const t = byThesis.get(o.thesisId) ?? { net: 0, bought: 0, cost: 0 };
    if (o.side === "buy") {
      t.net += o.filledQty;
      t.bought += o.filledQty;
      t.cost += value;
      flow -= value;
    } else {
      t.net -= o.filledQty;
      flow += value;
    }
    byThesis.set(o.thesisId, t);
  }
  for (const [id, t] of byThesis) {
    const symbol = active.get(id);
    const stillHeld = symbol === undefined ? 0 : (held.find((p) => p.symbol === symbol)?.qty ?? 0);
    const unexplained = t.net - stillHeld;
    if (unexplained > 0 && t.bought > 0) flow += unexplained * (t.cost / t.bought);
  }
  return flow;
}

/** Profit at the start of `date`: where the last run of an earlier day left it. */
export function openingPnl(db: Db, date: string): number {
  const open = JSON.parse(getSetting(db, "day_open") ?? "null") as { date: string; pnl: number } | null;
  return open?.date === date ? open.pnl : Number(getSetting(db, "last_pnl") ?? 0);
}

/**
 * The broker client the bot trades through, narrowed to what the bot owns. The account may hold the owner's own stocks
 * and orders; the execution code cancels stops and sells "what is held", so it must never see them.
 * The account is presented as a sub-account that started with the allocation: limits, sizing and returns follow from that.
 */
export function scopedTrading(raw: TradingClient, db: Db, allocationUsd: number, now: Now): TradingClient {
  const getPositions = async (): Promise<Position[]> => {
    const active = new Map(listTheses(db, "active").map((t) => [t.symbol, t]));
    return (await raw.getPositions()).flatMap((p) => {
      const thesis = active.get(p.symbol);
      const qty = thesis ? Math.min(Math.floor(p.qty), thesis.qty) : 0;
      if (!thesis || qty < 1) return [];
      const entry = thesis.entryPrice ?? p.avgEntryPrice;
      return [{ ...p, qty, avgEntryPrice: entry, marketValue: qty * p.currentPrice, unrealizedPlPct: entry > 0 ? (p.currentPrice / entry - 1) * 100 : 0 }];
    });
  };
  return {
    ...raw,
    getPositions,
    getOpenOrders: async () => (await raw.getOpenOrders()).filter((o) => BOT_ORDER_ID.test(o.clientOrderId)),
    async getAccount(): Promise<Account> {
      const [account, held] = await Promise.all([raw.getAccount(), getPositions()]);
      const budget = allocationUsd + cashFlow(db, held);
      const value = held.reduce((sum, p) => sum + p.marketValue, 0);
      return {
        equity: budget + value,
        lastEquity: allocationUsd + openingPnl(db, etDate(now())),
        // Never the owner's other money, and never borrowed money.
        cash: Math.max(0, Math.min(budget, account.cash, account.nonMarginBuyingPower ?? Number.POSITIVE_INFINITY)),
        tradingBlocked: account.tradingBlocked,
      };
    },
  };
}
