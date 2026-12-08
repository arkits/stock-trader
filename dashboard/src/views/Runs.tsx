import { Link } from "react-router-dom";
import { Empty, Loading, PageHeader, Problem, RunStatusTag } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { dateTime, duration } from "@/lib/format";
import { trpc } from "@/trpc";

const n = (summary: Record<string, unknown> | null, key: string): string => (typeof summary?.[key] === "number" ? String(summary[key]) : "–");

export function Runs() {
  const runs = trpc.runs.list.useInfiniteQuery({ limit: 40 }, { getNextPageParam: (last) => last.nextCursor ?? undefined, refetchInterval: 30_000 });
  const items = runs.data?.pages.flatMap((p) => p.items) ?? [];
  const head = "label h-8 px-2 first:pl-0";
  const count = "num hidden px-2 py-2 text-right md:table-cell";
  return (
    <>
      <PageHeader kicker="Every time the pipeline ran" title="Runs" />
      {runs.isError && <Problem title="Could not load runs">{runs.error.message}</Problem>}
      {runs.isLoading && <Loading />}
      {runs.data && items.length === 0 && <Empty>No run yet. The first one starts at the next scheduled slot, or from Settings.</Empty>}
      {items.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow className="border-rule hover:bg-transparent">
              <TableHead className={head}>Run</TableHead>
              <TableHead className={head}>Scheduled</TableHead>
              <TableHead className={head}>Status</TableHead>
              <TableHead className={`${head} text-right`}>Took</TableHead>
              {["News", "Reviews", "Drafts", "Orders", "Model calls"].map((h) => (
                <TableHead key={h} className={`${head} hidden text-right md:table-cell`}>{h}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="px-2 py-2 pl-0 whitespace-nowrap">
                  <Link to={`/runs/${r.id}`} className="num font-medium underline decoration-dotted underline-offset-2 hover:decoration-solid">#{r.id}</Link>
                  <span className="ml-2 text-muted-foreground">{r.kind}</span>
                </TableCell>
                <TableCell className="num px-2 py-2 text-xs whitespace-nowrap">{dateTime(r.scheduledFor)}</TableCell>
                <TableCell className="px-2 py-2">
                  <RunStatusTag status={r.status} />
                  {r.error && <div className="mt-1 line-clamp-1 max-w-[16rem] text-xs text-loss" title={r.error}>{r.error}</div>}
                </TableCell>
                <TableCell className="num px-2 py-2 text-right text-xs whitespace-nowrap">{duration(r.startedAt, r.finishedAt)}</TableCell>
                <TableCell className={count}>{n(r.summary, "newsInserted")}</TableCell>
                <TableCell className={count}>{n(r.summary, "reviews")}</TableCell>
                <TableCell className={count}>{n(r.summary, "drafts")}</TableCell>
                <TableCell className={count}>{n(r.summary, "ordersSubmitted")}</TableCell>
                <TableCell className={count}>
                  {n(r.summary, "llmCalls")}
                  {Number(r.summary?.llmFailures) > 0 && <span className="text-warn"> ({String(r.summary?.llmFailures)} failed)</span>}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {runs.hasNextPage && (
        <Button variant="outline" size="sm" className="mt-4" disabled={runs.isFetchingNextPage} onClick={() => runs.fetchNextPage()}>
          {runs.isFetchingNextPage ? "Loading…" : "Older runs"}
        </Button>
      )}
    </>
  );
}
