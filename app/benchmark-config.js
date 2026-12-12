// app/benchmark-config.js — where the benchmark report is sent.
//
// A relative path is same-origin. Leave it empty to disable the "Send
// report" button entirely (download/copy still work).
//
// server.mjs implements POST /api/benchmark for local/self-hosted use. The
// public demo is usually behind a static server (Caddy); to collect reports
// there, proxy /api/benchmark to a small service or run server.mjs behind it.
export const BENCHMARK_ENDPOINT = "/api/benchmark";
