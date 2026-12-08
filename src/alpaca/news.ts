import type { Config } from "../config";
import { DATA_URL, createHttp } from "./http";
import type { NewsClient, NewsItem } from "./types";

type RawNews = { id: number; created_at: string; headline: string; summary: string; source: string; url: string; symbols: string[] };
type NewsPage = { news: RawNews[] | null; next_page_token: string | null };

const PAGE_SIZE = 50;

export function createNewsClient(cfg: Config["alpaca"], fetchFn: typeof fetch = fetch): NewsClient {
  const http = createHttp(cfg, fetchFn);
  return {
    async getNewsSince(sinceIso: string, maxItems: number): Promise<NewsItem[]> {
      const items: NewsItem[] = [];
      let pageToken: string | undefined;
      do {
        const page = await http<NewsPage>(DATA_URL, "/v1beta1/news", {
          query: { start: sinceIso, sort: "asc", limit: PAGE_SIZE, include_content: "false", page_token: pageToken },
        });
        for (const n of page.news ?? []) {
          items.push({
            id: n.id,
            createdAt: new Date(n.created_at).toISOString(),
            headline: n.headline ?? "",
            summary: n.summary ?? "",
            source: n.source ?? "",
            url: n.url ?? "",
            symbols: n.symbols ?? [],
          });
        }
        pageToken = page.next_page_token ?? undefined;
      } while (pageToken && items.length < maxItems);
      return items.slice(0, maxItems);
    },
  };
}
