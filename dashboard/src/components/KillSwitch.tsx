import { Switch } from "@/components/ui/switch";
import { trpc } from "@/trpc";

/** Trading on or off. Off, runs still happen and log what they would do, but no order is sent. */
export function KillSwitch({ id = "kill-switch" }: { id?: string }) {
  const utils = trpc.useUtils();
  const status = trpc.status.get.useQuery(undefined, { refetchInterval: 10_000 });
  const set = trpc.status.setTradingEnabled.useMutation({ onSettled: () => utils.status.get.invalidate() });
  const enabled = set.isPending ? set.variables.enabled : (status.data?.tradingEnabled ?? false);
  return (
    <div className="flex items-center gap-2.5">
      <Switch
        id={id}
        checked={enabled}
        disabled={!status.data || set.isPending}
        onCheckedChange={(next) => set.mutate({ enabled: next })}
        className="data-[state=checked]:bg-gain data-[state=unchecked]:bg-loss"
      />
      <label htmlFor={id} className="cursor-pointer select-none">
        <span className="font-medium">{enabled ? "Trading on" : "Trading off"}</span>
        {set.isError && <span className="ml-2 text-loss">Could not save: {set.error.message}</span>}
      </label>
    </div>
  );
}
