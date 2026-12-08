import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { clock, day, pct } from "@/lib/format";
import type { Api } from "@/trpc";

type Point = Api["portfolio"]["overview"]["series"][number];
type Row = Point & { i: number };

const AXIS_TICK = { fontSize: 11, fill: "var(--muted-foreground)", fontFamily: "var(--font-mono)" };
const SERIES = [
  { key: "botPct", name: "Bot", color: "var(--series-bot)" },
  { key: "spyPct", name: "SPY", color: "var(--series-spy)" },
] as const;

/** A short stroke in the series colour. Names and values stay in text ink beside it. */
function LineKey({ color }: { color: string }) {
  return <span className="inline-block h-0.5 w-4 shrink-0 rounded-full align-middle" style={{ background: color }} aria-hidden />;
}

function Tip({ active, payload }: { active?: boolean; payload?: Array<{ payload: Row }> }) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return (
    <div className="glass rounded-lg px-3 py-2 text-xs">
      <div className="num mb-1.5 text-muted-foreground">
        {day(row.ts)} {clock(row.ts)}
      </div>
      {SERIES.map((s) => (
        <div key={s.key} className="flex items-center gap-2 py-0.5">
          <LineKey color={s.color} />
          <span className="num text-sm font-medium">{pct(row[s.key])}</span>
          <span className="text-muted-foreground">{s.name}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * Names each line at its right end. The line that ends higher is labelled above its end and the other below,
 * so the two labels never sit on top of each other.
 */
function endLabel(name: string, lastIndex: number, above: boolean) {
  return function EndLabel(props: { x?: number | string; y?: number | string; index?: number; value?: unknown }) {
    if (props.index !== lastIndex || typeof props.value !== "number") return null;
    const x = Number(props.x) + 8;
    const y = Number(props.y) + (above ? -5 : 13);
    return (
      <text x={x} y={y} fontSize={11} fontFamily="var(--font-mono)" fill="var(--foreground)">
        <tspan fontWeight={500}>{name}</tspan> {pct(props.value, 1)}
      </text>
    );
  };
}

/** The bot against simply holding SPY, both in percent since the bot's first run. Points are evenly spaced, so nights and weekends take no room. */
export function ReturnChart({ series }: { series: Point[] }) {
  const data: Row[] = series.map((p, i) => ({ ...p, i }));
  const last = data[data.length - 1]!;
  let lastSpy = data.length - 1;
  while (lastSpy > 0 && data[lastSpy]!.spyPct === null) lastSpy--;
  const botAbove = last.botPct >= (data[lastSpy]!.spyPct ?? Number.NEGATIVE_INFINITY);
  const dayStarts = data.filter((p, i) => i === 0 || day(p.ts) !== day(data[i - 1]!.ts)).map((p) => p.i);
  // At most six date labels, however long the history gets.
  const ticks = dayStarts.filter((_, n) => n % Math.ceil(dayStarts.length / 6) === 0);
  const closes = data.filter((p, i) => i === data.length - 1 || day(p.ts) !== day(data[i + 1]!.ts));

  return (
    <figure>
      <figcaption className="mb-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <LineKey color="var(--series-bot)" /> Bot
        </span>
        <span className="flex items-center gap-1.5">
          <LineKey color="var(--series-spy)" /> SPY, bought and held
        </span>
        <span>Percent change since {day(data[0]!.ts)}</span>
      </figcaption>
      <div className="h-72 w-full sm:h-80" role="img" aria-label={`Bot ${pct(last.botPct)} against SPY ${pct(data[lastSpy]!.spyPct)} since ${day(data[0]!.ts)}`}>
        <ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={{ width: 640, height: 280 }}>
          <LineChart data={data} margin={{ top: 16, right: 84, bottom: 0, left: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--border)" />
            <XAxis
              dataKey="i" type="number" domain={[0, Math.max(1, data.length - 1)]} ticks={ticks} tickFormatter={(i: number) => (data[i] ? day(data[i].ts) : "")}
              tickLine={false} axisLine={{ stroke: "var(--border)" }} tick={AXIS_TICK} tickMargin={6}
            />
            <YAxis width={52} tickFormatter={(v: number) => pct(v, 1)} tickLine={false} axisLine={false} tick={AXIS_TICK} domain={["auto", "auto"]} />
            <ReferenceLine y={0} stroke="var(--muted-foreground)" strokeWidth={1} />
            <Tooltip content={<Tip />} cursor={{ stroke: "var(--foreground)", strokeWidth: 1 }} isAnimationActive={false} />
            <Line
              dataKey="spyPct" stroke="var(--series-spy)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" dot={false} connectNulls isAnimationActive={false}
              activeDot={{ r: 4, stroke: "var(--card)", strokeWidth: 2 }} label={endLabel("SPY", lastSpy, !botAbove)}
            />
            <Line
              className="line-glow" dataKey="botPct" stroke="var(--series-bot)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" dot={false} isAnimationActive={false}
              activeDot={{ r: 4, stroke: "var(--card)", strokeWidth: 2 }} label={endLabel("Bot", data.length - 1, botAbove)}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <details className="mt-2">
        <summary className="cursor-pointer text-xs text-muted-foreground select-none hover:text-foreground">Daily closes as a table</summary>
        <table className="num mt-2 w-full max-w-sm text-xs">
          <thead>
            <tr className="border-b border-border text-left text-muted-foreground">
              <th className="py-1 font-medium">Day</th>
              <th className="py-1 text-right font-medium">Bot</th>
              <th className="py-1 text-right font-medium">SPY</th>
            </tr>
          </thead>
          <tbody>
            {closes.map((p) => (
              <tr key={p.ts} className="border-b border-border">
                <td className="py-1">{day(p.ts)}</td>
                <td className="py-1 text-right">{pct(p.botPct)}</td>
                <td className="py-1 text-right">{pct(p.spyPct)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
