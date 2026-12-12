// app/playback-report-core.mjs — pure helpers for the playback report.
//
// The player keeps a rolling 1 Hz history while a source is playing. This
// module turns that history + the current stats snapshot into a compact,
// human-readable text report (the JSON report embeds the same snapshot).

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function summarizeHistory(samples = []) {
  const xs = samples.filter((s) => s && typeof s === "object");
  if (!xs.length) return null;
  const values = (key) => xs.map((s) => num(s[key])).filter((v) => v !== null);
  const stat = (key) => {
    const a = values(key);
    if (!a.length) return null;
    const sorted = [...a].sort((x, y) => x - y);
    const sum = a.reduce((x, y) => x + y, 0);
    const pick = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
    return {
      n: a.length,
      min: sorted[0],
      max: sorted[sorted.length - 1],
      mean: sum / a.length,
      p95: pick(0.95),
    };
  };
  const first = xs[0];
  const last = xs[xs.length - 1];
  const seconds = Math.max(0, (num(last.t) - num(first.t)) / 1000);
  const ioDelta = (num(last.io) ?? 0) - (num(first.io) ?? 0);
  const dsDelta = (num(last.ds) ?? 0) - (num(first.ds) ?? 0);
  const dlDelta = (num(last.dl) ?? 0) - (num(first.dl) ?? 0);
  return {
    samples: xs.length,
    seconds,
    mediaStart: num(first.mt),
    mediaEnd: num(last.mt),
    fps: stat("fps"),
    avDriftMs: stat("av"),
    ringSeconds: stat("ring"),
    refillMs: stat("refill"),
    readRpcMs: stat("rpc"),
    videoQueue: stat("vq"),
    audioQueue: stat("aq"),
    videoBuffer: stat("vb"),
    decoderQueue: stat("dec"),
    staleDroppedDelta: dsDelta,
    lateDroppedDelta: dlDelta,
    ioBytesDelta: ioDelta,
    ioMbps: seconds > 0 ? (ioDelta * 8) / seconds / 1e6 : null,
    readAhead: stat("read"),
  };
}

function fmt(v, digits = 1) {
  const n = num(v);
  return n === null ? "—" : n.toFixed(digits);
}

function fmtMb(v, digits = 1) {
  const n = num(v);
  return n === null ? "—" : (n / 1048576).toFixed(digits);
}

function streamLine(s) {
  if (!s) return "—";
  const parts = [`#${s.index ?? "?"}`, s.codec ?? "?"];
  if (s.width && s.height) parts.push(`${s.width}x${s.height}`);
  if (s.channelCount) parts.push(`${s.channelCount}ch ${s.sampleRate ?? "?"}Hz`);
  if (s.title) parts.push(JSON.stringify(s.title));
  parts.push(s.selected ? "selected" : "");
  return parts.filter(Boolean).join(" ");
}

export function formatPlaybackText(snapshot = {}) {
  const s = snapshot;
  const lines = [];
  lines.push("AVera Player playback report");
  lines.push(`generated: ${s.generatedAt ?? "—"}`);
  lines.push(`playback id: ${s.report?.playbackId ?? "—"}`);
  lines.push(`test label: ${s.report?.testLabel || "—"}`);
  lines.push(`benchmark run: ${s.report?.benchmarkRunId || "—"}`);
  lines.push(`app: ${s.app?.version ?? "?"} (${s.app?.commit ?? "?"})`);
  lines.push(`page: ${s.app?.page ?? "—"}`);
  lines.push(
    `media: ${s.app?.playing ? "playing" : "paused"} ` +
      `at ${fmt(s.app?.time, 2)}s / ${fmt(s.app?.duration, 2)}s ` +
      `A/V offset ${fmt(s.app?.avOffsetMs, 0)} ms`,
  );
  lines.push(
    `decode flags: software ${s.app?.forceSW ? "forced" : "auto"} · ` +
      `WASM fallback ${s.app?.forceFallback ? "forced" : "auto"}`,
  );
  lines.push(
    `source: ${s.source?.kind ?? "?"} ${fmtMb(s.source?.sizeBytes)} MiB` +
      ` ${s.source?.url ?? ""}`,
  );
  lines.push(`video: ${streamLine(s.video?.stream ?? s.video)}`);
  lines.push(`audio: ${streamLine(s.audio?.stream ?? s.audio)}`);
  lines.push(`subtitles: ${streamLine(s.subtitles?.stream ?? s.subtitles)}`);
  const d = s.pipeline ?? {};
  lines.push(
    `demux: pos ${fmtMb(d.demuxPos)} MiB · read ${fmtMb(d.readAheadPos)} MiB` +
      ` · ${d.ioRequests ?? "?"} req · ${d.ioRetries ?? 0} retries` +
      ` · ${fmtMb(d.ioBytes)} MiB · ${fmt(d.ioMbps, 2)} Mb/s` +
      ` · read ${fmt(d.readRpcMs, 1)} ms (${d.readRpcs ?? "?"} RPCs)` +
      ` · eof ${d.eof ? "yes" : "no"}`,
  );
  const v = s.video ?? {};
  lines.push(
    `video stats: decoder ${v.decoder ?? "?"} state ${v.decoderState ?? "?"}` +
      ` · vQ ${v.packetQueue ?? "?"}/${v.queueTarget ?? "?"}` +
      ` · vBuf ${v.frameBuffer ?? "?"}/${v.frameMax ?? "?"}` +
      ` · decQ ${v.decoderQueue ?? "?"} · fed ${v.fed ?? "?"}/${v.out ?? "?"}` +
      ` · posted ${v.posted ?? "?"} drawn ${v.drawn ?? "?"}` +
      ` · drops ${v.droppedStale ?? "?"} stale / ${v.droppedLate ?? "?"} late` +
      ` · heavy ${v.heavySource ? "yes" : "no"}`,
  );
  const a = s.audio ?? {};
  lines.push(
    `audio stats: ring ${fmt(a.ringSeconds, 2)} s (min ${fmt(a.ringMinSeconds, 2)})` +
      ` · aQ ${a.packetQueue ?? "?"} · fed ${a.fed ?? "?"}/${a.out ?? "?"}` +
      ` · refill ${fmt(a.refillMs, 0)} ms · drift ${fmt(a.driftMs, 0)} ms` +
      ` · output latency ${a.outputLatencyMs ?? "?"} ms`,
  );
  const r = s.render ?? {};
  lines.push(
    `render: ${r.backend ?? "?"} · fps ${fmt(r.fps, 1)}` +
      ` · frame ${fmt(r.avgFrameTime, 1)} ms · draw ${fmt(r.drawMs, 1)} ms` +
      ` · drawn ${r.drawn ?? "?"} · in flight ${r.inFlight ?? "?"}`,
  );
  const sub = s.subtitles ?? {};
  lines.push(
    `subtitles: mode ${sub.mode ?? "none"} · packets ${sub.packets ?? "?"}` +
      ` · cues ${sub.cues ?? "?"} · backlog ${sub.backlog ?? "?"}` +
      ` · received/processed ${sub.received ?? "?"}/${sub.processed ?? "?"}`,
  );
  if (s.chapters?.length) {
    lines.push(`chapters: ${s.chapters.map((c) =>
      `${fmt(c.start, 1)}–${fmt(c.end, 1)}s ${JSON.stringify(c.title ?? "")}`).join(" | ")}`);
  }
  if (s.metadata && Object.keys(s.metadata).length) {
    lines.push(`metadata: ${Object.entries(s.metadata).map(([k, val]) => `${k}=${JSON.stringify(val)}`).join(" ")}`);
  }
  const summary = s.summary ?? summarizeHistory(s.history ?? []);
  if (summary) {
    lines.push("");
    lines.push(
      `summary: ${fmt(summary.seconds, 1)}s · ${summary.samples} samples` +
        ` · media ${fmt(summary.mediaStart, 1)}→${fmt(summary.mediaEnd, 1)}s`,
    );
    lines.push(
      `  fps mean ${fmt(summary.fps?.mean, 1)} min ${fmt(summary.fps?.min, 1)}` +
        ` · A/V drift mean ${fmt(summary.avDriftMs?.mean, 1)} ms (${fmt(summary.avDriftMs?.min, 1)}..${fmt(summary.avDriftMs?.max, 1)})`,
    );
    lines.push(
      `  ring min ${fmt(summary.ringSeconds?.min, 2)} s mean ${fmt(summary.ringSeconds?.mean, 2)}` +
        ` · refill max ${fmt(summary.refillMs?.max, 0)} ms` +
        ` · read RPC p95 ${fmt(summary.readRpcMs?.p95, 1)} ms`,
    );
    lines.push(
      `  queue max vQ ${fmt(summary.videoQueue?.max, 0)} aQ ${fmt(summary.audioQueue?.max, 0)}` +
        ` · vBuf max ${fmt(summary.videoBuffer?.max, 0)}` +
        ` · drops +${summary.staleDroppedDelta} stale / +${summary.lateDroppedDelta} late` +
        ` · I/O ${fmt(summary.ioBytesDelta / 1048576, 1)} MiB (${fmt(summary.ioMbps, 2)} Mb/s)`,
    );
  }
  lines.push("");
  lines.push("Full history (1 sample/s while playing; tabs are spreadsheet-friendly):");
  lines.push([
    "media_s", "av_ms", "avframe_ms", "mem_mb", "buf_mb", "vQ", "aQ", "subQ",
    "vBuf", "decQ", "ring_s", "refill_ms", "read_ms", "drops", "late",
    "vFed", "vOut", "aFed", "aOut", "io_mb", "req", "ret", "fps", "draw_ms", "vdec",
    "sub_mode", "sub_backlog",
  ].join("\t"));
  for (const x of s.history ?? []) {
    lines.push([
      fmt(x.mt, 2), fmt(x.av, 0), fmt(x.avf, 0), fmtMb(x.mem), fmtMb(x.buf),
      fmt(x.vq, 0), fmt(x.aq, 0), fmt(x.sq, 0), fmt(x.vb, 0), fmt(x.dec, 0),
      fmt(x.ring, 2), fmt(x.refill, 0), fmt(x.rpc, 0), fmt(x.ds, 0), fmt(x.dl, 0),
      fmt(x.vf, 0), fmt(x.vo, 0), fmt(x.af, 0), fmt(x.ao, 0), fmtMb(x.io),
      fmt(x.req, 0), fmt(x.ret, 0), fmt(x.fps, 1), fmt(x.rdraw, 1), x.vdec ?? "—",
      x.subMode ?? "—", fmt(x.subBacklog, 0),
    ].join("\t"));
  }
  return lines.join("\n");
}
