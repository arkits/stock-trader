import * as Sentry from "@sentry/bun";

/** The parts of a stored event that a Sentry report needs. */
export type ReportableEvent = {
  /** The mirror account it happened in. Absent for the main account. */
  account?: string;
  runId: number | null;
  type: string;
  level: "info" | "warn" | "error";
  symbol: string | null;
  thesisId: number | null;
  message: string;
  data: unknown;
};

const FLUSH_MS = 2_000;
const HEARTBEAT_MINUTES = 15;

/** True once reporting is on in production: a development server that stops must not look like the bot going down. */
let heartbeatOn = false;
let lastBeat: number | null = null;

/**
 * Starts Sentry when SENTRY_DSN is set; without it every function here does nothing. Reads the environment itself so it
 * can run before loadConfig, and a bad config is reported too. Returns whether reporting is on.
 *
 * The integrations are listed by hand. The SDK's defaults also record request headers, outgoing URLs and console output,
 * which here would include the dashboard password and the Gotify token.
 */
export function initMonitoring(env: Record<string, string | undefined> = process.env): boolean {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return false;
  const environment = env.SENTRY_ENVIRONMENT?.trim() || env.NODE_ENV || "development";
  heartbeatOn = environment === "production";
  Sentry.init({
    dsn,
    environment,
    release: env.GIT_REV || undefined, // set by Dokku to the deployed commit
    // Every run: there are about 26 a day with some 25 model calls each, far below the plan's span quota.
    tracesSampleRate: 1,
    defaultIntegrations: false,
    integrations: [
      Sentry.eventFiltersIntegration(),
      Sentry.functionToStringIntegration(),
      Sentry.linkedErrorsIntegration(),
      Sentry.contextLinesIntegration(),
      Sentry.nodeContextIntegration(),
      Sentry.onUncaughtExceptionIntegration({ exitEvenIfOtherHandlersAreRegistered: true }),
      // "strict" exits, as Bun does on its own. The SDK's default only warns, and would leave a broken bot running.
      Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
    ],
    enableRuntimeChannelInjection: false,
  });
  return true;
}

/** Sends a stored event. With the error behind it, Sentry gets the exception and its stack; otherwise a message. */
export function reportEvent(e: ReportableEvent, error?: unknown): void {
  Sentry.withScope((scope) => {
    scope.setLevel(e.level === "warn" ? "warning" : e.level);
    scope.setTag("type", e.type);
    if (e.account) scope.setTag("account", e.account);
    if (e.symbol !== null) scope.setTag("symbol", e.symbol);
    if (e.runId !== null) scope.setTag("runId", e.runId);
    scope.setContext("event", { message: e.message, thesisId: e.thesisId, data: e.data });
    if (error instanceof Error) {
      Sentry.captureException(error);
      return;
    }
    // Messages carry symbols and prices, so without this every occurrence would open its own issue.
    scope.setFingerprint(e.account ? [e.type, e.account] : [e.type]);
    Sentry.captureMessage(`${e.type}: ${e.message}`);
  });
}

/** Sends a stored event as a log line, searchable by its fields. Inside a run it joins that run's trace. */
export function logEvent(e: ReportableEvent): void {
  Sentry.logger[e.level](`${e.type}: ${e.message}`, {
    type: e.type,
    ...(e.account ? { account: e.account } : {}),
    ...(e.symbol === null ? {} : { symbol: e.symbol }),
    ...(e.runId === null ? {} : { runId: e.runId }),
    ...(e.thesisId === null ? {} : { thesisId: e.thesisId }),
    ...(e.data === null || e.data === undefined ? {} : { data: JSON.stringify(e.data) }),
  });
}

/** Gives everything `fn` starts, including work it leaves behind, a trace of its own. */
export function inNewTrace<T>(fn: () => T): T {
  return Sentry.withIsolationScope(() => Sentry.startNewTrace(fn));
}

/** Times one pipeline run. */
export function traceRun<T>(run: { id: number; kind: string }, fn: () => Promise<T>): Promise<T> {
  return Sentry.startSpan({ name: `run ${run.kind}`, op: "bot.run", attributes: { runId: run.id } }, fn);
}

/** Times one model call and records its tokens. Prompts and answers stay in the database. */
export function traceModelCall<T extends { model: string; usage: { inputTokens: number | null; outputTokens: number | null } }>(
  call: { provider: string; model: string; purpose: string; tier: string; symbol: string | null },
  fn: () => Promise<T>
): Promise<T> {
  return Sentry.startSpan(
    {
      name: `chat ${call.model}`,
      op: "gen_ai.chat",
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": call.provider === "claude-sdk" ? "anthropic" : call.provider,
        "gen_ai.request.model": call.model,
        "gen_ai.agent.name": call.purpose,
        tier: call.tier,
        symbol: call.symbol ?? undefined,
      },
    },
    async (span) => {
      try {
        const res = await fn();
        span.setAttributes({
          "gen_ai.response.model": res.model,
          "gen_ai.usage.input_tokens": res.usage.inputTokens ?? undefined,
          "gen_ai.usage.output_tokens": res.usage.outputTokens ?? undefined,
        });
        return res;
      } catch (err) {
        const kind = (err as { kind?: unknown } | null)?.kind;
        span.setAttribute("error.type", typeof kind === "string" ? kind : "other");
        throw err;
      }
    }
  );
}

/**
 * Tells Sentry the scheduler is alive; call it on every poll. Sentry alerts when the check-ins stop. It follows the
 * process, not the runs, which pause for nights, weekends and holidays.
 */
export function heartbeat(now: Date = new Date()): void {
  if (!heartbeatOn) return;
  if (lastBeat !== null && now.getTime() - lastBeat < HEARTBEAT_MINUTES * 60_000) return;
  lastBeat = now.getTime();
  Sentry.captureCheckIn(
    { monitorSlug: "stock-trader-heartbeat", status: "ok" },
    // The margin covers a deploy, which waits up to five minutes for a run to finish before it swaps the container.
    { schedule: { type: "interval", value: HEARTBEAT_MINUTES, unit: "minute" }, checkinMargin: 10, failureIssueThreshold: 1, recoveryThreshold: 1 }
  );
}

/** Sends an error that has no stored event, such as a failed API call. */
export function reportError(error: unknown, tags: Record<string, string> = {}): void {
  Sentry.captureException(error, { tags });
}

/** Waits briefly for queued reports to leave. Call before exiting. */
export async function flushMonitoring(): Promise<void> {
  await Sentry.flush(FLUSH_MS);
}
