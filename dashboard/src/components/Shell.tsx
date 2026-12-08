import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { Activity, ArrowRight, BookOpen, CornerDownLeft, LayoutDashboard, ListTree, Play, Search, Settings2, ScrollText } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { bytes, relative } from "@/lib/format";
import { cn } from "@/lib/utils";
import { trpc } from "@/trpc";
import { RunStatusTag, Tag } from "./bits";

/** The screens, each with the digit key that opens it. */
const SCREENS = [
  { key: "1", to: "/", label: "Overview", Icon: LayoutDashboard, end: true },
  { key: "2", to: "/theses", label: "Theses", Icon: BookOpen },
  { key: "3", to: "/runs", label: "Runs", Icon: ListTree },
  { key: "4", to: "/log", label: "Log", Icon: ScrollText },
  { key: "5", to: "/settings", label: "Settings", Icon: Settings2 },
] as const;

const NY_TIME = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

function NyClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return (
    <span className="num text-[13px] whitespace-nowrap text-muted-foreground" title="New York time">
      {NY_TIME.format(now)} <span className="text-faint">NY</span>
    </span>
  );
}

const isTyping = (el: Element | null) => el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

type Item = { id: string; group: string; label: string; hint?: string; Icon: typeof Search; run: () => void };

/**
 * The command palette: jump to a screen, open a stock's thesis, open a run by number, or start a run.
 * ⌘K or Ctrl+K opens it from anywhere; arrows choose, Enter runs.
 */
function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate();
  const utils = trpc.useUtils();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const theses = trpc.theses.list.useQuery({}, { enabled: open, staleTime: 30_000 });
  const status = trpc.status.get.useQuery(undefined, { enabled: open });
  const runNow = trpc.status.runNow.useMutation({
    onSuccess: ({ runId }) => {
      void utils.status.get.invalidate();
      navigate(`/runs/${runId}`);
    },
  });

  const items = useMemo<Item[]>(() => {
    const q = query.trim().toLowerCase();
    const go = (to: string) => () => navigate(to);
    const all: Item[] = [
      ...SCREENS.map((s) => ({ id: s.to, group: "Screens", label: s.label, hint: s.key, Icon: s.Icon, run: go(s.to) })),
      ...(theses.data ?? [])
        .filter((t) => t.status !== "closed")
        .map((t) => ({ id: `t${t.id}`, group: "Theses", label: t.symbol, hint: t.status, Icon: BookOpen, run: go(`/theses/${t.id}`) })),
      {
        id: "run-now", group: "Actions", label: status.data?.running ? "A run is in progress" : "Run the pipeline now",
        hint: status.data?.dryRun ? "dry run" : undefined, Icon: Play, run: () => !status.data?.running && runNow.mutate(),
      },
    ];
    const run = /^#?(\d+)$/.exec(q) ?? /^run\s*#?(\d+)$/.exec(q);
    const matches = q ? all.filter((i) => i.label.toLowerCase().includes(q) || i.group.toLowerCase().startsWith(q)) : all;
    const closed = q.length >= 1 ? (theses.data ?? []).filter((t) => t.status === "closed" && t.symbol.toLowerCase() === q) : [];
    return [
      ...(run ? [{ id: `r${run[1]}`, group: "Runs", label: `Run #${run[1]}`, Icon: Activity, run: go(`/runs/${run[1]}`) }] : []),
      ...matches,
      ...closed.map((t) => ({ id: `t${t.id}`, group: "Closed theses", label: `${t.symbol} #${t.id}`, hint: t.closeReason ?? "closed", Icon: BookOpen, run: go(`/theses/${t.id}`) })),
    ];
  }, [query, theses.data, status.data, navigate, runNow]);

  useEffect(() => {
    setActive(0);
  }, [query]);
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    item.run();
    onOpenChange(false);
  };

  let lastGroup = "";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="top-[18%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl">
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">Jump to a screen, a thesis or a run, or start a run.</DialogDescription>
        <div className="flex items-center gap-3 border-b border-border px-4">
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((a) => Math.min(a + 1, items.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => Math.max(a - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                choose(items[active]);
              }
            }}
            placeholder="Search screens, symbols, or type a run number…"
            aria-label="Command"
            aria-controls="palette-list"
            aria-activedescendant={items[active] ? `palette-${items[active].id}` : undefined}
            className="h-13 min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-faint"
          />
          <span className="kbd">esc</span>
        </div>
        <div ref={list} id="palette-list" role="listbox" className="max-h-[50dvh] overflow-y-auto p-2">
          {items.length === 0 && <p className="px-3 py-6 text-center text-[13px] text-muted-foreground">Nothing matches “{query}”.</p>}
          {items.map((item, i) => {
            const header = item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            return (
              <div key={item.id}>
                {header && <div className="px-3 pt-2 pb-1 text-[11px] font-medium text-faint">{header}</div>}
                <div
                  id={`palette-${item.id}`}
                  data-index={i}
                  role="option"
                  aria-selected={i === active}
                  onMouseMove={() => setActive(i)}
                  onClick={() => choose(item)}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-[14px]",
                    i === active ? "bg-white/[0.08] shadow-[inset_0_1px_0_rgb(255_255_255/0.06)]" : "text-foreground/85"
                  )}
                >
                  <span className={cn("grid size-6 place-items-center rounded-md", i === active ? "ember" : "bg-white/[0.06] text-muted-foreground")}>
                    <item.Icon className="size-3.5" aria-hidden />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {item.hint && <span className="text-xs text-muted-foreground">{item.hint}</span>}
                  {i === active && <CornerDownLeft className="size-3.5 text-muted-foreground" aria-hidden />}
                </div>
              </div>
            );
          })}
        </div>
        <div className="flex items-center justify-between border-t border-border bg-black/20 px-4 py-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <span className="ember grid size-4 place-items-center rounded-[5px]"><ArrowRight className="size-3" aria-hidden /></span>
            Stock Trader
          </span>
          <span className="flex items-center gap-3">
            <span className="flex items-center gap-1"><span className="kbd">↑</span><span className="kbd">↓</span> move</span>
            <span className="flex items-center gap-1"><span className="kbd">↵</span> open</span>
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function StatusBar() {
  const status = trpc.status.get.useQuery(undefined, { refetchInterval: 10_000 });
  const s = status.data;
  const cell = "flex shrink-0 items-center gap-2 whitespace-nowrap";
  return (
    <footer className="glass fixed inset-x-0 bottom-0 z-40 flex h-9 items-center gap-6 overflow-x-auto rounded-none border-x-0 border-b-0 px-4 text-xs text-muted-foreground">
      <span className={cell}>
        <span className="text-faint">Last run</span>
        {s?.lastRun ? (
          <Link to={`/runs/${s.lastRun.id}`} className="flex items-center gap-2 hover:text-foreground">
            #{s.lastRun.id} <RunStatusTag status={s.lastRun.status} /> {relative(s.lastRun.startedAt ?? s.lastRun.scheduledFor)}
          </Link>
        ) : (
          "none"
        )}
      </span>
      <span className={cell}>
        <span className="text-faint">Next</span>
        {s?.nextSlot ? `${s.nextSlot.kind} ${relative(s.nextSlot.scheduledFor)}` : "none today"}
      </span>
      <span className={cell}>
        <span className="text-faint">Model</span>
        {s ? s.models?.strong ?? s.provider : "–"}
      </span>
      <span className={cell}>
        <span className="text-faint">Database</span>
        {s ? bytes(s.dbSizeBytes) : "–"}
      </span>
      <span className="ml-auto shrink-0 text-faint">Paper account</span>
    </footer>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const status = trpc.status.get.useQuery(undefined, { refetchInterval: 10_000 });
  const s = status.data;
  const { pathname } = useLocation();
  const [palette, setPalette] = useState(false);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);

  // ⌘K / Ctrl+K opens the palette; the digit keys switch screens when no text field has the focus.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(document.activeElement) || document.querySelector("[role=dialog]")) return;
      const screen = SCREENS.find((x) => x.key === e.key);
      if (screen) {
        e.preventDefault();
        navigate(screen.to);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);

  return (
    <div className="min-h-dvh pb-14">
      <header className="sticky top-0 z-40 border-b border-border bg-[#0a0a0c]/70 backdrop-blur-xl">
        <div className="mx-auto flex max-w-[1320px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 sm:px-6">
          <Link to="/" className="flex shrink-0 items-center gap-2.5" aria-label="Stock Trader, overview">
            <span className="ember grid size-7 place-items-center rounded-lg">
              <Activity className="size-4" strokeWidth={2.5} aria-hidden />
            </span>
            <span className="hidden text-[15px] font-semibold tracking-tight sm:inline">Stock Trader</span>
          </Link>

          <nav aria-label="Screens" className="order-last -mx-1 flex w-full gap-0.5 overflow-x-auto lg:order-none lg:mx-0 lg:w-auto">
            {SCREENS.map((x) => (
              <NavLink
                key={x.to}
                to={x.to}
                end={"end" in x ? x.end : false}
                aria-keyshortcuts={x.key}
                className={({ isActive }) =>
                  cn(
                    "group flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] font-medium whitespace-nowrap transition-all",
                    isActive ? "bg-white/[0.08] text-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.07)]" : "text-muted-foreground hover:bg-white/[0.04] hover:text-foreground"
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    <x.Icon className={cn("size-4", isActive && "text-glow drop-shadow-[0_0_6px_rgb(255_138_61/0.7)]")} aria-hidden />
                    {x.label}
                    <span className="kbd hidden !h-[18px] !min-w-[18px] !text-[10px] opacity-70 sm:inline-grid">{x.key}</span>
                  </>
                )}
              </NavLink>
            ))}
          </nav>

          <button
            type="button"
            onClick={() => setPalette(true)}
            className="ml-auto flex h-8 min-w-0 items-center gap-2 rounded-lg border border-border bg-white/[0.03] px-2.5 text-[13px] text-muted-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.04)] transition-colors hover:bg-white/[0.06] hover:text-foreground sm:w-60"
          >
            <Search className="size-3.5 shrink-0" aria-hidden />
            <span className="hidden flex-1 truncate text-left sm:inline">Search or jump to…</span>
            <span className="kbd ml-auto">{isMac ? "⌘" : "Ctrl"} K</span>
          </button>

          <div className="flex shrink-0 items-center gap-1.5">
            {s && (s.marketOpen === null ? <Tag tone="muted">market ?</Tag> : s.marketOpen ? <Tag tone="gain"><span className="dot dot-live !size-1.5" />Market open</Tag> : <Tag tone="muted">Market closed</Tag>)}
            {s?.running && <Tag tone="accent"><span className="dot dot-live !size-1.5" />Running</Tag>}
            {s?.dryRun && <Tag tone="warn" title="DRY_RUN is on: orders are logged, never sent">Dry run</Tag>}
            {s && !s.tradingEnabled && <Tag tone="loss" title="The kill switch is off: no orders are sent">Trading off</Tag>}
            {status.isError && <Tag tone="loss" title={status.error.message}>Offline</Tag>}
            <span className="hidden pl-1 md:inline"><NyClock /></span>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-[1320px] px-4 pt-6 sm:px-6">{children}</main>
      <StatusBar />
      <CommandPalette open={palette} onOpenChange={setPalette} />
    </div>
  );
}
