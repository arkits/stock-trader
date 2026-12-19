import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import type { Bar } from "../alpaca/types";
import { PAPER_URL } from "../config";
import type { Archive, Call, Fill, Frame } from "./archive";

async function sql<T>(query: string): Promise<T[]> {
  const child = Bun.spawn(["bash", ".claude/skills/prod-instance/scripts/sql.sh", query], {
    stdout: "pipe", stderr: "inherit", env: { ...process.env, ST_ACCOUNT: "main" },
  });
  const output = await new Response(child.stdout).text();
  if (await child.exited) throw new Error("Read-only dashboard query failed");
  const rows = JSON.parse(output);
  if (rows.length >= 1000) throw new Error("Query reached the dashboard row limit. Export a shorter interval.");
  return rows;
}

async function get<T>(url: URL): Promise<T> {
  const key = process.env.APCA_API_KEY_ID;
  const secret = process.env.APCA_API_SECRET_KEY;
  if (!key || !secret) throw new Error("Export needs APCA_API_KEY_ID and APCA_API_SECRET_KEY");
  const res = await fetch(url, { redirect: "error", headers: { "APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret } });
  if (!res.ok) throw new Error(`Alpaca ${url.pathname} returned ${res.status}`);
  return res.json() as Promise<T>;
}

async function bars(symbols: string[], timeframe: string, start: string, end: string, sessions: Frame["session"][], adjustment = "raw") {
  const result: Record<string, Bar[]> = {};
  const url = new URL("https://data.alpaca.markets/v2/stocks/bars");
  url.search = new URLSearchParams({ symbols: symbols.join(","), timeframe, feed: "sip", adjustment, start, end, limit: "10000" }).toString();
  const byDate = new Map(sessions.map((s) => [s.date, s]));
  for (;;) {
    const page = await get<{ bars: Record<string, Bar[]>; next_page_token: string | null }>(url);
    for (const [symbol, rows] of Object.entries(page.bars)) {
      for (const { t, o, h, l, c, v } of rows) {
        const session = byDate.get(t.slice(0, 10));
        const iso = new Date(t).toISOString();
        if (timeframe === "1Min" && (!session || iso < session.open || iso >= session.close)) continue;
        (result[symbol] ??= []).push({ t: iso, o, h, l, c, v });
      }
    }
    if (!page.next_page_token) break;
    url.searchParams.set("page_token", page.next_page_token);
  }
  return result;
}

async function paperLedger(start: string, end: string, until: string) {
  const url = new URL(PAPER_URL + "/v2/account/activities");
  // Fees can post a day later. Filter by the activity's effective date below.
  const through = new Date(Date.parse(until) + 86_400_000).toISOString().slice(0, 10);
  url.search = new URLSearchParams({ after: start, until: through, direction: "asc", page_size: "100" }).toString();
  const fills: Fill[] = [];
  let fees = 0;
  for (;;) {
    const page = await get<Record<string, string>[]>(url);
    for (const a of page) {
      const date = a.date ?? a.transaction_time?.slice(0, 10);
      if (date < start || date > end) continue;
      if (a.activity_type === "FEE") fees -= Number(a.net_amount);
      else if (a.activity_type === "FILL" && (a.side === "buy" || a.side === "sell")) {
        fills.push({ at: a.transaction_time, symbol: a.symbol, side: a.side, qty: Number(a.qty), price: Number(a.price) });
      } else throw new Error(`Unsupported paper activity ${a.activity_type} ${a.side ?? ""}. Omit --ledger for policy runs.`);
    }
    if (page.length < 100) break;
    url.searchParams.set("page_token", page.at(-1)!.id);
  }
  const history = await get<{ equity: number[] }>(new URL(PAPER_URL + `/v2/account/portfolio/history?date_start=${start}&date_end=${end}&timeframe=1D`));
  const endEquity = history.equity.at(-1);
  if (!endEquity) throw new Error("Missing paper equity history");
  return { fills, fees, endEquity };
}

export async function exportArchive(start: string, end: string, ledger: boolean, cash?: number): Promise<Archive> {
  for (const date of [start, end]) {
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || new Date(date).toISOString().slice(0, 10) !== date) throw new Error("Use YYYY-MM-DD dates");
  }
  if (cash !== undefined && (ledger || !Number.isFinite(cash) || cash <= 0)) throw new Error("--cash must be positive and cannot be used with --ledger");
  const until = new Date(Date.parse(end) + 86_400_000).toISOString().slice(0, 10);
  const where = `r.started_at >= '${start}' and r.started_at < '${until}' and r.status in ('ok','partial')`;
  const runs = await sql<{ id: number; at: string; data: string; preflight: string; decisionAt: string; sale: number }>(
    `select r.id, s.ts as at, s.data, p.data preflight,
      exists(select 1 from events where run_id=r.id and type in ('risk.approved','risk.rejected')
        and json_extract(data,'$.action') in ('exit','trim')) sale,
      coalesce((select max(ts) from events where run_id=r.id and type in
      ('thesis.reviewed','thesis.passed','thesis.created','thesis.draft_failed','thesis.review_failed')),s.ts) decisionAt
     from runs r join events s on s.run_id=r.id and s.type='run.started'
     join events p on p.run_id=r.id and p.type='run.preflight' where ${where} order by s.ts`);
  if (!runs.length) throw new Error("No completed runs");
  const initial = JSON.parse(runs[0]!.preflight);
  if (cash === undefined && initial.cash !== initial.equity) throw new Error("Start from a flat account or use --cash for a new simulated portfolio.");
  const frames: Frame[] = runs.map((r) => {
    const { session, risk, ...slot } = JSON.parse(r.data);
    if (!session) throw new Error(`Missing session for run ${r.id}`);
    const { reason } = JSON.parse(r.preflight).gate;
    return { id: r.id, at: r.at, decisionAt: r.decisionAt, slot, session, risk, calls: [], enabled: reason !== "kill_switch" && reason !== "dry_run" };
  });
  const byId = new Map(frames.map((f) => [f.id, f]));
  const sales = new Set(runs.filter((r) => r.sale).map((r) => r.id));
  const symbols = new Set(["SPY"]);
  let cursor = 0;
  for (;;) {
    const page = await sql<{ id: number; run_id: number; symbol: string; purpose: Call["purpose"]; input: string; parsed: string | null; cost_usd: number | null }>(
      `select c.id,c.run_id,c.symbol,c.purpose,c.user_prompt input,c.parsed,c.cost_usd from llm_calls c join runs r on c.run_id=r.id
       where ${where} and c.id > ${cursor} and c.purpose in ('thesis.review','thesis.draft') order by c.id limit 150`);
    if (!page.length) break;
    for (const row of page) {
      cursor = row.id;
      const frame = byId.get(row.run_id)!;
      const { now, snapshot, market, news, company, thesis, portfolio } = JSON.parse(row.input);
      if (portfolio) frame.capacity ??= {
        openPositions: portfolio.openPositions, maxOpenPositions: portfolio.maxOpenPositions, saleProposed: sales.has(frame.id),
      };
      const input = { now, snapshot, market, news, company, thesis: thesis && {
        status: thesis.status, company: thesis.company, createdAt: thesis.createdAt, qty: thesis.qty, addsUsed: thesis.addsUsed, catalyst: thesis.catalyst,
      } };
      const existing = frame.calls.find((c) => c.symbol === row.symbol && c.purpose === row.purpose);
      const answer = row.parsed && JSON.parse(row.parsed);
      if (existing) {
        if (!existing.answer && answer) Object.assign(existing, { answer, id: row.id, costUsd: row.cost_usd });
      } else frame.calls.push({ id: row.id, costUsd: row.cost_usd, symbol: row.symbol, purpose: row.purpose, input, answer });
      symbols.add(row.symbol);
    }
  }
  const account = ledger ? await paperLedger(start, end, until) : undefined;
  for (const fill of account?.fills ?? []) symbols.add(fill.symbol);
  const names = [...symbols];
  const sectors = await sql<{ symbol: string; sector: string }>(
    `select symbol,sector from symbol_sectors where symbol in (${names.map((s) => "'" + s.replaceAll("'", "''") + "'").join(",")})`);
  const sessions = frames.map((f) => f.session);
  const last = sessions.at(-1)!.close;
  const minutes = await bars(names, "1Min", sessions[0]!.open, last, sessions);
  const daily = await bars(names, "1Day", new Date(Date.parse(start) - 400 * 86_400_000).toISOString(), last, sessions);
  const benchmark = await bars(["SPY"], "1Min", sessions[0]!.open, last, sessions, "all");
  return { version: 1, benchmark: benchmark.SPY, frames, cash: cash ?? initial.cash, sectors: Object.fromEntries(sectors.map((s) => [s.symbol, s.sector])), minutes, daily, ledger: account };
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { cash: { type: "string" }, ledger: { type: "boolean" } } });
  const [start, end, file] = positionals;
  if (!start || !end || !file || positionals.length !== 3) throw new Error("Usage: bun run replay:export START END FILE [--ledger | --cash USD]");
  const archive = await exportArchive(start, end, !!values.ledger, values.cash === undefined ? undefined : Number(values.cash));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(archive), { flag: "wx", mode: 0o600 });
  console.log(`Wrote ${archive.frames.length} runs and ${Object.keys(archive.minutes).length} symbols to ${file}`);
}
