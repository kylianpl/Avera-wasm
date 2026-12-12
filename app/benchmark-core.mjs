// app/benchmark-core.mjs — pure helpers for the benchmark report.
//
// The benchmark page collects technical data only: no media URLs, no
// cookies, no credentials. `redact` drops sensitive-looking keys and caps
// strings so an accidental value cannot bloat or leak the report.

export const BENCHMARK_SCHEMA = 1;

const SENSITIVE_KEY =
  /(token|secret|password|passwd|authorization|cookie|credential|api[-_]?key|session[-_]?id)/i;

/** Summarize numeric samples (n, min, max, mean, median, p95). */
export function summarize(samples) {
  const xs = (samples ?? [])
    .filter((v) => v !== null && v !== undefined && v !== "")
    .map(Number)
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!xs.length) return null;
  const sum = xs.reduce((a, b) => a + b, 0);
  const pick = (p) => {
    const i = Math.min(xs.length - 1, Math.max(0, Math.ceil(p * xs.length) - 1));
    return xs[i];
  };
  return {
    n: xs.length,
    min: xs[0],
    max: xs[xs.length - 1],
    mean: sum / xs.length,
    median: pick(0.5),
    p95: pick(0.95),
  };
}

/** Round a number for display/report (keeps non-finite values out). */
export function round(value, digits = 2) {
  const v = Number(value);
  if (!Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/** Collapse control characters/whitespace and cap the length. */
export function sanitizeText(value, max = 200_000) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * Recursively clone a report value, drop sensitive-looking keys and cap
 * strings. Non-finite numbers become null; unknown types are discarded.
 */
export function redact(value, depth = 0) {
  if (depth > 10) return null;
  if (Array.isArray(value)) {
    return value.slice(0, 500).map((v) => redact(v, depth + 1));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(k)) continue;
      out[k] = redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "string") return sanitizeText(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value == null) return value;
  return null;
}

/**
 * Validate a report endpoint. Relative paths are resolved against `base`;
 * only http(s) URLs without embedded credentials are accepted.
 * Returns an absolute URL string, or "" when disabled/invalid.
 */
export function validateEndpoint(endpoint, base = "https://example.invalid/") {
  const raw = String(endpoint ?? "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (u.username || u.password) return "";
    return u.href;
  } catch {
    return "";
  }
}

/** Build the final report object (schema, id, timestamp, redacted data). */
export function makeReport({
  environment = null,
  capabilities = null,
  benchmarks = null,
  appVersion = null,
  comment = "",
  now = () => new Date(),
  id = null,
} = {}) {
  const created = now();
  const uuid = id ??
    globalThis.crypto?.randomUUID?.() ??
    `${created.getTime()}-${Math.random().toString(36).slice(2)}`;
  return redact({
    schema: BENCHMARK_SCHEMA,
    reportId: uuid,
    createdAt: created.toISOString(),
    page: "benchmark",
    app: appVersion,
    environment,
    capabilities,
    benchmarks,
    comment: sanitizeText(comment, 500),
  });
}
