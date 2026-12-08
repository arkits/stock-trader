import type { Config } from "../config";
import { AlpacaError } from "./types";

export const DATA_URL = "https://data.alpaca.markets";

export type RequestOptions = {
  method?: "GET" | "POST" | "DELETE";
  query?: Record<string, string | number | undefined>;
  body?: unknown;
};

export type AlpacaHttp = <T>(base: string, path: string, opts?: RequestOptions) => Promise<T>;

const TIMEOUT_MS = 20_000;

/** One authenticated JSON request. Non-2xx throws AlpacaError carrying the status. */
export function createHttp(cfg: Config["alpaca"], fetchFn: typeof fetch = fetch): AlpacaHttp {
  return async <T>(base: string, path: string, opts: RequestOptions = {}): Promise<T> => {
    const url = new URL(base.replace(/\/+$/, "") + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

    const headers: Record<string, string> = {
      "APCA-API-KEY-ID": cfg.keyId,
      "APCA-API-SECRET-KEY": cfg.secretKey,
      Accept: "application/json",
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";

    let res: Response;
    try {
      res = await fetchFn(url.href, {
        method: opts.method ?? "GET",
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new AlpacaError(0, `${opts.method ?? "GET"} ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }

    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 300);
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? message;
      } catch {
        // body was not JSON; keep the raw text
      }
      throw new AlpacaError(res.status, `${opts.method ?? "GET"} ${path} → ${res.status}: ${message}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  };
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
