import { Link, morph, usePrefetch } from "@/lib/nav";
import { Delta, Empty, Loading, PageHeader, Problem, Section, Tag } from "@/components/bits";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { price, relative, tradeReturn } from "@/lib/format";
import { trpc, type Api } from "@/trpc";

type Thesis = Api["theses"]["list"][number];

const REASONS: Record<NonNullable<Thesis["closeReason"]>, string> = {
  stop: "stopped out",
  thesis_exit: "sold by review",
  invalidated: "invalidated",
  expired: "expired",
  intraday_close: "end of day",
  manual: "closed by hand",
  swapped: "swapped for a better idea",
};

function ThesisTable({ theses, kind }: { theses: Thesis[]; kind: "active" | "watching" | "closed" }) {
  const head = "h-9 px-2 first:pl-4 last:pr-4";
  const cell = "px-2 py-2.5 first:pl-4 last:pr-4";
  const prefetch = usePrefetch();
  return (
    <Table>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className={head}>Symbol</TableHead>
          <TableHead className={`${head} hidden sm:table-cell`}>Horizon</TableHead>
          <TableHead className={`${head} text-right`}>Conf.</TableHead>
          {kind === "active" && <TableHead className={`${head} text-right`}>Entry</TableHead>}
          {kind !== "closed" && <TableHead className={`${head} hidden text-right sm:table-cell`}>Stop → target</TableHead>}
          {kind === "watching" && <TableHead className={`${head} text-right`}>Buy below</TableHead>}
          {kind === "closed" && <TableHead className={head}>Ended</TableHead>}
          {kind === "closed" && <TableHead className={`${head} text-right`}>Return</TableHead>}
          <TableHead className={`${head} text-right`}>{kind === "closed" ? "Closed" : "Opened"}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {theses.map((t) => (
          <TableRow key={t.id}>
            <TableCell className={cell}>
              <Link to={`/theses/${t.id}`} onPointerEnter={prefetch.thesis(t.id)} onFocus={prefetch.thesis(t.id)} style={morph("thesis", t.id)} className="num inline-block text-[15px] font-semibold hover:text-glow">
                {t.symbol}
              </Link>
              <div className="mt-1 line-clamp-1 max-w-md text-xs text-muted-foreground">{t.current.catalyst}</div>
            </TableCell>
            <TableCell className={`${cell} hidden sm:table-cell`}>{t.current.horizon}</TableCell>
            <TableCell className={`${cell} num text-right`}>{t.current.confidence.toFixed(2)}</TableCell>
            {kind === "active" && (
              <TableCell className={`${cell} num text-right whitespace-nowrap`}>
                {t.qty} @ {price(t.entryPrice)}
              </TableCell>
            )}
            {kind !== "closed" && (
              <TableCell className={`${cell} num hidden text-right whitespace-nowrap sm:table-cell`}>
                {price(t.current.stopPrice)} → {price(t.current.targetPrice)}
              </TableCell>
            )}
            {kind === "watching" && <TableCell className={`${cell} num text-right`}>{price(t.current.entryMaxPrice)}</TableCell>}
            {kind === "closed" && (
              <TableCell className={cell}>
                <Tag tone={t.closeReason === "stop" ? "loss" : "muted"}>{t.closeReason ? REASONS[t.closeReason] : "closed"}</Tag>
              </TableCell>
            )}
            {kind === "closed" && (
              <TableCell className={`${cell} text-right`}>
                {t.entryPrice === null ? <span className="text-xs text-muted-foreground">never bought</span> : <Delta value={tradeReturn(t.entryPrice, t.exitPrice)} />}
              </TableCell>
            )}
            <TableCell className={`${cell} num text-right text-xs whitespace-nowrap text-muted-foreground`}>
              {relative(kind === "closed" ? t.closedAt : t.createdAt)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function Theses() {
  const list = trpc.theses.list.useQuery({}, { refetchInterval: 30_000 });
  const all = list.data ?? [];
  const groups = {
    active: all.filter((t) => t.status === "active"),
    watching: all.filter((t) => t.status === "watching"),
    closed: all.filter((t) => t.status === "closed").sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? "")),
  };
  return (
    <>
      <PageHeader kicker="The bot's memory: one per stock, reviewed every run" title="Theses" />
      {list.isError && <Problem title="Could not load theses">{list.error.message}</Problem>}
      {list.isLoading && <Loading />}
      {list.data && (
        <>
          <Section flush title="Active" aside={`${groups.active.length} held`}>
            {groups.active.length ? <ThesisTable theses={groups.active} kind="active" /> : <Empty>No position is open.</Empty>}
          </Section>
          <Section flush title="Watching" aside={`${groups.watching.length} waiting for an entry`}>
            {groups.watching.length ? <ThesisTable theses={groups.watching} kind="watching" /> : <Empty>Nothing is being watched.</Empty>}
          </Section>
          <Section flush title="Closed" aside={`${groups.closed.length} finished`}>
            {groups.closed.length ? <ThesisTable theses={groups.closed} kind="closed" /> : <Empty>No thesis has closed yet.</Empty>}
          </Section>
        </>
      )}
    </>
  );
}
