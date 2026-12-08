/** How long a stop signal waits for the run under way. Docker must be given at least this long (see README). */
export const SHUTDOWN_GRACE_MS = 5 * 60_000;

/**
 * Builds the SIGTERM/SIGINT handler: stop scheduling, let the run under way finish so it does not stop half-way through
 * placing orders, then exit. A run that is still going at the timeout is abandoned; the next run's reconcile tidies up.
 */
export function createShutdown(deps: {
  runner: { stop(): void; idle(): Promise<void> };
  exit: (code: number) => void;
  timeoutMs?: number;
  log?: (line: string) => void;
}): () => Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  let shutting: Promise<void> | null = null;
  return () => {
    shutting ??= (async () => {
      deps.runner.stop();
      log(JSON.stringify({ type: "server.stopping", message: "waiting for the run under way, if any" }));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), deps.timeoutMs ?? SHUTDOWN_GRACE_MS)));
      const late = await Promise.race([deps.runner.idle().then(() => false), timedOut]);
      clearTimeout(timer);
      log(JSON.stringify({ type: "server.stopped", message: late ? "a run was still going and was abandoned" : "clean stop" }));
      deps.exit(late ? 1 : 0);
    })();
    return shutting;
  };
}
