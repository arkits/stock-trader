import { useMemo, useState, type CSSProperties } from "react";
import { ChevronRight } from "lucide-react";
import { clock } from "@/lib/format";
import { Link } from "@/lib/nav";
import { cn } from "@/lib/utils";
import type { Api } from "@/trpc";
import { CallLink } from "./LlmCall";

type Event = Api["runs"]["get"]["events"][number];

/*
 * A run as a trace. The strip on top is the run's whole duration with one band per pipeline
 * stage, so a 20-second wait on the model shows as 20 seconds. Below it each stage is a stretch
 * of a single rail, its events hung off it with their time since the run began.
 */

type StageKey = "start" | "reconcile" | "news" | "discovery" | "decide" | "risk" | "execute" | "wrap";

const STAGES: Record<StageKey, { label: string; color: string; about: string }> = {
  start: { label: "Start", color: "#a5a5b3", about: "account, market and the order gate" },
  reconcile: { label: "Reconcile", color: "#8ab4ff", about: "the broker's positions and orders against the bot's" },
  news: { label: "News", color: "#5fd4e6", about: "headlines fetched since the last run" },
  discovery: { label: "Discovery", color: "#b69cff", about: "screening and triage of new names" },
  decide: { label: "Decide", color: "#ff8a3d", about: "theses reviewed, drafted or passed" },
  risk: { label: "Risk", color: "#f5c84b", about: "sizing and limits on what the model proposed" },
  execute: { label: "Execute", color: "#34d987", about: "orders and stops at the broker" },
  wrap: { label: "Wrap-up", color: "#ff6b9a", about: "summary, lessons and the run's result" },
};

/** Which stage an event type belongs to. Types that happen in several stages (a closed thesis, an alert) stay with the stage they occur in. */
function stageOf(type: string): StageKey | null {
  if (type === "run.started" || type === "run.preflight") return "start";
  if (type.startsWith("reconcile.") || type === "thesis.adopted") return "reconcile";
  if (type.startsWith("news.")) return "news";
  if (type.startsWith("discovery.") || type.startsWith("triage.")) return "discovery";
  if (/^thesis\.(reviewed|review_failed|created|create_failed|draft_failed|passed|revision_ignored|expired)$/.test(type) || type.startsWith("intent.")) return "decide";
  if (type.startsWith("risk.")) return "risk";
  if (type.startsWith("order.") || type.startsWith("stop.") || type === "thesis.entered") return "execute";
  if (type === "summary.daily" || type === "thesis.postmortem" || type === "postmortem.failed" || type === "run.finished" || type === "run.failed") return "wrap";
  return null;
}

/** Events that end a model call: a long quiet gap before one of these was the model thinking. */
const MODEL_ANSWER = /^(triage\.(result|failed)|thesis\.(reviewed|review_failed|created|create_failed|draft_failed|passed|postmortem)|postmortem\.failed)$/;

type Group = { key: StageKey; index: number; events: Event[]; start: number; end: number };

const ms = (iso: string) => new Date(iso).getTime();

function elapsed(t: number): string {
  if (t < 1000) return `+${Math.max(0, Math.round(t))}ms`;
  if (t < 60_000) return `+${(t / 1000).toFixed(t < 10_000 ? 2 : 1)}s`;
  const m = Math.floor(t / 60_000);
  return `+${m}m${String(Math.round((t % 60_000) / 1000)).padStart(2, "0")}s`;
}

function span(t: number): string {
  if (t < 1000) return `${Math.round(t)}ms`;
  if (t < 60_000) return `${(t / 1000).toFixed(1)}s`;
  return `${Math.floor(t / 60_000)}m ${Math.round((t % 60_000) / 1000)}s`;
}

export function RunTimeline({ events, startedAt, finishedAt, running }: { events: Event[]; startedAt: string | null; finishedAt: string | null; running: boolean }) {
  const [hover, setHover] = useState<number | null>(null);

  const { t0, total, groups } = useMemo(() => {
    const first = events.length ? ms(events[0]!.ts) : Date.now();
    const t0 = startedAt ? Math.min(ms(startedAt), first) : first;
    const last = events.length ? ms(events[events.length - 1]!.ts) : t0;
    const end = running ? Math.max(Date.now(), last) : finishedAt ? Math.max(ms(finishedAt), last) : last;
    const groups: Group[] = [];
    for (const e of events) {
      const t = ms(e.ts);
      const prev = groups[groups.length - 1];
      const key = stageOf(e.type) ?? prev?.key ?? "start";
      if (prev && prev.key === key) {
        prev.events.push(e);
        prev.end = t;
      } else {
        groups.push({ key, index: groups.length, events: [e], start: prev ? Math.min(prev.end, t) : t0, end: t });
      }
    }
    // A stage runs from where the previous one ended until its own last event, so the bands tile the strip.
    // Time after the last event (the run closing out, or still going) stays unbanded rather than
    // being charged to whichever stage happened to log last.
    for (let i = 1; i < groups.length; i++) groups[i]!.start = groups[i - 1]!.end;
    return { t0, total: Math.max(end - t0, 1), groups };
  }, [events, startedAt, finishedAt, running]);

  const at = (iso: string) => ms(iso) - t0;
  const pos = (t: number) => `${Math.min(100, Math.max(0, (t / total) * 100))}%`;
  const gapFloor = Math.max(1500, total * 0.08);
  const jump = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "center" });

  return (
    <div>
      <TraceStrip groups={groups} events={events} total={total} at={at} pos={pos} hover={hover} setHover={setHover} jump={jump} running={running} />

      <ol className="relative mt-5 [--rail:1.5rem] [--time:4rem] sm:[--time:4.75rem]">
        {groups.map((g, gi) => {
          const stage = STAGES[g.key];
          const isLast = gi === groups.length - 1;
          return (
            <li
              key={g.index}
              id={`stage-${g.index}`}
              className="tl-group relative scroll-mt-24"
              style={{ "--stage": stage.color, animationDelay: `${Math.min(gi, 8) * 45}ms` } as CSSProperties}
            >
              {/* This stage's stretch of the rail. */}
              <span
                aria-hidden
                className={cn("absolute left-[calc(var(--time)+var(--rail)/2)] w-px -translate-x-1/2 bg-[color-mix(in_srgb,var(--stage)_32%,transparent)]", gi === 0 ? "top-4" : "top-0", isLast && !running ? "bottom-5" : "bottom-0")}
              />
              <div className="grid grid-cols-[var(--time)_var(--rail)_minmax(0,1fr)] items-center pt-1 pb-1.5">
                <span className="num pr-3 text-right text-[11px] text-faint">{elapsed(g.start - t0)}</span>
                <span className="relative z-10 grid place-items-center">
                  <span className="size-[11px] rounded-full border-2 border-[var(--stage)] bg-card shadow-[0_0_0_3px_var(--card),0_0_12px_color-mix(in_srgb,var(--stage)_55%,transparent)]" />
                </span>
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 pl-2">
                  <h3 className="text-[13px] font-semibold tracking-tight text-[var(--stage)]">{stage.label}</h3>
                  <span className="hidden truncate text-xs text-faint sm:inline">{stage.about}</span>
                  <span className="num ml-auto text-[11px] text-muted-foreground">
                    {g.events.length} {g.events.length === 1 ? "event" : "events"} · {span(g.end - g.start)}
                  </span>
                </div>
              </div>

              <ol className="pb-3">
                {g.events.map((e) => {
                  const t = at(e.ts);
                  const prevTs = prevOf(events, e);
                  const gap = prevTs === null ? 0 : ms(e.ts) - ms(prevTs);
                  return (
                    <EventRowWithGap
                      key={e.id}
                      e={e}
                      t={t}
                      gap={gap >= gapFloor ? gap : 0}
                      thinking={MODEL_ANSWER.test(e.type)}
                      hovered={hover === e.id}
                      setHover={setHover}
                    />
                  );
                })}
              </ol>
            </li>
          );
        })}
        {running && (
          <li className="grid grid-cols-[var(--time)_var(--rail)_minmax(0,1fr)] items-center py-2">
            <span className="num pr-3 text-right text-[11px] text-faint">now</span>
            <span className="grid place-items-center">
              <span className="dot dot-live text-glow" />
            </span>
            <span className="pl-2 text-[13px] text-muted-foreground">Still running…</span>
          </li>
        )}
      </ol>
    </div>
  );
}

function prevOf(events: Event[], e: Event): string | null {
  const i = events.indexOf(e);
  return i > 0 ? events[i - 1]!.ts : null;
}

function TraceStrip({
  groups, events, total, at, pos, hover, setHover, jump, running,
}: {
  groups: Group[]; events: Event[]; total: number; at: (iso: string) => number; pos: (t: number) => string;
  hover: number | null; setHover: (id: number | null) => void; jump: (id: string) => void; running: boolean;
}) {
  const t0 = groups[0]?.start ?? 0;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  return (
    <figure className="m-0">
      <div className="relative h-12 overflow-hidden rounded-lg border border-border bg-black/30 shadow-[inset_0_1px_0_rgb(255_255_255/0.03)]">
        {/* Quarter lines. */}
        {ticks.slice(1, -1).map((q) => (
          <span key={q} aria-hidden className="absolute inset-y-0 w-px bg-white/[0.04]" style={{ left: `${q * 100}%` }} />
        ))}
        {/* One band per stage, from where the last one ended to this one's last event. */}
        {groups.map((g) => {
          const stage = STAGES[g.key];
          return (
            <button
              key={g.index}
              type="button"
              onClick={() => jump(`stage-${g.index}`)}
              title={`${stage.label} · ${span(g.end - g.start)}`}
              className="trace-band absolute inset-y-0 min-w-[3px] border-t-2 transition-[filter] hover:brightness-150 focus-visible:outline-none focus-visible:brightness-150"
              style={{
                "--stage": stage.color,
                left: pos(g.start - t0),
                width: pos(g.end - g.start),
                borderColor: stage.color,
              } as CSSProperties}
            >
              <span className="sr-only">{stage.label}</span>
            </button>
          );
        })}
        {/* Each event as a hairline; warnings and errors stand taller and glow. */}
        {events.map((e) => {
          const strong = e.level !== "info";
          const on = hover === e.id;
          return (
            <button
              key={e.id}
              type="button"
              aria-label={`${e.type} at ${elapsed(at(e.ts))}`}
              onMouseEnter={() => setHover(e.id)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(e.id)}
              onBlur={() => setHover(null)}
              onClick={() => jump(`event-${e.id}`)}
              className="group absolute inset-y-0 w-2.5 -translate-x-1/2 focus-visible:outline-none"
              style={{ left: pos(at(e.ts)) }}
            >
              <span
                className={cn(
                  "absolute left-1/2 w-px -translate-x-1/2 rounded-full transition-all",
                  e.level === "error" ? "bg-loss shadow-[0_0_8px_var(--loss)]" : e.level === "warn" ? "bg-warn shadow-[0_0_8px_var(--warn)]" : "bg-white/55",
                  strong ? "top-1.5 bottom-1.5" : "top-3 bottom-3",
                  on && "top-1 bottom-1 w-0.5 bg-white shadow-[0_0_10px_rgb(255_255_255/0.8)]",
                  "group-hover:top-1 group-hover:bottom-1 group-hover:bg-white"
                )}
              />
            </button>
          );
        })}
        {running && <span aria-hidden className="absolute inset-y-0 right-0 w-8 animate-pulse bg-gradient-to-l from-glow/30 to-transparent" />}
      </div>
      <div className="num relative mt-1.5 h-4 text-[10.5px] text-faint">
        {ticks.map((q) => (
          <span key={q} className={cn("absolute", q === 0 ? "left-0" : q === 1 ? "right-0" : "-translate-x-1/2", q !== 0 && q !== 1 && "hidden sm:inline")} style={q !== 0 && q !== 1 ? { left: `${q * 100}%` } : undefined}>
            {q === 0 ? "0s" : span(total * q)}
          </span>
        ))}
      </div>
      <figcaption className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1.5">
        {groups.map((g) => (
          <button
            key={g.index}
            type="button"
            onClick={() => jump(`stage-${g.index}`)}
            className="flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <span className="size-2 rounded-[3px]" style={{ background: STAGES[g.key].color, boxShadow: `0 0 8px ${STAGES[g.key].color}80` }} />
            {STAGES[g.key].label}
            <span className="num text-faint">{span(g.end - g.start)}</span>
          </button>
        ))}
      </figcaption>
    </figure>
  );
}

function EventRowWithGap({ e, t, gap, thinking, hovered, setHover }: { e: Event; t: number; gap: number; thinking: boolean; hovered: boolean; setHover: (id: number | null) => void }) {
  return (
    <>
      {gap > 0 && (
        <li aria-hidden className="grid grid-cols-[var(--time)_var(--rail)_minmax(0,1fr)] items-center py-1.5">
          <span />
          <span className="relative z-10 mx-auto h-6 w-px bg-[repeating-linear-gradient(to_bottom,var(--stage)_0_3px,transparent_3px_7px)] bg-card" />
          <span className="num pl-2 text-[11px] text-faint">
            <span className="text-muted-foreground">{span(gap)}</span> {thinking ? "waiting on the model" : "quiet"}
          </span>
        </li>
      )}
      <EventRow e={e} t={t} hovered={hovered} setHover={setHover} />
    </>
  );
}

function EventRow({ e, t, hovered, setHover }: { e: Event; t: number; hovered: boolean; setHover: (id: number | null) => void }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const long = e.message.length > 240;
  const callId = callIdOf(e.data);
  const fields = fieldsOf(e.data);
  const raw = e.data !== null && typeof e.data === "object" && Object.keys(e.data).length > 0;
  const problem = e.level !== "info";
  return (
    <li
      id={`event-${e.id}`}
      onMouseEnter={() => setHover(e.id)}
      onMouseLeave={() => setHover(null)}
      className="group/row grid scroll-mt-24 grid-cols-[var(--time)_var(--rail)_minmax(0,1fr)]"
    >
      <span title={clock(e.ts)} className={cn("num pt-[9px] pr-3 text-right text-[11px] transition-colors", hovered ? "text-foreground" : "text-muted-foreground")}>
        {elapsed(t)}
      </span>
      <span className="relative z-10 flex justify-center pt-[13px]">
        <span
          className={cn(
            "size-[7px] rounded-full shadow-[0_0_0_3px_var(--card)] transition-transform",
            e.level === "error" ? "dot !size-[9px] text-loss" : e.level === "warn" ? "dot !size-[9px] text-warn" : "bg-[var(--stage)]",
            hovered && "scale-150"
          )}
        />
      </span>
      <div
        className={cn(
          "my-0.5 min-w-0 rounded-lg px-2 py-1.5 transition-colors",
          problem && (e.level === "error" ? "bg-loss/[0.07] ring-1 ring-loss/20" : "bg-warn/[0.06] ring-1 ring-warn/15"),
          hovered && !problem && "bg-white/[0.035]"
        )}
      >
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          {e.symbol &&
            (e.thesisId ? (
              <Link to={`/theses/${e.thesisId}`} className="num rounded-md bg-white/[0.06] px-1.5 py-px text-xs font-semibold ring-1 ring-white/10 transition-colors hover:bg-white/[0.1] hover:text-glow">
                {e.symbol}
              </Link>
            ) : (
              <span className="num rounded-md bg-white/[0.04] px-1.5 py-px text-xs font-semibold text-foreground/85 ring-1 ring-white/[0.07]">{e.symbol}</span>
            ))}
          <p className={cn("min-w-0 flex-1 basis-60 text-[13.5px] leading-snug break-words text-foreground/95", long && !full && "line-clamp-3")}>{e.message}</p>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px]">
          <span className="num text-[color-mix(in_srgb,var(--stage)_80%,white)] opacity-80">{e.type}</span>
          <span className="num text-faint">{clock(e.ts)}</span>
          {callId !== null && <CallLink id={callId} />}
          {long && (
            <button type="button" aria-expanded={full} onClick={() => setFull((f) => !f)} className="text-muted-foreground transition-colors hover:text-foreground">
              {full ? "less" : "more"}
            </button>
          )}
          {raw && (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
              className="flex items-center gap-0.5 text-muted-foreground transition-colors hover:text-foreground"
            >
              <ChevronRight className={cn("size-3 transition-transform", open && "rotate-90")} aria-hidden />
              {open ? "hide data" : fields.length ? "all data" : "data"}
            </button>
          )}
        </div>
        {fields.length > 0 && !open && (
          <dl className="mt-1.5 flex flex-wrap gap-1">
            {fields.map(([k, v]) => (
              <div key={k} className="flex items-baseline gap-1.5 rounded-md bg-black/25 px-1.5 py-0.5 text-[11px] ring-1 ring-white/[0.05]">
                <dt className="text-faint">{k}</dt>
                <dd className="num text-foreground/85">{v}</dd>
              </div>
            ))}
          </dl>
        )}
        {open && (
          <pre className="num mt-1.5 max-h-80 overflow-auto rounded-lg border bg-black/40 p-2.5 text-[11.5px] leading-relaxed break-words whitespace-pre-wrap text-foreground/85">
            {JSON.stringify(e.data, null, 2)}
          </pre>
        )}
      </div>
    </li>
  );
}

const callIdOf = (data: unknown): number | null =>
  data && typeof data === "object" && "llmCallId" in data && typeof data.llmCallId === "number" ? data.llmCallId : null;

const HIDDEN = new Set(["llmCallId", "cursor", "scheduledFor"]);
const words = (k: string) => k.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();

function value(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number")
    return Number.isInteger(v) ? v.toLocaleString("en-US") : Math.abs(v) < 1 ? String(Number(v.toPrecision(3))) : v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") return v.length > 42 ? `${v.slice(0, 40)}…` : v;
  if (Array.isArray(v)) return `${v.length} ${v.length === 1 ? "item" : "items"}`;
  return null;
}

/** The event's data as short label/value pairs; nested objects stay in the raw view. */
function fieldsOf(data: unknown): [string, string][] {
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(data)) {
    if (HIDDEN.has(k)) continue;
    const s = value(v);
    if (s !== null && s !== "") out.push([words(k), s]);
    if (out.length === 8) break;
  }
  return out;
}
