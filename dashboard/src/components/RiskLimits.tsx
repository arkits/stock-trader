import { useState } from "react";
import { Pencil, RotateCcw } from "lucide-react";
import { Loading, Problem, Row, Section, Tag } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { trpc } from "@/trpc";

type Unit = "pct" | "count" | "ratio" | "seconds" | "minutes" | "days" | "multiple";

/** Display order and wording. `pct` fields are stored as fractions and edited as percents. */
const FIELDS = [
  { key: "maxPositionPct", label: "Largest position", unit: "pct", note: "of equity" },
  { key: "riskPerTradePct", label: "Risk per trade", unit: "pct", note: "of equity lost if the stop is hit" },
  { key: "minStopPct", label: "Closest stop", unit: "pct", note: "below entry" },
  { key: "maxStopPct", label: "Farthest stop", unit: "pct", note: "below entry" },
  { key: "maxOpenPositions", label: "Open positions", unit: "count", note: "at most" },
  { key: "maxInvestedPct", label: "Invested", unit: "pct", note: "of equity, at most" },
  { key: "maxEntriesPerDay", label: "New entries per day", unit: "count", note: "at most" },
  { key: "maxAdds", label: "Adds per thesis", unit: "count", note: "after the entry" },
  { key: "dailyLossLimitPct", label: "Daily loss limit", unit: "pct", note: "no new entries past this" },
  { key: "minConfidence", label: "Lowest confidence to enter", unit: "ratio", note: "0 to 1" },
  { key: "entryCutoffMinutes", label: "No entries in the last", unit: "minutes", note: "before the close" },
  { key: "cooldownTradingDays", label: "Cooldown after a stop or swap", unit: "days", note: "before re-entering" },
  { key: "watchTtlTradingDays", label: "Watch expires after", unit: "days", note: "if never entered" },
  { key: "entryLimitBufferPct", label: "Limit above last price", unit: "pct", note: "for entry orders" },
  { key: "maxEntryDropPct", label: "Block a buy if price fell", unit: "pct", note: "since the model decided" },
  { key: "maxPriceAgeSeconds", label: "Block a buy if price is older than", unit: "seconds", note: "thinly traded stocks" },
  { key: "minRewardRisk", label: "Lowest reward to risk", unit: "multiple", note: "target vs stop distance, for entries" },
  { key: "trailAtrMultiple", label: "Trailing stop", unit: "multiple", note: "ATRs under the highest close since entry" },
  { key: "breakevenAtR", label: "Stop to breakeven at", unit: "multiple", note: "times the initial risk in profit" },
  { key: "riskOffInvestedPct", label: "Invested when SPY < 200-day", unit: "pct", note: "of equity, at most" },
  { key: "maxSwapsPerDay", label: "Swaps per day", unit: "count", note: "sell the weakest holding for a better idea" },
  { key: "swapMinHoldDays", label: "Hold before swapping out", unit: "days", note: "at least" },
  { key: "swapMinConfidenceGain", label: "Swap needs confidence higher by", unit: "ratio", note: "0 to 1, new idea vs holding" },
  { key: "maxPositionsPerSector", label: "Positions per sector", unit: "count", note: "at most (Nasdaq sectors)" },
  { key: "maxSectorPct", label: "Invested in one sector", unit: "pct", note: "of equity, at most" },
] as const satisfies ReadonlyArray<{ key: string; label: string; unit: Unit; note: string }>;

type Key = (typeof FIELDS)[number]["key"];
type Values = Record<Key, number>;

/** Stored value → what the input shows. Percents are rounded to hide float noise (0.07 * 100 = 7.000000000000001). */
const toInput = (unit: Unit, v: number) => String(unit === "pct" ? +(v * 100).toPrecision(10) : v);
const fromInput = (unit: Unit, s: string) => (unit === "pct" ? +(Number(s) / 100).toPrecision(10) : Number(s));

function show(unit: Unit, v: number) {
  switch (unit) {
    case "pct": return `${toInput(unit, v)}%`;
    case "seconds": return `${v} s`;
    case "minutes": return `${v} min`;
    case "days": return `${v} trading day${v === 1 ? "" : "s"}`;
    case "multiple": return `${v}×`;
    default: return String(v);
  }
}

/** The risk limits: read-only rows, or a form that saves them to the bot's database. They apply from the next run. */
export function RiskLimits({ account = "main" }: { account?: string }) {
  const utils = trpc.useUtils();
  const risk = trpc.config.risk.useQuery({ account });
  const [draft, setDraft] = useState<Record<Key, string> | null>(null);
  const save = trpc.config.setRisk.useMutation({
    onSuccess: () => {
      setDraft(null);
      void utils.config.risk.invalidate();
    },
  });

  if (risk.isError) return <Problem title="Could not load the risk limits">{risk.error.message}</Problem>;
  if (!risk.data) return <Section title="Risk limits"><Loading /></Section>;
  const { values, defaults, overrides } = risk.data as { values: Values; defaults: Values; overrides: Partial<Values> };
  const changedCount = Object.keys(overrides).length;

  const startEditing = () => {
    save.reset();
    setDraft(Object.fromEntries(FIELDS.map((f) => [f.key, toInput(f.unit, values[f.key])])) as Record<Key, string>);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    // Every field is sent; the server drops the ones equal to their default, so those keep following the code.
    const next = Object.fromEntries(FIELDS.map((f) => [f.key, fromInput(f.unit, draft[f.key].trim())]));
    save.mutate({ account, overrides: next });
  };

  const aside = changedCount ? `${changedCount} changed from the defaults` : "code defaults";

  if (!draft) {
    return (
      <Section title="Risk limits" aside={aside}>
        <dl>
          {FIELDS.map((f) => (
            <Row key={f.key} k={f.label}>
              {show(f.unit, values[f.key])}
              {f.key in overrides && <span className="ml-2"><Tag tone="accent" title={`Default ${show(f.unit, defaults[f.key])}`}>changed</Tag></span>}
            </Row>
          ))}
        </dl>
        <div className="mt-3 flex items-center gap-3">
          <Button size="sm" variant="outline" onClick={startEditing}>
            <Pencil className="size-3.5" aria-hidden /> Edit limits
          </Button>
          <span className="text-xs text-muted-foreground">Enforced in code. Changes apply from the next run.</span>
        </div>
      </Section>
    );
  }

  return (
    <Section title="Risk limits" aside="editing">
      <form onSubmit={submit} className="space-y-2.5">
        {FIELDS.map((f) => {
          const id = `risk-${f.key}`;
          const differs = fromInput(f.unit, draft[f.key]) !== defaults[f.key];
          return (
            <div key={f.key} className="grid grid-cols-[1fr_7.5rem] items-center gap-x-3 gap-y-0.5">
              <label htmlFor={id} className="text-muted-foreground">
                {f.label}
                <span className="block text-xs text-faint">
                  {f.note} · default {show(f.unit, defaults[f.key])}
                  {differs && (
                    <button
                      type="button"
                      className="ml-2 inline-flex items-center gap-0.5 text-[#ffb27a] hover:underline"
                      onClick={() => setDraft({ ...draft, [f.key]: toInput(f.unit, defaults[f.key]) })}
                    >
                      <RotateCcw className="size-3" aria-hidden /> reset
                    </button>
                  )}
                </span>
              </label>
              <div className="relative">
                <Input
                  id={id}
                  inputMode="decimal"
                  value={draft[f.key]}
                  onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
                  className={`num text-right ${f.unit === "pct" ? "pr-7" : ""}`}
                  aria-invalid={draft[f.key].trim() === "" || !Number.isFinite(Number(draft[f.key]))}
                />
                {f.unit === "pct" && <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted-foreground">%</span>}
              </div>
            </div>
          );
        })}
        {save.isError && <p className="text-[13px] text-loss">Not saved: {save.error.message}</p>}
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <Button type="submit" size="sm" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save limits"}</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)} disabled={save.isPending}>Cancel</Button>
          <span className="text-xs text-muted-foreground">Applies from the next run; a run in progress keeps the limits it started with.</span>
        </div>
      </form>
    </Section>
  );
}
