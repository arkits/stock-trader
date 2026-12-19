import { cn } from "@/lib/utils";
import { trpc } from "@/trpc";

/** Trading on or off. Off, runs still happen and log what they would do, but no order is sent. */
export function KillSwitch({ id = "kill-switch", account = "main" }: { id?: string; account?: string }) {
  const utils = trpc.useUtils();
  const status = trpc.status.get.useQuery(undefined, { refetchInterval: 10_000 });
  const set = trpc.status.setTradingEnabled.useMutation({ onSettled: () => utils.status.get.invalidate() });
  const mirror = status.data?.mirrors.find((m) => m.id === account);
  const saved = account === "main" ? status.data?.tradingEnabled : mirror?.tradingEnabled;
  const enabled = set.isPending ? set.variables.enabled : (saved ?? false);
  const disabled = saved === undefined || set.isPending;
  const change = (value: boolean) => {
    if (value && mirror?.realMoney && !window.confirm(`Let the bot trade real money in the "${account}" account, up to $${mirror.allocationUsd}?`)) return;
    set.mutate({ account, enabled: value });
  };
  const option = (value: boolean, label: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={enabled === value}
      disabled={disabled}
      onClick={() => enabled !== value && change(value)}
      className={cn(
        "flex h-7 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium transition-all disabled:cursor-wait",
        enabled === value
          ? value
            ? "bg-gain/15 text-gain shadow-[inset_0_0_0_1px_rgb(52_217_135/0.35),0_0_16px_-4px_var(--gain)]"
            : "bg-loss/15 text-loss shadow-[inset_0_0_0_1px_rgb(255_92_108/0.35),0_0_16px_-4px_var(--loss)]"
          : "text-muted-foreground hover:text-foreground"
      )}
    >
      {enabled === value && <span className="dot !size-1.5" aria-hidden />}
      {label}
    </button>
  );
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div id={id} role="radiogroup" aria-label="Trading" className="inline-flex gap-0.5 rounded-lg border border-border bg-black/30 p-0.5">
        {option(true, "Trading on")}
        {option(false, "Off")}
      </div>
      {set.isError && <span className="text-[13px] text-loss">Could not save: {set.error.message}</span>}
    </div>
  );
}
