import type { ReactNode } from "react";
import { Link, NavLink } from "react-router-dom";
import { Moon, Sun } from "lucide-react";
import { cn } from "@/lib/utils";
import { useTheme } from "@/theme-provider";
import { trpc } from "@/trpc";
import { Tag } from "./bits";

const NAV = [
  { to: "/", label: "Overview", end: true },
  { to: "/theses", label: "Theses" },
  { to: "/runs", label: "Runs" },
  { to: "/log", label: "Log" },
  { to: "/settings", label: "Settings" },
];

export function Shell({ children }: { children: ReactNode }) {
  const { theme, toggleTheme } = useTheme();
  const status = trpc.status.get.useQuery(undefined, { refetchInterval: 10_000 });
  return (
    <div className="mx-auto min-h-dvh max-w-6xl px-4 pb-16 sm:px-6">
      <header className="flex flex-wrap items-center gap-x-8 gap-y-2 py-4">
        <Link to="/" className="flex items-baseline gap-2">
          <span className="font-serif text-2xl leading-none font-semibold italic">Stock Trader</span>
          <span className="label hidden sm:inline">paper account</span>
        </Link>
        <nav aria-label="Sections" className="order-last -mx-1 flex w-full gap-1 overflow-x-auto sm:order-none sm:w-auto">
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                cn(
                  "border-b-2 px-2 py-1 whitespace-nowrap transition-colors",
                  isActive ? "border-foreground font-medium" : "border-transparent text-muted-foreground hover:text-foreground"
                )
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          {status.data?.running && <Tag>run in progress</Tag>}
          {status.data?.dryRun && <Tag tone="warn" title="DRY_RUN is on: orders are logged, never sent">dry run</Tag>}
          {status.data && !status.data.tradingEnabled && <Tag tone="loss" title="The kill switch is off: no orders are sent">trading off</Tag>}
          {status.isError && <Tag tone="loss" title={status.error.message}>server unreachable</Tag>}
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={theme === "dark" ? "Switch to the light theme" : "Switch to the dark theme"}
            className="grid size-8 place-items-center border border-transparent text-muted-foreground hover:border-border hover:text-foreground focus-visible:outline-2"
          >
            {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>
        </div>
      </header>
      <main className="pt-4">{children}</main>
    </div>
  );
}
