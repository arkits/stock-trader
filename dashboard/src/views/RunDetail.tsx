import { useParams } from "react-router-dom";
import { Link, morph } from "@/lib/nav";
import { Board, Empty, Figure, Loading, PageHeader, Problem, RunStatusTag, Section, Tag } from "@/components/bits";
import { RunTimeline } from "@/components/RunTimeline";
import { CallLink } from "@/components/LlmCall";
import { dateTime, duration } from "@/lib/format";
import { trpc } from "@/trpc";

const GATES: Record<string, string> = {
  open: "orders allowed",
  dry_run: "dry run: orders logged, not sent",
  kill_switch: "kill switch off: no orders",
  run_no_trade: "outside trading hours: no orders",
};

export function RunDetail() {
  const id = Number(useParams().id);
  const detail = trpc.runs.get.useQuery(
    { id },
    { enabled: Number.isInteger(id), refetchInterval: (query) => (query.state.data?.run.status === "running" ? 3_000 : false) }
  );
  if (!Number.isInteger(id) || detail.isError) {
    return (
      <>
        <PageHeader kicker={<Link to="/runs">← Runs</Link>} title="Run not found" />
        <Problem title="Could not load this run">{detail.error?.message}</Problem>
      </>
    );
  }
  // The title is known from the address, so it is there at once and can morph in from the runs list.
  if (!detail.data)
    return (
      <>
        <PageHeader kicker={<Link to="/runs">← Runs</Link>} title={`Run ${id}`} titleStyle={morph("run", id)} />
        <Loading />
      </>
    );
  const { run, events, llmCalls } = detail.data;
  const s = run.summary ?? {};
  const num = (key: string) => (typeof s[key] === "number" ? String(s[key]) : "–");
  const gate = typeof s.gate === "string" ? s.gate : null;

  return (
    <>
      <PageHeader
        kicker={
          <>
            <Link to="/runs" className="hover:text-foreground">← Runs</Link> · {run.kind} · scheduled {dateTime(run.scheduledFor)}
          </>
        }
        title={`Run ${run.id}`}
        titleStyle={morph("run", run.id)}
      >
        <RunStatusTag status={run.status} />
        {gate && <Tag tone={gate === "open" ? "gain" : "warn"}>{GATES[gate] ?? gate}</Tag>}
      </PageHeader>
      {run.error && <Problem title="This run stopped with an error">{run.error}</Problem>}

      <Board className="grid-cols-3 md:grid-cols-6">
        <Figure label="Took">{duration(run.startedAt, run.finishedAt)}</Figure>
        <Figure label="News">{num("newsInserted")}</Figure>
        <Figure label="Reviews">{num("reviews")}</Figure>
        <Figure label="Drafts">{num("drafts")}</Figure>
        <Figure label="Orders" hint={Number(s.rejections) > 0 ? `${num("rejections")} rejected by risk` : undefined}>{num("ordersSubmitted")}</Figure>
        <Figure label="Model calls" hint={Number(s.llmFailures) > 0 ? `${num("llmFailures")} failed` : undefined}>{String(llmCalls.length)}</Figure>
      </Board>

      <Section title="Timeline" aside={`${events.length} events · ${duration(run.startedAt, run.finishedAt)}`}>
        {events.length ? (
          <RunTimeline events={events} startedAt={run.startedAt} finishedAt={run.finishedAt} running={run.status === "running"} />
        ) : (
          <Empty>This run logged nothing.</Empty>
        )}
      </Section>

      <Section title="Model calls" aside="open one for its full prompt and answer">
        {llmCalls.length === 0 ? (
          <Empty>The model was not called in this run.</Empty>
        ) : (
          <ul>
            {llmCalls.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border py-2 first:pt-0 last:border-b-0 last:pb-0">
                <CallLink id={c.id} label={c.purpose} />
                {c.symbol && <span className="num text-xs font-medium">{c.symbol}</span>}
                <Tag tone="muted">{c.tier}</Tag>
                {!c.ok && <Tag tone="loss">failed</Tag>}
                <span className="num ml-auto text-xs text-muted-foreground">
                  {c.model} · {(c.latencyMs / 1000).toFixed(1)}s{c.costUsd !== null && ` · $${c.costUsd.toFixed(4)}`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}
