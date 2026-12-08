import { useNavigate } from "react-router-dom";
import { Play } from "lucide-react";
import { Loading, PageHeader, Problem, Row, Section, Tag } from "@/components/bits";
import { KillSwitch } from "@/components/KillSwitch";
import { Button } from "@/components/ui/button";
import { bytes } from "@/lib/format";
import { trpc } from "@/trpc";

const asPct = (fraction: number) => `${+(fraction * 100).toFixed(2)}%`;

export function Settings() {
  const navigate = useNavigate();
  const utils = trpc.useUtils();
  const config = trpc.config.get.useQuery();
  const status = trpc.status.get.useQuery(undefined, { refetchInterval: 10_000 });
  const runNow = trpc.status.runNow.useMutation({
    onSuccess: ({ runId }) => {
      void utils.status.get.invalidate();
      navigate(`/runs/${runId}`);
    },
  });
  const c = config.data;
  const s = status.data;

  return (
    <>
      <PageHeader kicker="Read from the environment at start-up" title="Settings" />
      {config.isError && <Problem title="Could not load the configuration">{config.error.message}</Problem>}

      <Section title="Controls">
        <div className="grid gap-6 md:grid-cols-2">
          <div>
            <KillSwitch id="settings-kill-switch" />
            <p className="mt-2 max-w-prose text-muted-foreground">
              Off, the bot keeps running and logging what it would do, but sends no order of any kind, including stops. Positions already held keep the stops they have at the broker.
            </p>
          </div>
          <div>
            <Button onClick={() => runNow.mutate()} disabled={runNow.isPending || s?.running}>
              <Play className="size-4" aria-hidden /> {s?.running ? "A run is in progress" : runNow.isPending ? "Starting…" : "Run now"}
            </Button>
            <p className="mt-2 max-w-prose text-muted-foreground">
              Starts one run of the whole pipeline. It can trade only while the market is open{s?.dryRun ? ", and dry run is on, so this one sends no orders" : ""}.
            </p>
            {runNow.isError && <p className="mt-2 text-loss">Could not start a run: {runNow.error.message}</p>}
          </div>
        </div>
      </Section>

      {!c && config.isLoading && <Loading />}
      {c && (
        <div className="grid gap-x-12 md:grid-cols-2">
          <Section title="Runtime">
            <dl>
              <Row k="Broker">{c.alpaca.baseUrl.replace("https://", "")}</Row>
              <Row k="Orders">{c.dryRun ? <Tag tone="warn">dry run</Tag> : <Tag tone="gain">sent to paper</Tag>}</Row>
              <Row k="Run every">{c.loopIntervalMinutes} min</Row>
              <Row k="Database size">{s ? bytes(s.dbSizeBytes) : "–"}</Row>
              <Row k="Data directory">{c.dataDir}</Row>
              <Row k="Alerts">{c.gotify.configured ? c.gotify.url : "not configured"}</Row>
              <Row k="Dashboard password">{c.dashboardPasswordSet ? "set" : "not set"}</Row>
            </dl>
          </Section>
          <Section title="Models">
            <dl>
              <Row k="Provider">{c.llm.provider}</Row>
              <Row k="Fallback">{c.llm.fallbackProvider ?? "none"}</Row>
              {(["claude-sdk", "openrouter"] as const).map((p) => {
                const models = c.llm.models[p];
                return models ? (
                  <div key={p}>
                    <Row k={`${p} · cheap`}>{models.cheap}</Row>
                    <Row k={`${p} · strong`}>{models.strong}</Row>
                  </div>
                ) : null;
              })}
            </dl>
          </Section>
          <Section title="Risk limits" aside="enforced in code">
            <dl>
              <Row k="Largest position">{asPct(c.risk.maxPositionPct)} of equity</Row>
              <Row k="Risk per trade">{asPct(c.risk.riskPerTradePct)} of equity</Row>
              <Row k="Stop distance">{asPct(c.risk.minStopPct)} to {asPct(c.risk.maxStopPct)}</Row>
              <Row k="Open positions">at most {c.risk.maxOpenPositions}</Row>
              <Row k="Invested">at most {asPct(c.risk.maxInvestedPct)}</Row>
              <Row k="New entries per day">{c.risk.maxEntriesPerDay}</Row>
              <Row k="Daily loss limit">{asPct(c.risk.dailyLossLimitPct)}</Row>
              <Row k="Lowest confidence to enter">{c.risk.minConfidence}</Row>
              <Row k="No entries in the last">{c.risk.entryCutoffMinutes} min</Row>
              <Row k="Cooldown after a stop">{c.risk.cooldownTradingDays} trading day</Row>
              <Row k="Watch expires after">{c.risk.watchTtlTradingDays} trading days</Row>
              <Row k="Limit above last price">{asPct(c.risk.entryLimitBufferPct)}</Row>
            </dl>
          </Section>
          <Section title="Discovery">
            <dl>
              <Row k="Lowest price">${c.discovery.minPrice}</Row>
              <Row k="Lowest daily dollar volume">${(c.discovery.minAvgDollarVolume / 1e6).toFixed(0)}M</Row>
              <Row k="Triaged per run">up to {c.discovery.maxTriageCandidates}</Row>
              <Row k="Drafts per run">up to {c.discovery.maxDraftsPerRun}</Row>
              <Row k="Watch list">up to {c.discovery.maxWatching}</Row>
              <Row k="Never traded">{c.discovery.excludeSymbols.length ? c.discovery.excludeSymbols.join(", ") : "none"}</Row>
            </dl>
          </Section>
        </div>
      )}
    </>
  );
}
