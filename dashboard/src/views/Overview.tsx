import { Link } from "react-router-dom";
import { Delta, Empty, Figure, Loading, PageHeader, Problem, RunStatusTag, Section } from "@/components/bits";
import { KillSwitch } from "@/components/KillSwitch";
import { dateTime, day, price, relative, shares, usd } from "@/lib/format";
import { Suspense, lazy } from "react";

// The chart library is most of the dashboard's weight; it loads only on the page that draws it.
const ReturnChart = lazy(() => import("@/components/ReturnChart").then((m) => ({ default: m.ReturnChart })));
import { trpc } from "@/trpc";

function StatusStrip() {
  const status = trpc.status.get.useQuery(undefined, { refetchInterval: 10_000 });
  const s = status.data;
  if (!s) return status.isError ? <Problem title="The server did not answer">{status.error.message}</Problem> : <Loading />;
  const cell = "min-w-0 border-l border-border pl-3 first:border-l-0 first:pl-0";
  return (
    <div className="rise mb-8 grid grid-cols-2 gap-x-3 gap-y-4 border-y border-rule py-3 md:grid-cols-5">
      <div className={cell}>
        <div className="label">Last run</div>
        {s.lastRun ? (
          <Link to={`/runs/${s.lastRun.id}`} className="mt-1 flex flex-wrap items-center gap-1.5 hover:underline">
            <RunStatusTag status={s.lastRun.status} />
            <span className="num text-xs">{relative(s.lastRun.startedAt ?? s.lastRun.scheduledFor)}</span>
          </Link>
        ) : (
          <div className="mt-1 text-muted-foreground">none yet</div>
        )}
      </div>
      <div className={`${cell} max-md:border-l-0 max-md:pl-0 max-md:[&:nth-child(even)]:border-l max-md:[&:nth-child(even)]:pl-3`}>
        <div className="label">Next run</div>
        <div className="num mt-1 text-xs">{s.nextSlot ? `${s.nextSlot.kind} ${relative(s.nextSlot.scheduledFor)}` : "none left today"}</div>
      </div>
      <div className={`${cell} max-md:border-l-0 max-md:pl-0`}>
        <div className="label">Market</div>
        <div className="mt-1">{s.marketOpen === null ? "unknown (broker unreachable)" : s.marketOpen ? "Open" : "Closed"}</div>
      </div>
      <div className={`${cell}`}>
        <div className="label">Model</div>
        <div className="num mt-1 truncate text-xs" title={`${s.provider}: ${s.models?.cheap} / ${s.models?.strong}`}>
          {s.provider}
          <span className="block truncate text-muted-foreground">{s.models?.strong}</span>
        </div>
      </div>
      <div className={`${cell} col-span-2 max-md:border-l-0 max-md:pl-0 md:col-span-1`}>
        <div className="label mb-1">Kill switch</div>
        <KillSwitch />
      </div>
    </div>
  );
}

export function Overview() {
  const overview = trpc.portfolio.overview.useQuery(undefined, { refetchInterval: 30_000 });
  const o = overview.data;
  const last = o?.series[o.series.length - 1];
  const lastSpy = o ? [...o.series].reverse().find((p) => p.spyPct !== null) : undefined;
  const today = o?.account && o.account.lastEquity > 0 ? (o.account.equity / o.account.lastEquity - 1) * 100 : null;
  const edge = last && lastSpy?.spyPct != null ? last.botPct - lastSpy.spyPct : null;

  return (
    <>
      <PageHeader kicker={o?.benchmarkStart ? `Since ${day(o.benchmarkStart)}` : "Paper account"} title="The bot against holding SPY" />
      <StatusStrip />
      {overview.isError && <Problem title="Could not load the portfolio">{overview.error.message}</Problem>}
      {o?.brokerError && <Problem title="Alpaca did not answer, so the account and positions are missing">{o.brokerError}</Problem>}
      {!o && overview.isLoading && <Loading />}
      {o && (
        <>
          <div className="rise mb-8 grid grid-cols-2 gap-x-6 gap-y-5 md:grid-cols-4">
            <Figure label="Bot" hint={edge === null ? undefined : `${edge >= 0 ? "ahead of" : "behind"} SPY by ${Math.abs(edge).toFixed(2)} pts`}>
              <Delta value={last?.botPct} className="text-[1.75rem]" />
            </Figure>
            <Figure label="SPY, held" hint="same period">
              <Delta value={lastSpy?.spyPct} className="text-[1.75rem]" />
            </Figure>
            <Figure label="Today" hint="against yesterday's close">
              <Delta value={today} />
            </Figure>
            <Figure label="Equity" hint={o.account ? `${usd(o.account.cash)} cash` : undefined}>
              {usd(o.account?.equity)}
            </Figure>
          </div>

          <Section title="Return" aside={last ? `updated ${dateTime(last.ts)}` : undefined}>
            <div className="border bg-card p-3 sm:p-4">
              {o.series.length > 1 ? <Suspense fallback={<div className="h-72 sm:h-80" />}><ReturnChart series={o.series} /></Suspense> : <Empty>The chart starts once the bot has completed two runs.</Empty>}
            </div>
          </Section>

          <Section title="Positions" aside={`${o.positions.length} held`}>
            {o.positions.length === 0 ? (
              <Empty>{o.brokerError ? "Unavailable while the broker is unreachable." : "Nothing is held right now."}</Empty>
            ) : (
              <ul className="border-t border-border">
                {o.positions.map((p) => (
                  <li key={p.symbol} className="grid gap-x-6 gap-y-1 border-b border-border py-3 md:grid-cols-[9rem_1fr_auto]">
                    <div className="flex items-baseline justify-between gap-3 md:block">
                      <div className="font-serif text-2xl leading-none font-medium">
                        {p.thesis ? (
                          <Link to={`/theses/${p.thesis.id}`} className="underline decoration-dotted decoration-1 underline-offset-4 hover:decoration-solid">
                            {p.symbol}
                          </Link>
                        ) : (
                          p.symbol
                        )}
                      </div>
                      <div className="num mt-1 text-xs text-muted-foreground">
                        {shares(p.qty)} @ {price(p.avgEntryPrice)}
                      </div>
                    </div>
                    <p className="prose-serif min-w-0 text-[15px] text-pretty">
                      {p.thesis ? (
                        p.thesis.rationale
                      ) : (
                        <span className="text-muted-foreground italic">
                          {p.qty < 1 ? "A fractional leftover. The bot does not manage it." : "No thesis on file yet. The next run that can trade adopts it and gives it a stop."}
                        </span>
                      )}
                    </p>
                    <dl className="num flex flex-wrap items-baseline gap-x-5 gap-y-1 text-xs md:flex-col md:items-end md:gap-y-0.5">
                      <div className="flex gap-2">
                        <dt className="text-muted-foreground">last</dt>
                        <dd>
                          {price(p.currentPrice)} <Delta value={p.unrealizedPlPct} />
                        </dd>
                      </div>
                      <div className="flex gap-2">
                        <dt className="text-muted-foreground">target</dt>
                        <dd>{price(p.thesis?.targetPrice)}</dd>
                      </div>
                      <div className="flex gap-2">
                        <dt className="text-muted-foreground">stop</dt>
                        <dd>{price(p.thesis?.stopPrice)}</dd>
                      </div>
                    </dl>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </>
      )}
    </>
  );
}
