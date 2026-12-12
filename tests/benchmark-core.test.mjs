// tests/benchmark-core.test.mjs — pure benchmark report helpers.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BENCHMARK_SCHEMA,
  summarize,
  round,
  sanitizeText,
  redact,
  validateEndpoint,
  makeReport,
} from "../app/benchmark-core.mjs";

describe("benchmark-core", () => {
  it("summarizes numeric samples", () => {
    assert.equal(summarize([]), null);
    assert.equal(summarize([null, undefined, "", "x"]), null);
    const only = summarize([1, "x", null]);
    assert.equal(only.n, 1);
    assert.equal(only.mean, 1);
    const s = summarize([4, 1, 3, 2]);
    assert.equal(s.n, 4);
    assert.equal(s.min, 1);
    assert.equal(s.max, 4);
    assert.equal(s.mean, 2.5);
    assert.equal(s.median, 2);
    assert.equal(s.p95, 4);
  });

  it("rounds finite numbers only", () => {
    assert.equal(round(1.2345, 2), 1.23);
    assert.equal(round(1.2355, 2), 1.24);
    assert.equal(round(Infinity), null);
    assert.equal(round(NaN), null);
  });

  it("sanitizes control characters and caps strings", () => {
    assert.equal(sanitizeText(" a\n\tb  "), "a b");
    assert.equal(sanitizeText("x".repeat(20), 5), "xxxxx");
    assert.equal(sanitizeText(null), "");
  });

  it("drops sensitive keys and non-finite numbers", () => {
    const r = redact({
      browser: "Firefox",
      token: "secret",
      nested: { password: "x", githubToken: "y", keep: 1 },
      value: Infinity,
      list: [1, "two", null],
    });
    assert.equal(r.browser, "Firefox");
    assert.equal(r.token, undefined);
    assert.deepEqual(r.nested, { keep: 1 });
    assert.equal(r.value, null);
    assert.deepEqual(r.list, [1, "two", null]);
  });

  it("validates endpoints", () => {
    assert.equal(validateEndpoint("", "https://a.test/"), "");
    assert.equal(validateEndpoint("/api/benchmark", "https://a.test/x"), "https://a.test/api/benchmark");
    assert.equal(validateEndpoint("https://collector.test/r", "https://a.test/"), "https://collector.test/r");
    assert.equal(validateEndpoint("http://collector.test/r", "https://a.test/"), "http://collector.test/r");
    assert.equal(validateEndpoint("javascript:alert(1)", "https://a.test/"), "");
    assert.equal(validateEndpoint("data:text/plain,x", "https://a.test/"), "");
    assert.equal(validateEndpoint("ftp://collector.test/r", "https://a.test/"), "");
    assert.equal(validateEndpoint("https://user:pass@collector.test/r", "https://a.test/"), "");
  });

  it("builds a redacted report", () => {
    const report = makeReport({
      environment: { userAgent: "UA", token: "nope" },
      capabilities: { video: [] },
      benchmarks: { render: [{ fps: 60 }] },
      appVersion: { version: "v0.1.2", commit: "abc" },
      comment: " 4K test \n ",
      now: () => new Date("2026-12-12T00:00:00Z"),
      id: "fixed-id",
    });
    assert.equal(report.schema, BENCHMARK_SCHEMA);
    assert.equal(report.reportId, "fixed-id");
    assert.equal(report.createdAt, "2026-12-12T00:00:00.000Z");
    assert.equal(report.page, "benchmark");
    assert.equal(report.comment, "4K test");
    assert.equal(report.environment.token, undefined);
    assert.equal(report.app.version, "v0.1.2");
  });
});
