import { Link } from "react-router-dom";
import { clock, day } from "@/lib/format";
import type { Api } from "@/trpc";
import { LevelMark } from "./bits";
import { CallLink } from "./LlmCall";

type Event = Api["log"]["events"]["items"][number];

const callIdOf = (data: unknown): number | null =>
  data && typeof data === "object" && "llmCallId" in data && typeof data.llmCallId === "number" ? data.llmCallId : null;
const hasData = (data: unknown): boolean => data !== null && typeof data === "object" && Object.keys(data).length > 0;

/** The audit trail as ruled lines: when, what kind, which stock, what happened, and the raw data behind it. */
export function EventList({ events, showRun = false, showDate = false }: { events: Event[]; showRun?: boolean; showDate?: boolean }) {
  return (
    <ol>
      {events.map((e) => {
        const callId = callIdOf(e.data);
        return (
          <li key={e.id} className="grid grid-cols-[auto_1fr] gap-x-3 border-b border-border py-2 first:pt-0 last:border-b-0 last:pb-0 sm:grid-cols-[7.5rem_1fr]">
            <div className="num pt-px text-xs whitespace-nowrap text-muted-foreground">
              {showDate && <span className="mr-1.5 hidden sm:inline">{day(e.ts)}</span>}
              {clock(e.ts)}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <LevelMark level={e.level} />
                <span className="num text-xs font-medium text-[#ffb27a]">{e.type}</span>
                {e.symbol &&
                  (e.thesisId ? (
                    <Link to={`/theses/${e.thesisId}`} className="num text-xs font-medium underline decoration-dotted underline-offset-2 hover:decoration-solid">
                      {e.symbol}
                    </Link>
                  ) : (
                    <span className="num text-xs font-medium">{e.symbol}</span>
                  ))}
                {showRun && e.runId !== null && (
                  <Link to={`/runs/${e.runId}`} className="num text-xs text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground">
                    run {e.runId}
                  </Link>
                )}
                {callId !== null && <CallLink id={callId} />}
              </div>
              <p className="mt-0.5 break-words">{e.message}</p>
              {hasData(e.data) && (
                <details className="mt-1">
                  <summary className="cursor-pointer text-xs text-muted-foreground select-none hover:text-foreground">data</summary>
                  <pre className="num mt-1 max-h-72 overflow-auto rounded-lg border bg-black/40 p-2.5 text-xs break-words whitespace-pre-wrap text-foreground/85">{JSON.stringify(e.data, null, 2)}</pre>
                </details>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
