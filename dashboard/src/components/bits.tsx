import type { CSSProperties, ReactNode } from "react";
import { ArrowDownRight, ArrowUpRight, Loader2, Minus } from "lucide-react";
import { cn } from "@/lib/utils";
import { pct } from "@/lib/format";

/** A signed percent. The arrow and the sign carry the direction; colour only repeats it. */
export function Delta({ value, digits = 2, className }: { value: number | null | undefined; digits?: number; className?: string }) {
  if (value === null || value === undefined) return <span className={cn("num text-faint", className)}>–</span>;
  const Icon = value > 0 ? ArrowUpRight : value < 0 ? ArrowDownRight : Minus;
  return (
    <span className={cn("num inline-flex items-center gap-0.5 whitespace-nowrap", value > 0 && "text-gain", value < 0 && "text-loss", value === 0 && "text-muted-foreground", className)}>
      <Icon className="size-[0.95em] shrink-0" aria-hidden />
      {pct(value, digits)}
    </span>
  );
}

/** The screen title, with a small context line above it and actions to its right. */
/** `titleStyle` carries a view-transition-name so the title can morph in from the link that opened the page. */
export function PageHeader({ kicker, title, titleStyle, children }: { kicker?: ReactNode; title: ReactNode; titleStyle?: CSSProperties; children?: ReactNode }) {
  return (
    <header className="rise mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        {kicker && <div className="mb-1 text-[13px] text-muted-foreground">{kicker}</div>}
        <h1 className="w-fit text-2xl leading-tight font-semibold tracking-tight sm:text-[28px]" style={titleStyle}>{title}</h1>
      </div>
      {children && <div className="flex flex-wrap items-center gap-1.5">{children}</div>}
    </header>
  );
}

/** A frosted panel with a title row: the unit every screen is built from. */
export function Section({ title, aside, children, className, flush = false }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string; flush?: boolean }) {
  return (
    <section className={cn("rise glass mb-4 overflow-hidden rounded-xl", className)}>
      <div className="flex items-center justify-between gap-4 border-b border-border px-4 py-2.5">
        <h2 className="text-[13px] font-medium text-foreground/90">{title}</h2>
        {aside && <div className="truncate text-right text-xs text-muted-foreground">{aside}</div>}
      </div>
      <div className={flush ? "" : "px-4 py-3"}>{children}</div>
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="py-5 text-center text-[13px] text-muted-foreground">{children}</p>;
}

export function Loading() {
  return (
    <p className="flex items-center gap-2 py-6 text-muted-foreground">
      <Loader2 className="size-4 animate-spin text-glow" aria-hidden /> Loading…
    </p>
  );
}

export function Problem({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div role="alert" className="rise mb-4 rounded-xl border border-loss/30 bg-loss/[0.07] px-4 py-3 shadow-[0_0_24px_-8px_var(--loss)]">
      <div className="flex items-center gap-2 font-medium text-loss">
        <span className="dot" aria-hidden />
        {title}
      </div>
      {children && <div className="mt-1 pl-[15px] break-words text-[13px] text-foreground/75">{children}</div>}
    </div>
  );
}

/** One labelled figure. */
export function Figure({ label, children, hint }: { label: ReactNode; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="min-w-0 px-4 py-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="num mt-1 text-[22px] leading-tight font-medium">{children}</div>
      {hint && <div className="mt-0.5 truncate text-xs text-faint">{hint}</div>}
    </div>
  );
}

/** A row of figures in one panel, divided by hairlines. */
export function Board({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("rise glass mb-4 grid overflow-hidden rounded-xl divide-border max-md:[&>*]:border-b md:divide-x", className)}>
      {children}
    </div>
  );
}

const TAG = "inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-0.5 text-[11.5px] font-medium";

export function Tag({ tone = "plain", children, title }: { tone?: "plain" | "gain" | "loss" | "warn" | "muted" | "accent"; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className={cn(
        TAG,
        tone === "plain" && "bg-white/[0.07] text-foreground ring-1 ring-white/10",
        tone === "muted" && "bg-white/[0.04] text-muted-foreground ring-1 ring-white/[0.06]",
        tone === "gain" && "bg-gain/12 text-gain ring-1 ring-gain/25",
        tone === "loss" && "bg-loss/12 text-loss ring-1 ring-loss/25",
        tone === "warn" && "bg-warn/12 text-warn ring-1 ring-warn/25",
        tone === "accent" && "bg-glow/12 text-[#ffb27a] ring-1 ring-glow/30"
      )}
    >
      {children}
    </span>
  );
}

type RunStatus = "running" | "ok" | "partial" | "failed" | "skipped";
export function RunStatusTag({ status }: { status: RunStatus }) {
  const map = {
    ok: { tone: "gain", title: "Finished with no errors" },
    partial: { tone: "warn", title: "Finished, but something in it failed" },
    failed: { tone: "loss", title: "Stopped by an error" },
    skipped: { tone: "muted", title: "Not run: an earlier run was still going" },
    running: { tone: "accent", title: "In progress" },
  } as const;
  const { tone, title } = map[status];
  return (
    <Tag tone={tone} title={title}>
      <span className={cn("dot !size-[5px]", status === "running" && "dot-live")} aria-hidden />
      {status}
    </Tag>
  );
}

export function LevelMark({ level }: { level: "info" | "warn" | "error" }) {
  if (level === "info") return <span className="inline-block size-1.5 shrink-0 rounded-full bg-faint" title="info" />;
  return <span className={cn("dot !size-1.5 shrink-0", level === "warn" ? "text-warn" : "text-loss")} aria-label={level === "warn" ? "warning" : "error"} />;
}

/** Key and value on one hairline row. */
export function Row({ k, children }: { k: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-border py-2 last:border-b-0">
      <dt className="shrink-0 text-muted-foreground">{k}</dt>
      <dd className="num min-w-0 text-right text-[13px] break-words">{children}</dd>
    </div>
  );
}
