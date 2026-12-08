import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { FileText } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { clock, count, day } from "@/lib/format";
import { trpc } from "@/trpc";
import { Loading, Problem, Tag } from "./bits";

const OpenCall = createContext<(id: number) => void>(() => {});

/** Opens the full record of one model call from anywhere in the app. */
export const useOpenCall = () => useContext(OpenCall);

export function LlmCallProvider({ children }: { children: ReactNode }) {
  const [id, setId] = useState<number | null>(null);
  const open = useCallback((next: number) => setId(next), []);
  return (
    <OpenCall.Provider value={open}>
      {children}
      <Dialog open={id !== null} onOpenChange={(isOpen) => !isOpen && setId(null)}>
        <DialogContent className="flex max-h-[90dvh] flex-col gap-3 overflow-hidden sm:max-w-3xl">{id !== null && <CallBody id={id} />}</DialogContent>
      </Dialog>
    </OpenCall.Provider>
  );
}

function Block({ text }: { text: string | null }) {
  if (!text) return <p className="py-4 text-muted-foreground italic">Nothing was recorded.</p>;
  return <pre className="num max-h-[55dvh] overflow-auto rounded-lg border bg-black/40 p-3 text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground/85">{text}</pre>;
}

/** Prompts and answers are stored as written; JSON is re-indented only for reading. */
function pretty(text: string | null): string | null {
  if (!text) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function CallBody({ id }: { id: number }) {
  const call = trpc.log.llmCall.useQuery({ id });
  if (call.isLoading) {
    return (
      <>
        <DialogHeader>
          <DialogTitle className="text-lg font-semibold tracking-tight">Model call #{id}</DialogTitle>
          <DialogDescription>Loading the record.</DialogDescription>
        </DialogHeader>
        <Loading />
      </>
    );
  }
  if (!call.data) {
    return (
      <>
        <DialogHeader>
          <DialogTitle className="text-lg font-semibold tracking-tight">Model call #{id}</DialogTitle>
          <DialogDescription>The record could not be loaded.</DialogDescription>
        </DialogHeader>
        <Problem title="Could not load this call">{call.error?.message}</Problem>
      </>
    );
  }
  const c = call.data;
  return (
    <>
      <DialogHeader className="text-left">
        <DialogTitle className="text-lg font-semibold tracking-tight">
          Model call #{c.id} <span className="text-muted-foreground">· {c.purpose}</span>
          {c.symbol && <span className="text-muted-foreground"> · {c.symbol}</span>}
        </DialogTitle>
        <DialogDescription className="num text-xs">
          {day(c.ts)} {clock(c.ts)} · {c.provider} · {c.model}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap items-center gap-1.5">
        <Tag tone={c.ok ? "gain" : "loss"}>{c.ok ? "ok" : "failed"}</Tag>
        <Tag tone="muted">{c.tier}</Tag>
        <Tag tone="muted">{(c.latencyMs / 1000).toFixed(1)}s</Tag>
        {c.inputTokens !== null && <Tag tone="muted">{count(c.inputTokens)} in</Tag>}
        {c.outputTokens !== null && <Tag tone="muted">{count(c.outputTokens)} out</Tag>}
        {c.costUsd !== null && <Tag tone="muted">${c.costUsd.toFixed(4)}</Tag>}
      </div>
      {c.error && <Problem title="The call failed">{c.error}</Problem>}
      <Tabs defaultValue="user" className="min-h-0">
        <TabsList className="max-w-full justify-start overflow-x-auto">
          <TabsTrigger value="user">User prompt</TabsTrigger>
          <TabsTrigger value="system">System prompt</TabsTrigger>
          <TabsTrigger value="raw">Raw response</TabsTrigger>
          <TabsTrigger value="parsed">Parsed</TabsTrigger>
        </TabsList>
        <TabsContent value="user">
          <Block text={pretty(c.userPrompt)} />
        </TabsContent>
        <TabsContent value="system">
          <Block text={c.systemPrompt} />
        </TabsContent>
        <TabsContent value="raw">
          <Block text={pretty(c.rawResponse)} />
        </TabsContent>
        <TabsContent value="parsed">
          <Block text={c.parsed === null ? null : JSON.stringify(c.parsed, null, 2)} />
        </TabsContent>
      </Tabs>
    </>
  );
}

/** A small button that opens a model call. */
export function CallLink({ id, label = "model call" }: { id: number; label?: string }) {
  const open = useOpenCall();
  return (
    <button
      type="button"
      onClick={() => open(id)}
      className="num inline-flex items-center gap-1 rounded-md bg-white/[0.05] px-1.5 py-0.5 text-xs whitespace-nowrap text-link ring-1 ring-white/[0.06] hover:bg-white/[0.09] focus-visible:outline-2 focus-visible:outline-offset-2"
    >
      <FileText className="size-3" aria-hidden />
      {label} #{id}
    </button>
  );
}
