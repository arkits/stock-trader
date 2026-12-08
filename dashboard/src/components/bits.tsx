import type { ReactNode } from "react";
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Check, CircleSlash, Loader2, Minus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { pct } from "@/lib/format";

/** A signed percent. The arrow and the sign carry the direction; colour only repeats it. */
export function Delta({ value, digits = 2, className }: { value: number | null | undefined; digits?: number; className?: string }) {
  if (value === null || value === undefined) return <span className={cn("num text-muted-foreground", className)}>–</span>;
  const Icon = value > 0 ? ArrowUpRight : value < 0 ? ArrowDownRight : Minus;
  return (
    <span className={cn("num inline-flex items-center gap-0.5 whitespace-nowrap", value > 0 && "text-gain", value < 0 && "text-loss", className)}>
      <Icon className="size-[0.9em] shrink-0" aria-hidden />
      {pct(value, digits)}
    </span>
  );
}

export function PageHeader({ kicker, title, children }: { kicker?: ReactNode; title: ReactNode; children?: ReactNode }) {
  return (
    <header className="rise mb-8 flex flex-wrap items-end justify-between gap-x-6 gap-y-3 border-b-[3px] border-double border-rule pb-4">
      <div className="min-w-0">
        {kicker && <div className="label mb-1">{kicker}</div>}
        <h1 className="font-serif text-[2rem] leading-[1.1] font-medium tracking-tight sm:text-[2.5rem]">{title}</h1>
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </header>
  );
}

export function Section({ title, aside, children, className }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("rise mb-10", className)}>
      <div className="mb-3 flex items-baseline justify-between gap-4 border-b border-rule pb-1.5">
        <h2 className="font-serif text-xl font-medium italic">{title}</h2>
        {aside && <div className="label text-right">{aside}</div>}
      </div>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="py-6 font-serif text-base text-muted-foreground italic">{children}</p>;
}

export function Loading() {
  return (
    <p className="flex items-center gap-2 py-6 text-muted-foreground">
      <Loader2 className="size-4 animate-spin" aria-hidden /> Loading…
    </p>
  );
}

export function Problem({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div role="alert" className="mb-6 flex gap-3 border border-loss/50 bg-loss/5 p-3 text-sm">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-loss" aria-hidden />
      <div className="min-w-0">
        <div className="font-medium">{title}</div>
        {children && <div className="break-words text-muted-foreground">{children}</div>}
      </div>
    </div>
  );
}

/** One labelled figure in a row of figures. */
export function Figure({ label, children, hint }: { label: ReactNode; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="label">{label}</div>
      <div className="num mt-1 text-[1.35rem] leading-tight">{children}</div>
      {hint && <div className="mt-0.5 truncate text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

const TAG = "inline-flex items-center gap-1 whitespace-nowrap border px-1.5 py-px font-mono text-[11px] uppercase tracking-wider";

export function Tag({ tone = "plain", children, title }: { tone?: "plain" | "gain" | "loss" | "warn" | "muted"; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className={cn(
        TAG,
        tone === "plain" && "border-foreground/40",
        tone === "muted" && "border-border text-muted-foreground",
        tone === "gain" && "border-gain/60 text-gain",
        tone === "loss" && "border-loss/60 text-loss",
        tone === "warn" && "border-warn/60 text-warn"
      )}
    >
      {children}
    </span>
  );
}

type RunStatus = "running" | "ok" | "partial" | "failed" | "skipped";
export function RunStatusTag({ status }: { status: RunStatus }) {
  const map = {
    ok: { tone: "gain", Icon: Check, title: "Finished with no errors" },
    partial: { tone: "warn", Icon: AlertTriangle, title: "Finished, but something in it failed" },
    failed: { tone: "loss", Icon: X, title: "Stopped by an error" },
    skipped: { tone: "muted", Icon: CircleSlash, title: "Not run: an earlier run was still going" },
    running: { tone: "plain", Icon: Loader2, title: "In progress" },
  } as const;
  const { tone, Icon, title } = map[status];
  return (
    <Tag tone={tone} title={title}>
      <Icon className={cn("size-3", status === "running" && "animate-spin")} aria-hidden />
      {status}
    </Tag>
  );
}

export function LevelMark({ level }: { level: "info" | "warn" | "error" }) {
  if (level === "info") return <span className="inline-block size-1.5 rounded-full bg-muted-foreground/50" title="info" />;
  return level === "warn" ? (
    <AlertTriangle className="size-3.5 text-warn" aria-label="warning" />
  ) : (
    <X className="size-3.5 text-loss" aria-label="error" strokeWidth={3} />
  );
}

/** Key and value on one ruled line. */
export function Row({ k, children }: { k: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-border py-1.5">
      <dt className="shrink-0 text-muted-foreground">{k}</dt>
      <dd className="num min-w-0 text-right break-words">{children}</dd>
    </div>
  );
}
