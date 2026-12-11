// app/demux-worker.js — Slice 2 Phase 3: isolated demux.
// Owns CompatLib + HTTP I/O (per-block Range + sequential read-ahead via
// stream) + read position. Talks to the decode
// worker over RPC (open/read/seek/close) on a MessagePort, transferable packets.
// No presentation/decoding decisions here: a plain producer.
import { CompatLib } from "../packages/demux-compat/src/compat.js";
import {
  ff_init_demuxer_file,
  ff_read_frame_multi,
  av_seek_frame,
  AVERROR_EOF,
} from "../packages/demux-compat/src/compat.js";

let lib = null;
let session = null;
let streams = [];
let url = null;
let sourceBlob = null;
let sourceName = null;
let generation = 0;
let abort = null;
let rangePromises = new Map();
let port = null;
// Bad Apple-style ASS tracks emit ~300 tiny events/s. Returning thousands of
// buffers in a single read RPC stalled the A/V pipeline (3+ s reads). Keep a
// small rolling subtitle batch instead.
const SUB_BATCH_MAX = 200;
let pendingSubtitles = [];

// I/O counters (diagnostic): bytes actually received from the network, requests,
// time spent waiting on HTTP. Exposed by the RPC op "stats".
let ioBytes = 0;
let ioRequests = 0;
let ioMillis = 0;
let ioStartedAt = 0;
let ioRetries = 0; // timeouts/retries (diagnostic: flaky server/connection)

// Sequential read-ahead (Streams API, opportunistic): during playback
// the demuxer advances monotonically, so an open GET (Range `N-`)
// streams the following blocks in a single round trip instead of one RTT per
// Range block. Range remains the source of truth (probe, seeks, re-reads,
// fallback if the stream fails): the stream only feeds the same cache
// of blocks ahead, bounded by READAHEAD_BLOCKS.
// Discipline: pause as soon as read-ahead is sufficient (natural backpressure — we no
// longer pull the reader), cancel on any non-sequential jump / open / close.
const READAHEAD_BLOCKS = 8;
let seqGen = -1;        // active pump generation (or -1: none)
let seqEpoch = 0;       // incremented on every (re)start/cancel
let seqPumping = false; // a pump is running (may be capped/paused)
let seqReader = null;   // active reader (for cancel)
let seqNext = 0n;       // next absolute offset to feed
let seqBaseBlock = 0;   // first block covered by the current pump
let demandBlock = -1;   // last explicitly requested block (feedTrigger)
let seqFails = 0;       // consecutive stream failures (pure Range fallback beyond)
const SEQ_MAX_FAILS = 3;

/** read() with timeout: a stalled HTTP stream must not freeze the read-ahead. */
function readWithTimeout(reader, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("stream timeout")), ms);
    reader.read().then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

function seqCancel() {
  seqEpoch++;
  seqPumping = false;
  try { seqReader?.cancel(); } catch {}
  seqReader = null;
}

async function seqPump(fromOff, gen, epoch) {
  if (sourceBlob) return; // local file: block reader slices the Blob
  seqPumping = true;
  seqReader = null;
  try {
    const size = lib.vfs.get(sourceName)?.size ?? 0n;
    if (fromOff >= size) return;
    // Bounded window, not `bytes=N-`: Firefox/Necko may buffer the whole
    // rest of a multi-GB file before the reader is cancelled
    // (observed: ~4 GB of parent RSS in a few seconds on a 4 GB MKV/MP4).
    // A READAHEAD_BLOCKS window keeps the prefetch bounded; the
    // next trigger resumes at the following block.
    const windowEnd = fromOff + BigInt(READAHEAD_BLOCKS * BLOCK) - 1n;
    const end = windowEnd < size - 1n ? windowEnd : size - 1n;
    const resp = await fetch(url, {
      headers: { Range: `bytes=${fromOff}-${end}` },
      signal: abort?.signal,
    });
    if (gen !== generation || epoch !== seqEpoch) return;
    if ((!resp.ok && resp.status !== 206) || !resp.body) {
      if (resp.status !== 206) throw new Error(`HTTP ${resp.status} for stream ${fromOff}-${end}`);
      return;
    }
    let base = fromOff;
    if (resp.status === 200) {
      if (fromOff !== 0n) return; // Range ignored: per-block Range covers it
      base = 0n;
    }
    ioRequests++;
    const reader = resp.body.getReader();
    seqReader = reader;
    seqNext = base;
    seqBaseBlock = Math.floor(Number(base) / BLOCK);
    let carry = new Uint8Array(0);
    const push = (a, b) => {
      const nv = new Uint8Array(a.length + b.length);
      nv.set(a); nv.set(b, a.length);
      return nv;
    };
    for (;;) {
      if (gen !== generation || epoch !== seqEpoch) return;
      const sizeNow = lib.vfs.get(sourceName)?.size ?? 0n;
      // Enough read-ahead: pause (the next sequential trigger will resume).
      if (seqNext >= BigInt(demandBlock + 1 + READAHEAD_BLOCKS) * BigInt(BLOCK) ||
          seqNext >= sizeNow) return;
      let rd;
      try {
        rd = await readWithTimeout(reader, 6000);
      } catch (e) {
        if (e?.name === "AbortError") return;
        if (String(e?.message ?? "") === "stream timeout") ioRetries++;
        throw e;
      }
      if (gen !== generation || epoch !== seqEpoch) return;
      if (rd.done) return;
      if (!rd.value?.length) continue;
      ioBytes += rd.value.length;
      carry = push(carry, rd.value);
      // Split the aligned blocks covered by [seqNext, seqNext+carry).
      for (;;) {
        const blockStart = Math.floor(Number(seqNext) / BLOCK) * BLOCK;
        const blockEnd = Math.min(blockStart + BLOCK, Number(sizeNow));
        const haveTo = Number(seqNext) + carry.length;
        // EOF / jump past the end: nothing to split. Without this guard,
        // take ≤ 0 spun the loop idle (100 % CPU → frozen RPCs).
        if (blockEnd <= Number(seqNext) || haveTo < blockEnd) break;
        const take = blockEnd - Number(seqNext);
        if (take <= 0) break;
        const piece = carry.subarray(0, take);
        carry = carry.subarray(take);
        seqNext += BigInt(take);
        try {
          await lib.ff_block_reader_dev_send(sourceName, blockStart, piece);
        } catch {}
        if (gen !== generation || epoch !== seqEpoch) return;
      }
      // Memory guard: carry holds only a block remainder (< 1 MiB).
      if (carry.length > BLOCK) {
        const blockStart = Math.floor(Number(seqNext) / BLOCK) * BLOCK;
        const sizeNow2 = lib.vfs.get(sourceName)?.size ?? 0n;
        const blockEnd = Math.min(blockStart + BLOCK, Number(sizeNow2));
        const take = Math.min(carry.length, blockEnd - Number(seqNext));
        if (take > 0 && blockEnd > Number(seqNext)) {
          try {
            await lib.ff_block_reader_dev_send(sourceName, blockStart, carry.subarray(0, take));
          } catch {}
          carry = carry.subarray(take);
          seqNext += BigInt(take);
        } else {
          carry = new Uint8Array(0);
        }
      }
    }
  } catch (e) {
    if (e?.name !== "AbortError" && gen === generation && epoch === seqEpoch) {
      console.debug("[demux] seq stream failed:", String(e?.message ?? e));
      seqFails++;
    }
  } finally {
    if (epoch === seqEpoch) seqPumping = false;
    if (seqReader) { try { seqReader.cancel(); } catch {} seqReader = null; }
  }
}

function seqKick(blockStartBytes, gen) {
  if (seqFails >= SEQ_MAX_FAILS) return; // pure Range fallback for this generation
  // blockStartBytes is a byte offset → we reason in block indexes.
  const blockIdx = Math.floor(blockStartBytes / BLOCK);
  demandBlock = Math.max(demandBlock, blockIdx);
  const nextBlock = Number(seqNext / BigInt(BLOCK));
  if (seqGen === gen && seqBaseBlock <= blockIdx && blockIdx <= nextBlock + READAHEAD_BLOCKS + 2) {
    // Still within the stream's run: resume if it was capped/paused.
    if (!seqPumping) {
      seqEpoch++;
      void seqPump(seqNext, gen, seqEpoch);
    }
    return;
  }
  // Jump (seek, open, big leap): restart right after the requested block.
  seqCancel();
  seqGen = gen;
  demandBlock = blockIdx;
  seqEpoch++;
  console.log(`[demux] seq stream @${blockStartBytes + BLOCK} (read-ahead)`);
  void seqPump(BigInt(blockStartBytes) + BigInt(BLOCK), gen, seqEpoch);
}

// Operation serialization (promise-chain mutex): without it, an in-flight
// read (await fetch) interleaves with a seek and advances readPos into the
// middle of the new position (mixed packets, missed keyframes).
// mpv does the same with its demux lock (demux_seek). Cost: a seek waits
// for the current read to finish (a few ms).
let opTail = Promise.resolve();
function serialized(fn) {
  const run = opTail.then(fn);
  opTail = run.catch(() => {});
  return run;
}

const BLOCK = 1048576;

async function fetchBlock(deviceName, blockStart, fetchLen, gen) {
  const key = `${deviceName}:${blockStart}:${fetchLen}`;
  if (rangePromises.has(key)) return rangePromises.get(key);
  const promise = (async () => {
    const end = blockStart + fetchLen - 1;
    if (sourceBlob) {
      if (gen !== generation || abort?.signal.aborted) return;
      const t0 = performance.now();
      const data = new Uint8Array(
        await sourceBlob.slice(blockStart, blockStart + fetchLen).arrayBuffer(),
      );
      ioRequests++;
      ioBytes += data.length;
      ioMillis += performance.now() - t0;
      if (!ioStartedAt) ioStartedAt = t0;
      await lib.ff_block_reader_dev_send(deviceName, blockStart, data);
      return;
    }
    let lastErr = null;
    // 3 attempts, 6 s max each: a server/connection that stops responding
    // must not stall the demux (and therefore the whole player) for seconds.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (gen !== generation || abort?.signal.aborted) return;
      const t0 = performance.now();
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      abort?.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => ctl.abort(), 6000);
      try {
        const response = await fetch(url, {
          headers: { Range: `bytes=${blockStart}-${end}` },
          signal: ctl.signal,
        });
        if (gen !== generation) return;
        if (!response.ok && response.status !== 206) {
          throw new Error(`HTTP ${response.status} for range ${blockStart}-${end}`);
        }
        let data = new Uint8Array(await response.arrayBuffer());
        const wire = data.length; // network bytes (200 = whole file)
        if (response.status === 200) data = data.subarray(blockStart, blockStart + fetchLen);
        ioRequests++;
        ioBytes += wire;
        ioMillis += performance.now() - t0;
        if (!ioStartedAt) ioStartedAt = t0;
        await lib.ff_block_reader_dev_send(deviceName, blockStart, data);
        return;
      } catch (e) {
        lastErr = e;
        if (gen !== generation || abort?.signal.aborted) return;
        if (attempt < 2) {
          ioRetries++;
          console.debug(`[demux] range retry ${attempt + 1} @${blockStart}`, e?.message ?? e);
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        }
      } finally {
        clearTimeout(timer);
        abort?.signal.removeEventListener("abort", onAbort);
      }
    }
    throw lastErr ?? new Error(`range fetch failed ${blockStart}-${end}`);
  })().finally(() => {
    rangePromises.delete(key);
  });
  rangePromises.set(key, promise);
  return promise;
}

function feedTrigger(filename, pos) {
  if (!lib) return;
  // Known devices: A/V session + subtitle session ("-sub" suffix).
  // (Reverse endsWith forbidden: "source-1-sub" does NOT end with "source-1"
  // — bug seen on the first subtitles RPC test: no fetch, block timeout.)
  if (filename !== sourceName && filename !== `${sourceName}-sub`) return;
  const size = lib.vfs.get(sourceName)?.size ?? 0n;
  const blockStart = Math.floor(Number(pos) / BLOCK) * BLOCK;
  const fetchLen = Math.min(BLOCK, Number(BigInt(size) - BigInt(blockStart)));
  if (fetchLen <= 0) return;
  const gen = generation;
  fetchBlock(filename, blockStart, fetchLen, gen).catch((e) => {
    if (gen !== generation) return;
    console.error("Range fetch failed:", e);
    lib.ff_block_reader_dev_send(filename, pos, null, { errorCode: -1 }).catch(() => {});
  });
  // Sequential read-ahead: feeds the following blocks via a single stream.
  // Does not affect correctness (the Range above remains the source of
  // truth for the requested block) — on a jump, seqKick cancels and restarts.
  seqKick(blockStart, gen);
}

function collectTransfer(packets) {
  const xfer = [];
  const walk = (o) => {
    if (o instanceof Uint8Array) {
      if (o.byteLength) xfer.push(o.buffer);
    } else if (Array.isArray(o)) {
      for (const v of o) walk(v);
    } else if (o && typeof o === "object") {
      for (const v of Object.values(o)) walk(v);
    }
  };
  for (const p of packets) walk(p);
  return xfer;
}

self.onmessage = async (e) => {
  const d = e.data;
  // Init (decode↔demux channel port). RPCs arrive ON THE PORT, not on
  // self: without onmessage the port queues unread and everything hangs (seen in beta).
  if (!d || d.id === undefined) {
    if (d && d.type === "init") {
      port = d.port ?? null;
      if (port) port.onmessage = (ev) => serialized(() => handleRpc(ev.data));
    }
    return;
  }
  serialized(() => handleRpc(d));
};

async function handleRpc(d) {
  const reply = (ok, payload, transfer) => {
    try {
      port.postMessage({ id: d.id, ok, ...payload }, transfer ?? []);
    } catch (err) {
      try { port.postMessage({ id: d.id, ok: false, error: String(err?.message ?? err) }); } catch {}
    }
  };
  try {
    switch (d.op) {
      case "open": {
        generation++;
        // (same order as close: reader first, abort second — see close)
        try { await seqReader?.cancel(); } catch {}
        seqCancel();
        abort?.abort?.();
        abort = new AbortController();
        rangePromises = new Map();
        seqCancel();
        seqGen = -1; seqNext = 0n; demandBlock = -1; seqFails = 0;
        sourceBlob = d.blob ?? null;
        url = sourceBlob ? "blob:local" : new URL(d.url, self.location.href).href;
        let size;
        if (sourceBlob) {
          size = sourceBlob.size;
          if (!Number.isFinite(size) || size <= 0) throw new Error("Empty local file");
        } else {
          const head = await fetch(url, { method: "HEAD", signal: abort.signal });
          if (!head.ok) throw new Error(`Failed to probe media: ${head.statusText}`);
          size = Number(head.headers.get("content-length"));
          if (!Number.isFinite(size) || size <= 0) {
            throw new Error("Media server did not provide Content-Length");
          }
        }
        lib = new CompatLib();
        try {
          await lib.init({ wasm: d.wasm ?? true });
        } catch {}
        sourceName = `source-${generation}`;
        lib.onblockread = (filename, pos) => feedTrigger(filename, pos);
        await lib.mkblockreaderdev(sourceName, size);
        const [sess, sts] = await ff_init_demuxer_file(lib, sourceName);
        session = sess;
        streams = sts;
        pendingSubtitles = [];
        reply(true, {
          streams,
          durationNs: String(sess.durationNs),
          chapters: sess.chapters ?? [],
          sizeBytes: size,
          kind: sess.kind ?? null,
          url,
        });
        break;
      }
      case "read": {
        // Fills WITHOUT per-type quotas: everything parsed is returned.
        // (Quotas truncated: readPos still advanced → lost content
        // = periodic audio/video gaps in beta.) Decode-side staging
        // (60 packets/16MB) already bounds read-ahead; here we bound work/RPC.
        if (!session) throw new Error("not open");
        const vIdx = d.videoIdx, aIdx = d.audioIdx, sIdx = d.subIdx;
        const video = [], audio = [], subtitles = [];
        let bytes = 0, eof = false, guard = 0;
        const take = (arr, out) => {
          for (const p of arr) { out.push(p); bytes += p.size ?? 0; }
        };
        while (guard++ < 12 && bytes < 2 * 1048576) {
          const [res, dict] = await ff_read_frame_multi(session, {}, {
            limit: 524288,
            // Audio priority only when requested (track change).
            audioFirstIdx: d.audioFirst && aIdx != null && aIdx !== -1 ? aIdx : undefined,
          });
          if (res === AVERROR_EOF) { eof = true; break; }
          if (res < 0) throw new Error(`demux read ${res}`);
          if (vIdx !== -1 && vIdx !== null) take(dict[vIdx] ?? [], video);
          if (aIdx !== -1 && aIdx !== null) take(dict[aIdx] ?? [], audio);
          if (sIdx !== -1 && sIdx !== null) take(dict[sIdx] ?? [], subtitles);
          if (!Object.keys(dict).length) break; // window with no packets: yield
        }
        if (subtitles.length) pendingSubtitles.push(...subtitles);
        const subOut = pendingSubtitles.splice(0, SUB_BATCH_MAX);
        reply(true, { gen: d.gen, video, audio, subtitles: subOut, eof, pos: session ? String(session.readPos) : null }, [...collectTransfer(video), ...collectTransfer(audio), ...collectTransfer(subOut)]);
        break;
      }
      case "seek": {
        if (!session) throw new Error("not open");
        pendingSubtitles = [];
        const r = await av_seek_frame(session, d.streamIdx ?? -1, BigInt(Math.floor(Number(d.ns))), 0, 1);
        reply(true, { gen: d.gen, res: r });
        break;
      }
      case "attachments": {
        // ASS fonts embedded in Matroska (JK Gothic M, Open Sans, ...).
        // Copy rather than transfer: the session must keep them for the next
        // track selection / PiP window.
        const list = (session?.attachments ?? [])
          .filter((a) => a?.data?.length &&
            (/font|ttf|otf|ttc|woff/i.test(`${a.mime ?? ""} ${a.name ?? ""}`) ||
             /\.(ttf|otf|ttc|woff2?)$/i.test(a.name ?? "")))
          .map((a) => ({
            name: a.name || "font.ttf",
            mime: a.mime || "",
            data: Uint8Array.from(a.data),
          }));
        reply(true, { attachments: list });
        break;
      }
      case "stats": {
        reply(true, {
          url,
          kind: session?.kind ?? null,
          sizeBytes: Number(lib?.vfs.get(sourceName)?.size ?? 0),
          pos: Number(session?.readPos ?? 0),
          eof: session?.eof ?? null,
          ioBytes,
          ioRequests,
          ioMillis: Math.round(ioMillis),
          ioRetries,
          ioStartedAt,
          // Elapsed time computed HERE: performance.now() is not comparable
          // between the page and this worker (distinct origins).
          ioElapsedMs: ioStartedAt ? Math.round(performance.now() - ioStartedAt) : 0,
          seqPumping,
          seqFails,
          seqNext: Number(seqNext),
        });
        break;
      }
      case "close": {
        sourceBlob = null;
        generation++;
        // Order: first the stream reader (graceful end of the in-flight
        // response), then abort the Range requests (otherwise aborting mid-stream leaves
        // an uncaught rejection on the fetch side).
        try { await seqReader?.cancel(); } catch {}
        seqCancel();
        abort?.abort?.();
        try { await lib?.unlink(sourceName); } catch {}
        lib = null; session = null; streams = [];
        pendingSubtitles = [];
        rangePromises = new Map();
        reply(true, { gen: d.gen });
        break;
      }
      default:
        reply(false, { error: "unknown op" });
    }
  } catch (err) {
    reply(false, { error: String(err?.message ?? err) });
  }
};
