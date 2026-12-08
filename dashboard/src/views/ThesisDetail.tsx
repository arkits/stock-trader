import { useParams } from "react-router-dom";
import { Link, morph } from "@/lib/nav";
import { ExternalLink } from "lucide-react";
import { Board, Delta, Empty, Figure, Loading, PageHeader, Problem, Section, Tag } from "@/components/bits";
import { CallLink } from "@/components/LlmCall";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { dateTime, price, tradeReturn } from "@/lib/format";
import { trpc, type Api } from "@/trpc";

type Detail = Api["theses"]["get"];
type Version = Detail["versions"][number];

const FIELDS: Array<{ key: keyof Version; label: string; show: (v: Version) => string }> = [
  { key: "catalyst", label: "catalyst", show: (v) => v.catalyst },
  { key: "rationale", label: "rationale", show: (v) => v.rationale },
  { key: "horizon", label: "horizon", show: (v) => v.horizon },
  { key: "reviewBy", label: "review by", show: (v) => v.reviewBy },
  { key: "entryMaxPrice", label: "buy below", show: (v) => price(v.entryMaxPrice) },
  { key: "targetPrice", label: "target", show: (v) => price(v.targetPrice) },
  { key: "stopPrice", label: "stop", show: (v) => price(v.stopPrice) },
  { key: "confidence", label: "confidence", show: (v) => v.confidence.toFixed(2) },
  { key: "invalidation", label: "invalidation", show: (v) => v.invalidation.join("; ") },
  { key: "newsIds", label: "linked news", show: (v) => `${v.newsIds.length} items` },
];
const changedFields = (prev: Version, next: Version) => FIELDS.filter((f) => JSON.stringify(prev[f.key]) !== JSON.stringify(next[f.key]));

function Verdict({ verdict, action }: { verdict: string; action: string }) {
  return (
    <>
      <Tag tone={verdict === "retire" ? "loss" : verdict === "revise" ? "warn" : "muted"}>{verdict}</Tag>
      {action !== "none" && <Tag>{action}</Tag>}
    </>
  );
}

export function ThesisDetail() {
  const id = Number(useParams().id);
  const detail = trpc.theses.get.useQuery({ id }, { enabled: Number.isInteger(id), refetchInterval: 30_000 });
  // While the thesis loads, its symbol may already be known from the theses list, so the title can morph in.
  const known = trpc.useUtils().theses.list.getData({})?.find((t) => t.id === id)?.symbol;
  if (!Number.isInteger(id) || detail.isError) {
    return (
      <>
        <PageHeader kicker={<Link to="/theses">← Theses</Link>} title="Thesis not found" />
        <Problem title="Could not load this thesis">{detail.error?.message}</Problem>
      </>
    );
  }
  if (!detail.data)
    return (
      <>
        {known && <PageHeader kicker={<Link to="/theses">← Theses</Link>} title={<span className="num">{known}</span>} titleStyle={morph("thesis", id)} />}
        <Loading />
      </>
    );
  const { thesis, versions, reviews, news, orders, lesson } = detail.data;
  const c = thesis.current;
  const result = tradeReturn(thesis.entryPrice, thesis.exitPrice);

  return (
    <>
      <PageHeader
        kicker={
          <>
            <Link to="/theses" className="hover:text-foreground">← Theses</Link> · #{thesis.id} · opened {dateTime(thesis.createdAt)}
          </>
        }
        title={<span className="num">{thesis.symbol}</span>}
        titleStyle={morph("thesis", thesis.id)}
      >
        <Tag tone={thesis.status === "active" ? "gain" : thesis.status === "watching" ? "accent" : "muted"}>{thesis.status}</Tag>
        <Tag tone="muted">{c.horizon}</Tag>
        {thesis.closeReason && <Tag tone="muted">{thesis.closeReason.replace("_", " ")}</Tag>}
      </PageHeader>

      <Board className="grid-cols-2 sm:grid-cols-3 lg:grid-cols-6">
        <Figure label="Confidence">{c.confidence.toFixed(2)}</Figure>
        <Figure label="Buy below">{price(c.entryMaxPrice)}</Figure>
        <Figure label="Target">{price(c.targetPrice)}</Figure>
        <Figure label="Stop" hint={thesis.entryStopPrice !== null && thesis.entryStopPrice !== c.stopPrice ? `entered with ${price(thesis.entryStopPrice)}` : undefined}>
          {price(c.stopPrice)}
        </Figure>
        <Figure label="Entry" hint={thesis.enteredAt ? dateTime(thesis.enteredAt) : "not bought"}>
          {thesis.entryPrice === null ? "–" : `${price(thesis.entryPrice)}`}
        </Figure>
        {thesis.status === "closed" ? (
          <Figure label="Result" hint={thesis.exitPrice !== null ? `sold at ${price(thesis.exitPrice)}` : undefined}>
            <Delta value={result} />
          </Figure>
        ) : (
          <Figure label="Shares" hint={thesis.adds ? "one add used" : undefined}>{thesis.qty}</Figure>
        )}
      </Board>

      {lesson && (
        <Section title="Post-mortem" aside={`${lesson.outcome.replace("_", " ")} · written ${dateTime(lesson.createdAt)}`}>
          <div className="border-l-2 border-glow/60 pl-4">
            <p className="prose-serif text-[15px] font-medium text-pretty">{lesson.lesson}</p>
            <dl className="mt-4 grid gap-x-8 gap-y-3 sm:grid-cols-2">
              <div>
                <dt className="label">Expected</dt>
                <dd className="mt-1 text-pretty">{lesson.expected}</dd>
              </div>
              <div>
                <dt className="label">Happened</dt>
                <dd className="mt-1 text-pretty">{lesson.happened}</dd>
              </div>
            </dl>
            <div className="num mt-4 flex flex-wrap gap-x-6 gap-y-1 text-xs">
              <span>return <Delta value={lesson.returnPct} /></span>
              <span>against SPY <Delta value={lesson.vsSpyPct} /></span>
              <span>held {lesson.holdingDays === null ? "–" : `${lesson.holdingDays.toFixed(1)} days`}</span>
            </div>
          </div>
        </Section>
      )}

      <Section title="The thesis" aside={`version ${thesis.currentVersion} · review by ${c.reviewBy}`}>
        <div className="grid gap-x-10 gap-y-6 md:grid-cols-[1fr_18rem]">
          <div className="min-w-0 space-y-4">
            <div>
              <div className="label mb-1">Catalyst</div>
              <p className="prose-serif text-pretty">{c.catalyst}</p>
            </div>
            <div>
              <div className="label mb-1">Why it should rise</div>
              <p className="prose-serif text-pretty">{c.rationale}</p>
            </div>
          </div>
          <div>
            <div className="label mb-1">Wrong if</div>
            <ul className="space-y-1.5">
              {c.invalidation.map((line) => (
                <li key={line} className="rounded-md border border-loss/20 bg-loss/[0.06] px-2.5 py-1.5 text-[13px] text-pretty">{line}</li>
              ))}
            </ul>
          </div>
        </div>
      </Section>

      <Section title="Reviews" aside={`${reviews.length} so far · newest first`}>
        {reviews.length === 0 ? (
          <Empty>Not reviewed yet. Every run reviews every open thesis.</Empty>
        ) : (
          <ol>
            {reviews.map((r) => (
              <li key={r.id} className="grid gap-x-4 gap-y-1 border-b border-border py-3 first:pt-0 last:border-b-0 last:pb-0 sm:grid-cols-[8.5rem_1fr]">
                <div className="num text-xs text-muted-foreground">
                  <div>{dateTime(r.ts)}</div>
                  <div className="mt-0.5">at {price(r.price)}</div>
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Verdict verdict={r.verdict} action={r.action} />
                    <Tag tone="muted">{r.tier}</Tag>
                    <span className="num text-xs text-muted-foreground">conf. {r.confidence.toFixed(2)}</span>
                    {r.resultingVersion !== null && <span className="num text-xs text-muted-foreground">→ v{r.resultingVersion}</span>}
                    <Link to={`/runs/${r.runId}`} className="num text-xs text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground">run {r.runId}</Link>
                    <CallLink id={r.llmCallId} />
                  </div>
                  <p className="mt-1.5 text-pretty"><span className="text-muted-foreground">Changed: </span>{r.whatChanged}</p>
                  <p className="mt-0.5 text-pretty"><span className="text-muted-foreground">Decision: </span>{r.reason}</p>
                </div>
              </li>
            ))}
          </ol>
        )}
      </Section>

      <Section title="Version history" aside={`${versions.length} ${versions.length === 1 ? "version" : "versions"}`}>
        <ol>
          {[...versions].reverse().map((v) => {
            const prev = versions.find((p) => p.version === v.version - 1);
            const changed = prev ? changedFields(prev, v) : [];
            return (
              <li key={v.id} className="grid gap-x-4 gap-y-1 border-b border-border py-3 first:pt-0 last:border-b-0 last:pb-0 sm:grid-cols-[8.5rem_1fr]">
                <div className="num text-xs text-muted-foreground">
                  <div className="text-sm font-medium text-foreground">v{v.version}</div>
                  <div>{dateTime(v.createdAt)}</div>
                </div>
                <div className="min-w-0">
                  {!prev ? (
                    <p className="text-muted-foreground">First written{v.runId !== null && <> in <Link to={`/runs/${v.runId}`} className="underline decoration-dotted underline-offset-2">run {v.runId}</Link></>}.</p>
                  ) : changed.length === 0 ? (
                    <p className="text-muted-foreground">No field changed.</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {changed.map((f) => (
                        <li key={f.key} className="grid gap-x-3 sm:grid-cols-[6.5rem_1fr]">
                          <span className="label pt-0.5">{f.label}</span>
                          <span className="min-w-0 text-pretty">
                            <span className="text-muted-foreground line-through decoration-1">{f.show(prev)}</span>
                            <span className="mx-1.5 text-muted-foreground">→</span>
                            <span className="font-medium">{f.show(v)}</span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </Section>

      <Section title="News behind it" aside={`${news.length} linked`}>
        {news.length === 0 ? (
          <Empty>No headline is linked. A position found at the broker is adopted without one.</Empty>
        ) : (
          <ul>
            {news.map((n) => (
              <li key={n.id} className="border-b border-border py-2.5 first:pt-0 last:border-b-0 last:pb-0">
                <a href={n.url} target="_blank" rel="noreferrer" className="text-[14px] leading-snug font-medium hover:text-link">
                  {n.headline} <ExternalLink className="inline size-3 align-baseline text-muted-foreground" aria-hidden />
                </a>
                {n.summary && <p className="mt-0.5 line-clamp-2 text-muted-foreground">{n.summary}</p>}
                <div className="num mt-1 text-xs text-muted-foreground">{n.source} · {dateTime(n.createdAt)}</div>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Orders" aside={`${orders.length} sent`}>
        {orders.length === 0 ? (
          <Empty>No order has been sent for this thesis.</Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                {["Sent", "Role", "Order", "Status", "Filled"].map((h, i) => (
                  <TableHead key={h} className={`h-9 px-2 first:pl-0 ${i === 4 ? "text-right" : ""}`}>{h}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {orders.map((o) => (
                <TableRow key={o.id}>
                  <TableCell className="num px-2 py-2 pl-0 text-xs whitespace-nowrap text-muted-foreground">{dateTime(o.submittedAt)}</TableCell>
                  <TableCell className="px-2 py-2">{o.role}</TableCell>
                  <TableCell className="num px-2 py-2 whitespace-nowrap">
                    {o.side} {o.qty} {o.type}
                    {o.limitPrice !== null && ` ${price(o.limitPrice)}`}
                    {o.stopPrice !== null && ` ${price(o.stopPrice)}`}
                  </TableCell>
                  <TableCell className="px-2 py-2"><Tag tone={o.status === "filled" ? "gain" : o.status === "rejected" ? "loss" : "muted"}>{o.status}</Tag></TableCell>
                  <TableCell className="num px-2 py-2 text-right whitespace-nowrap">{o.filledQty > 0 ? `${o.filledQty} @ ${price(o.filledAvgPrice)}` : "–"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>
    </>
  );
}
