import { count } from "drizzle-orm";
import type { Db } from "../db";
import { symbolSectors } from "../db/schema";
import { getSetting, setSetting } from "../db/settings";
import { etDate } from "../lib/time";
import type { EventLog, Now } from "../log/events";

export type SectorRow = { symbol: string; sector: string; industry: string };

/** Where sector data comes from. Production reads Nasdaq's screener file; tests pass a fake. */
export interface SectorSource {
  fetchAll(): Promise<SectorRow[]>;
}

const NASDAQ_URL = "https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25&offset=0&download=true";
const TIMEOUT_MS = 30_000;
/** Fewer rows than this means a truncated or changed file: keep the last good copy instead. */
const MIN_ROWS = 3_000;
const FETCHED_ON = "sectors_fetched_on";
const TRIED_ON = "sectors_tried_on";

/**
 * Nasdaq's screener download: every US listing with its sector and industry, in one request, no key.
 * It is not an official API, so it is read defensively and the caller falls back to the cached copy on any failure.
 */
export function createNasdaqSectorSource(fetchFn: typeof fetch = fetch): SectorSource {
  return {
    async fetchAll() {
      const res = await fetchFn(NASDAQ_URL, {
        // The endpoint refuses requests without a browser-like User-Agent.
        headers: { "user-agent": "Mozilla/5.0 (compatible; stock-trader)", accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`nasdaq screener HTTP ${res.status}`);
      const body = (await res.json()) as { data?: { rows?: Array<Record<string, unknown>> } };
      return parseNasdaqRows(body.data?.rows ?? []);
    },
  };
}

/** Nasdaq writes class shares with a slash (BRK/B); Alpaca uses a dot (BRK.B). Preferreds (ABR^D) and rows with no sector are dropped. */
export function parseNasdaqRows(rows: Array<Record<string, unknown>>): SectorRow[] {
  const out: SectorRow[] = [];
  for (const row of rows) {
    const symbol = typeof row.symbol === "string" ? row.symbol.trim().replace("/", ".") : "";
    const sector = typeof row.sector === "string" ? row.sector.trim() : "";
    const industry = typeof row.industry === "string" ? row.industry.trim() : "";
    if (!symbol || symbol.includes("^") || !sector) continue;
    out.push({ symbol, sector, industry });
  }
  return out;
}

/**
 * Tries to refresh the cached sectors once per trading date, which is normally in the pre-market run. Nasdaq has refused
 * automated downloads since 2026-12-18 by letting them time out, and trying again on every run held up each one by that
 * timeout. Only an empty cache is worth another try the same day. On any failure (network, a changed file, too few rows) the last
 * good copy stays in place and a warning is logged; a stale sector map is harmless for days, as sectors rarely change.
 */
export async function refreshSectors(deps: { db: Db; source: SectorSource; log: EventLog; now: Now }): Promise<void> {
  const today = etDate(deps.now());
  if (getSetting(deps.db, FETCHED_ON) === today) return;
  const cached = deps.db.select({ n: count() }).from(symbolSectors).get()?.n ?? 0;
  if (cached > 0 && getSetting(deps.db, TRIED_ON) === today) return;
  setSetting(deps.db, TRIED_ON, today);
  let rows: SectorRow[];
  try {
    rows = await deps.source.fetchAll();
    if (rows.length < MIN_ROWS) throw new Error(`only ${rows.length} rows, expected at least ${MIN_ROWS}`);
  } catch (err) {
    deps.log.emit({
      type: "sectors.refresh_failed", level: "warn",
      message: `${err instanceof Error ? err.message : String(err)}; using the cached copy of ${cached} symbols`,
      data: { cached, lastFetchedOn: getSetting(deps.db, FETCHED_ON) },
    });
    return;
  }
  const updatedAt = deps.now().toISOString();
  deps.db.transaction((tx) => {
    tx.delete(symbolSectors).run();
    for (let i = 0; i < rows.length; i += 500) {
      tx.insert(symbolSectors).values(rows.slice(i, i + 500).map((r) => ({ ...r, updatedAt }))).onConflictDoNothing().run();
    }
  });
  setSetting(deps.db, FETCHED_ON, today);
  deps.log.emit({ type: "sectors.refreshed", message: `${rows.length} symbols with a sector`, data: { count: rows.length } });
}

/** The cached sector of every symbol. A symbol missing from it has no known sector and is never capped. */
export function loadSectors(db: Db): Map<string, { sector: string; industry: string }> {
  return new Map(db.select().from(symbolSectors).all().map((r) => [r.symbol, { sector: r.sector, industry: r.industry }]));
}
