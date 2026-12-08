import type { Config } from "../config";

export interface Alerts {
  /** Sends a push notification. Never throws: an alert failing must not fail the run that raised it. */
  send(title: string, message: string, priority?: number): Promise<void>;
}

/** Gotify push notifications (POST {server}/message?token=…). A no-op when Gotify is not configured. */
export function createAlerts(
  config: Config["gotify"],
  fetchFn: typeof fetch = fetch,
  onError: (message: string) => void = (message) => console.error(message)
): Alerts {
  return {
    async send(title, message, priority = 5) {
      if (!config.url || !config.token) return;
      const url = `${config.url.replace(/\/+$/, "")}/message?token=${encodeURIComponent(config.token)}`;
      try {
        const res = await fetchFn(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title, message, priority }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) onError(`[alerts] gotify responded ${res.status} for "${title}"`);
      } catch (err) {
        onError(`[alerts] could not send "${title}": ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
