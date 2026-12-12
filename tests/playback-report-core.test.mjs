// tests/playback-report-core.test.mjs — playback report text/summary.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  summarizeHistory,
  formatPlaybackText,
} from "../app/playback-report-core.mjs";

const samples = [
  { t: 1000, mt: 0.0, av: 2, ring: 4.0, rpc: 20, ds: 0, dl: 0, io: 0, fps: 60, vq: 10, aq: 5, vb: 6, dec: 0 },
  { t: 2000, mt: 1.0, av: -1, ring: 3.5, rpc: 30, ds: 2, dl: 1, io: 1048576, fps: 58, vq: 20, aq: 9, vb: 8, dec: 2 },
  { t: 3000, mt: 2.0, av: 5, ring: 2.0, rpc: 80, ds: 5, dl: 1, io: 2097152, fps: 55, vq: 40, aq: 12, vb: 10, dec: 4 },
];

describe("playback report core", () => {
  it("summarizes the full history", () => {
    const s = summarizeHistory(samples);
    assert.equal(s.samples, 3);
    assert.equal(s.seconds, 2);
    assert.equal(s.mediaStart, 0);
    assert.equal(s.mediaEnd, 2);
    assert.equal(s.fps.mean, (60 + 58 + 55) / 3);
    assert.equal(s.fps.min, 55);
    assert.equal(s.ringSeconds.min, 2);
    assert.equal(s.readRpcMs.p95, 80);
    assert.equal(s.staleDroppedDelta, 5);
    assert.equal(s.lateDroppedDelta, 1);
    assert.equal(s.ioBytesDelta, 2097152);
    assert.equal(s.ioMbps, (2097152 * 8) / 2 / 1e6);
    assert.equal(summarizeHistory([]), null);
  });

  it("formats a readable text report with the full table", () => {
    const text = formatPlaybackText({
      generatedAt: "2026-12-12T00:00:00Z",
      report: { playbackId: "pid", testLabel: "4K BBB", benchmarkRunId: "bid" },
      app: { version: "v0.1.5", commit: "abc", playing: true, time: 1.5, duration: 10, avOffsetMs: 0, page: "https://x/app/" },
      source: { kind: "mp4", sizeBytes: 1024, url: "https://x/sample.mp4" },
      video: { stream: { index: 0, codec: "h264", width: 4000, height: 2250, selected: true }, decoder: "webcodecs", packetQueue: 10 },
      audio: { stream: { index: 1, codec: "aac", channelCount: 2, sampleRate: 48000, selected: true }, ringSeconds: 4 },
      subtitles: { mode: "ass", packets: 2, cues: 1, backlog: 0 },
      pipeline: { demuxPos: 100, readAheadPos: 200, ioRequests: 3, ioRetries: 0, ioBytes: 1024, ioMbps: 2, readRpcMs: 20, readRpcs: 3, eof: false },
      render: { backend: "webgl2", fps: 60, avgFrameTime: 16.6, drawn: 10, inFlight: 0 },
      chapters: [],
      metadata: {},
      summary: summarizeHistory(samples),
      history: samples,
    });
    assert.match(text, /AVera Player playback report/);
    assert.match(text, /playback id: pid/);
    assert.match(text, /test label: 4K BBB/);
    assert.match(text, /full history/i);
    assert.match(text, /media_s\tav_ms/);
    assert.match(text, /0\.00\t2\t/);
    assert.match(text, /summary: 2\.0s · 3 samples/);
  });
});
