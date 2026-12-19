import { Suspense, lazy, useState } from "react";
import { AccountTabs } from "@/components/AccountTabs";
import { EventList } from "@/components/EventList";
import { Link } from "@/lib/nav";
import { Board, Delta, Empty, Figure, Loading, PageHeader, Problem, Row, RunStatusTag, Section } from "@/components/bits";
import { KillSwitch } from "@/components/KillSwitch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { dateTime, day, price, relative, shares, usd } from "@/lib/format";
import { trpc } from "@/trpc";

// The chart library is most of the dashboard's weight; it loads only on the page that draws it.
const ReturnChart = lazy(() => import("@/components/ReturnChart").then((m) => ({ default: m.ReturnChart })));

/** Where the bot is: last and next run, the market, the model, and the kill switch. */
function SystemPanel() {
  const status = trpc.status.get.useQuery(undefined, { refetchInterval: 10_000 });
  const s = status.data;
  return (
    <Section title="System" className="lg:mb-0">
      {!s ? (
        status.isError ? <Problem title="The server did not answer">{status.error.message}</Problem> : <Loading />
      ) : (
        <>
          <dl>
            <Row k="Last run">
              {s.lastRun ? (
                <Link to={`/runs/${s.lastRun.id}`} className="inline-flex items-center gap-2 hover:text-glow">
                  <RunStatusTag status={s.lastRun.status} /> {relative(s.lastRun.startedAt ?? s.lastRun.scheduledFor)}
                </Link>
              ) : (
                "none yet"
              )}
            </Row>
            <Row k="Next run">{s.nextSlot ? `${s.nextSlot.kind} ${relative(s.nextSlot.scheduledFor)}` : "none left today"}</Row>
            <Row k="Market">{s.marketOpen === null ? "unknown" : s.marketOpen ? <span className="text-gain">open</span> : "closed"}</Row>
            <Row k="Orders">{s.dryRun ? <span className="text-warn">dry run</span> : "sent to paper"}</Row>
            <Row k="Models">
              <span className="block">{s.models?.cheap}</span>
              <span className="block text-muted-foreground">{s.models?.strong}</span>
            </Row>
          </dl>
          <div className="mt-3 border-t border-border pt-3">
            <div className="mb-2 text-xs text-muted-foreground">Kill switch</div>
            <KillSwitch />
          </div>
        </>
      )}
    </Section>
  );
}

/** A following account: whether it may trade, how much it may use, and what it did last. */
function MirrorPanel({ account }: { account: string }) {
  const status = trpc.status.get.useQuery(undefined, { refetchInterval: 10_000 });
  const m = status.data?.mirrors.find((x) => x.id === account);
  return (
    <Section title={`Account: ${account}`} className="lg:mb-0">
      {!m ? <Loading /> : (
        <>
          <dl>
            <Row k="Money">{m.realMoney ? <span className="text-warn">real</span> : "paper"}</Row>
            <Row k="Mode">{m.mode === "on" ? "on" : <span className="text-warn">dry run</span>}</Row>
            <Row k="Allocation">{usd(m.allocationUsd)}</Row>
            <Row k="Last run">{m.failing ? <span className="text-loss">failed</span> : "ok"}</Row>
          </dl>
          <div className="mt-3 border-t border-border pt-3">
            <div className="mb-2 text-xs text-muted-foreground">{m.mode === "on" ? "Kill switch for this account" : "Sends no orders in dry run"}</div>
            {m.mode === "on" && <KillSwitch id={`kill-switch-${account}`} account={account} />}
          </div>
        </>
      )}
    </Section>
  );
}

function MirrorActivity({ account }: { account: string }) {
  const log = trpc.log.events.useQuery({ account, limit: 30 }, { refetchInterval: 30_000 });
  return (
    <Section title="Latest activity in this account">
      {log.isError ? <Problem title="Could not load the activity">{log.error.message}</Problem>
        : !log.data ? <Loading />
        : log.data.items.length ? <EventList events={log.data.items} showRun showDate /> : <Empty>Nothing yet.</Empty>}
    </Section>
  );
}

export function Overview() {
  const [account, setAccount] = useState("main");
  const isMain = account === "main";
  const overview = trpc.portfolio.overview.useQuery({ account }, { refetchInterval: 30_000 });
  const o = overview.data;
  const last = o?.series[o.series.length - 1];
  const lastSpy = o ? [...o.series].reverse().find((p) => p.spyPct !== null) : undefined;
  const today = o?.account && o.account.lastEquity > 0 ? (o.account.equity / o.account.lastEquity - 1) * 100 : null;
  const edge = last && lastSpy?.spyPct != null ? last.botPct - lastSpy.spyPct : null;

  return (
    <>
      <PageHeader kicker={`${isMain ? "Paper account" : `Account: ${account}`}${o?.benchmarkStart ? ` · since ${day(o.benchmarkStart)}` : ""}`} title={<>The bot <span className="text-muted-foreground">vs</span> <span className="ember-text">holding SPY</span></>}>
        <AccountTabs value={account} onChange={setAccount} />
      </PageHeader>
      {overview.isError && <Problem title="Could not load the portfolio">{overview.error.message}</Problem>}
      {o?.brokerError && <Problem title="Alpaca did not answer, so the account and positions are missing">{o.brokerError}</Problem>}
      {!o && overview.isLoading && <Loading />}
      {o && (
        <>
          <Board className="grid-cols-2 md:grid-cols-4">
            <Figure label="Bot return" hint={edge === null ? "since the first run" : `${edge >= 0 ? "ahead of" : "behind"} SPY by ${Math.abs(edge).toFixed(2)} pts`}>
              <Delta value={last?.botPct} className="text-[28px]" />
            </Figure>
            <Figure label="SPY, held" hint="same period">
              <Delta value={lastSpy?.spyPct} className="text-[28px]" />
            </Figure>
            <Figure label="Today" hint="against yesterday's close">
              <Delta value={today} />
            </Figure>
            <Figure label="Equity" hint={o.account ? `${usd(o.account.cash)} cash` : undefined}>
              {usd(o.account?.equity)}
            </Figure>
          </Board>

          <div className="grid gap-x-4 lg:mb-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
            <Section title="Return since the first run" aside={last ? `updated ${dateTime(last.ts)}` : undefined} className="lg:mb-0">
              {o.series.length > 1 ? (
                <Suspense fallback={<div className="h-80" />}>
                  <ReturnChart series={o.series} />
                </Suspense>
              ) : (
                <Empty>The chart starts once the bot has completed two runs.</Empty>
              )}
            </Section>
            {isMain ? <SystemPanel /> : <MirrorPanel account={account} />}
          </div>

          <Section title="Positions" aside={`${o.positions.length} held`} flush>
            {o.positions.length === 0 ? (
              <Empty>{o.brokerError ? "Unavailable while the broker is unreachable." : "Nothing is held right now."}</Empty>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="pl-4">Symbol</TableHead>
                    <TableHead className="hidden md:table-cell">Thesis</TableHead>
                    <TableHead className="text-right">Shares</TableHead>
                    <TableHead className="text-right">Last</TableHead>
                    <TableHead className="text-right">P/L</TableHead>
                    <TableHead className="hidden text-right sm:table-cell">Stop</TableHead>
                    <TableHead className="hidden pr-4 text-right sm:table-cell">Target</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {o.positions.map((p) => (
                    <TableRow key={p.symbol}>
                      <TableCell className="pl-4">
                        {p.thesis ? (
                          <Link to={`/theses/${p.thesis.id}`} className="num text-[15px] font-semibold hover:text-glow">{p.symbol}</Link>
                        ) : (
                          <span className="num text-[15px] font-semibold">{p.symbol}</span>
                        )}
                        <div className="num text-xs text-faint">avg {price(p.avgEntryPrice)}</div>
                      </TableCell>
                      <TableCell className="hidden max-w-xl md:table-cell">
                        <p className="line-clamp-2 text-[13px] text-foreground/80">
                          {p.thesis
                            ? p.thesis.rationale
                            : p.qty < 1
                              ? "A fractional leftover. The bot does not manage it."
                              : "No thesis yet. The next run that can trade adopts it and gives it a stop."}
                        </p>
                      </TableCell>
                      <TableCell className="num text-right">{shares(p.qty)}</TableCell>
                      <TableCell className="num text-right">{price(p.currentPrice)}</TableCell>
                      <TableCell className="text-right"><Delta value={p.unrealizedPlPct} /></TableCell>
                      <TableCell className="num hidden text-right text-loss/90 sm:table-cell">{price(p.thesis?.stopPrice)}</TableCell>
                      <TableCell className="num hidden pr-4 text-right text-gain/90 sm:table-cell">{price(p.thesis?.targetPrice)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Section>
          {!isMain && <MirrorActivity account={account} />}
        </>
      )}
    </>
  );
}
