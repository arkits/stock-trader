import { cn } from "@/lib/utils";
import { trpc } from "@/trpc";

/** Picks the account a screen is about. Shows nothing while there is only the main one. */
export function AccountTabs({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const status = trpc.status.get.useQuery(undefined, { refetchInterval: 10_000 });
  const mirrors = status.data?.mirrors ?? [];
  if (mirrors.length === 0) return null;
  const tabs = [{ id: "main", label: "Paper" }, ...mirrors.map((m) => ({ id: m.id, label: m.realMoney ? `${m.id} · real money` : `${m.id} · paper` }))];
  return (
    <div role="radiogroup" aria-label="Account" className="inline-flex gap-0.5 rounded-lg border border-border bg-black/30 p-0.5">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="radio"
          aria-checked={value === t.id}
          onClick={() => onChange(t.id)}
          className={cn("h-7 rounded-md px-3 text-[13px] font-medium", value === t.id ? "bg-white/10 text-foreground" : "text-muted-foreground hover:text-foreground")}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}
