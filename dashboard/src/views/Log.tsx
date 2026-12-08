import { useDeferredValue, useMemo, useState } from "react";
import { Empty, Loading, PageHeader, Problem, Section } from "@/components/bits";
import { EventList } from "@/components/EventList";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { count } from "@/lib/format";
import { cn } from "@/lib/utils";
import { trpc } from "@/trpc";

const RANGES = [
  { key: "today", label: "Today", days: 0 },
  { key: "7d", label: "7 days", days: 7 },
  { key: "30d", label: "30 days", days: 30 },
  { key: "all", label: "All time", days: null },
] as const;
type RangeKey = (typeof RANGES)[number]["key"];
type Level = "info" | "warn" | "error";
const ALL = "all";

/** The start of the range in UTC, from the viewer's local midnight. */
function rangeStart(key: RangeKey): string | undefined {
  const range = RANGES.find((r) => r.key === key)!;
  if (range.days === null) return undefined;
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - range.days);
  return start.toISOString();
}

export function Log() {
  const [range, setRange] = useState<RangeKey>("7d");
  const [type, setType] = useState(ALL);
  const [level, setLevel] = useState<Level | typeof ALL>(ALL);
  const [symbolText, setSymbolText] = useState("");
  const symbol = useDeferredValue(symbolText.trim().toUpperCase());
  const from = useMemo(() => rangeStart(range), [range]);

  const types = trpc.log.eventTypes.useQuery();
  const totals = trpc.log.llmTotals.useQuery({ from });
  const events = trpc.log.events.useInfiniteQuery(
    { limit: 100, from, type: type === ALL ? undefined : type, level: level === ALL ? undefined : level, symbol: symbol || undefined },
    { getNextPageParam: (last) => last.nextCursor ?? undefined, placeholderData: (previous) => previous }
  );
  const items = events.data?.pages.flatMap((p) => p.items) ?? [];
  const sum = (totals.data ?? []).reduce(
    (a, t) => ({ calls: a.calls + t.calls, failures: a.failures + t.failures, inputTokens: a.inputTokens + t.inputTokens, outputTokens: a.outputTokens + t.outputTokens, costUsd: a.costUsd + t.costUsd }),
    { calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
  );
  const head = "h-9 px-2 first:pl-0";

  return (
    <>
      <PageHeader kicker="Everything the bot did, and what it cost" title="Log" />

      {/* One row of filters; everything below it shows the same slice. */}
      <div className="rise glass mb-4 flex flex-wrap items-end gap-x-4 gap-y-3 rounded-xl px-4 py-3">
        <div>
          <div className="label mb-1">Period</div>
          <div className="flex gap-0.5 rounded-lg border border-border bg-black/30 p-0.5" role="group" aria-label="Period">
            {RANGES.map((r) => (
              <button
                key={r.key}
                type="button"
                aria-pressed={range === r.key}
                onClick={() => setRange(r.key)}
                className={cn("h-7 rounded-md px-2.5 text-[13px] whitespace-nowrap transition-all", range === r.key ? "bg-white/[0.1] text-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.08)]" : "text-muted-foreground hover:text-foreground")}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>
        <div className="min-w-0">
          <label htmlFor="log-type" className="label mb-1 block">Event type</label>
          <Select value={type} onValueChange={setType}>
            <SelectTrigger id="log-type" className="num w-52 max-w-full rounded-lg text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All types</SelectItem>
              {(types.data ?? []).map((t) => (
                <SelectItem key={t} value={t} className="num text-xs">{t}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div>
          <label htmlFor="log-level" className="label mb-1 block">Level</label>
          <Select value={level} onValueChange={(v) => setLevel(v as Level | typeof ALL)}>
            <SelectTrigger id="log-level" className="w-32 rounded-lg">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All levels</SelectItem>
              <SelectItem value="warn">Warnings</SelectItem>
              <SelectItem value="error">Errors</SelectItem>
              <SelectItem value="info">Info</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div>
          <label htmlFor="log-symbol" className="label mb-1 block">Symbol</label>
          <Input id="log-symbol" value={symbolText} onChange={(e) => setSymbolText(e.target.value)} placeholder="any" autoCapitalize="characters" spellCheck={false} className="num w-28 rounded-lg uppercase placeholder:normal-case" />
        </div>
      </div>

      <Section title="Model usage" aside={`${count(sum.calls)} calls · $${sum.costUsd.toFixed(2)}`}>
        {totals.isError && <Problem title="Could not load model totals">{totals.error.message}</Problem>}
        {totals.data && totals.data.length === 0 && <Empty>No model call in this period.</Empty>}
        {totals.data && totals.data.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className={head}>Model</TableHead>
                <TableHead className={`${head} text-right`}>Calls</TableHead>
                <TableHead className={`${head} hidden text-right sm:table-cell`}>Failed</TableHead>
                <TableHead className={`${head} hidden text-right sm:table-cell`}>Tokens in</TableHead>
                <TableHead className={`${head} hidden text-right sm:table-cell`}>Tokens out</TableHead>
                <TableHead className={`${head} text-right`}>Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {totals.data.map((t) => (
                <TableRow key={`${t.provider}/${t.model}`}>
                  <TableCell className="num px-2 py-2 pl-0 text-xs">
                    {t.model}
                    <span className="block text-muted-foreground">{t.provider}</span>
                  </TableCell>
                  <TableCell className="num px-2 py-2 text-right">{count(t.calls)}</TableCell>
                  <TableCell className={cn("num hidden px-2 py-2 text-right sm:table-cell", t.failures > 0 && "text-warn")}>{count(t.failures)}</TableCell>
                  <TableCell className="num hidden px-2 py-2 text-right sm:table-cell">{count(t.inputTokens)}</TableCell>
                  <TableCell className="num hidden px-2 py-2 text-right sm:table-cell">{count(t.outputTokens)}</TableCell>
                  <TableCell className="num px-2 py-2 text-right">${t.costUsd.toFixed(2)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <p className="mt-2 text-xs text-muted-foreground">On a Claude subscription the cost is what the same calls would have cost on the API; nothing is billed per call.</p>
      </Section>

      <Section title="Events" aside={events.data ? `${count(items.length)}${events.hasNextPage ? "+" : ""} shown · newest first` : undefined}>
        {events.isError && <Problem title="Could not load events">{events.error.message}</Problem>}
        {events.isLoading && <Loading />}
        {events.data && items.length === 0 && <Empty>No event matches these filters.</Empty>}
        {items.length > 0 && (
          <div className={cn("transition-opacity", events.isPlaceholderData && "opacity-50")}>
            <EventList events={items} showRun showDate />
          </div>
        )}
        {events.hasNextPage && (
          <Button variant="outline" size="sm" className="mt-4" disabled={events.isFetchingNextPage} onClick={() => events.fetchNextPage()}>
            {events.isFetchingNextPage ? "Loading…" : "Older events"}
          </Button>
        )}
      </Section>
    </>
  );
}
