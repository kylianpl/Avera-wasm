// app/report-config.js — playback report endpoints.
//
// Both paths are same-origin. The Go collector (tools/collector) implements
// /api/playback and /api/benchmark; server.mjs implements them for local dev.
// Set an absolute URL to send to another origin (must allow CORS).
export const PLAYBACK_ENDPOINT = "/api/playback";
export const BENCHMARK_ENDPOINT = "/api/benchmark";
export const LIVE_INTERVAL_MS = 10000;
