import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { httpBatchLink } from "@trpc/client";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./index.css";
import { trpc } from "./trpc";
import App from "./App";

/** A 4xx answer (not found, bad input) will not change on a second try; anything else gets one retry. */
const retry = (failures: number, error: unknown): boolean => {
  const status = (error as { data?: { httpStatus?: number } } | null)?.data?.httpStatus;
  return failures < 1 && !(status !== undefined && status >= 400 && status < 500);
};
const queryClient = new QueryClient({ defaultOptions: { queries: { retry, refetchOnWindowFocus: true, staleTime: 5_000 } } });
const trpcClient = trpc.createClient({ links: [httpBatchLink({ url: "/trpc" })] });

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </QueryClientProvider>
    </trpc.Provider>
  </React.StrictMode>
);
