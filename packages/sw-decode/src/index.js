// packages/sw-decode/src/index.js — WASM software fallback decoding (Phase 4).
// HEVC/H.265 via libde265 (vendor/libde265, LGPL-3.0, MIT for the WASM build).
//
// Context: when the browser does NOT support the codec in WebCodecs
// (e.g. HEVC outside hardware Chrome/Edge, or forced `?sw=`), worker.js switches to
// the "libav" path (setupFallbackVideoDecoder). This facade provides the same
// contract as the Phase 4 stubs it replaces:
//   - ff_init_decoder(codec_id, codecpar)  -> [_, ctx, pkt, frame]
//   - ff_decode_multi(ctx, pkt, frame, packets) -> frames[] in libav format
//     (format 0 = I420) that libavI420FrameToVideoFrame can convert.
//   - avcodec_flush_buffers(ctx)           -> reset() (seek)
//   - ff_free_decoder(ctx)                 -> destroy()
//
// Produced frames: { format:0, width, height, data (dense I420),
//   layout:[{offset,stride}], pts (µs, Number), time_base_num:1,
//   time_base_den:1000000 } — consistent with the worker's frameTimestampUs().

import initializeSingleThread from "../vendor/libde265/libde265.mjs";
import { splitAnnexB, avccToAnnexB } from "../../mkv-demux/src/annexb.js";

export { EAC3Session, createEAC3Session } from "./eac3.js";
export { createPCMSession } from "./pcm.js";
export { MP4VSession, createMP4VSession } from "./mp4v.js";
export { MPEG2Session, createMPEG2Session } from "./mpeg2.js";
export { DCASession, createDCASession } from "./dca.js";
export { TRUEHDSession, createTRUEHDSession } from "./truehd.js";
export { AACOpusSession, createAACSession, createOpusSession } from "./aacopus.js";
export { H264Session, createH264Session } from "./h264.js";
export { LibassRenderer, createLibassRenderer } from "./libass.js";
export { BitmapSubtitleSession, createBitmapSubtitleSession } from "./bitmap.js";
export { splitAc3Frames, ac3FrameSize, ac3FrameSamples, ac3Bsid } from "./ac3frames.js";

const WASM_URL = new URL("../vendor/libde265/libde265.wasm", import.meta.url);
const THREADED_WASM_URL = new URL(
  "../vendor/libde265-threaded/libde265.wasm",
  import.meta.url,
);
// The threaded build preallocates exactly this many worker threads
// (PTHREAD_POOL_SIZE in packages/sw-decode/vendor/libde265-threaded/BUILD.md).
// Starting more libde265 threads than the pool has workers aborts the module,
// so this is also the upper bound for ?hevcThreads=. Keep the worker pool
// small: it must coexist with the decode, demux and render workers.
export const HEVC_MAX_THREADS = 4;

const modulePromises = new Map();

/** Requested libde265 worker count. Opt-in: ?hevcThreads=1..4.
 *  The single-thread build stays the default until the threaded build has
 *  been validated on the target browsers (see vendor BUILD.md). */
export function requestedHEVCThreads() {
  let raw = null;
  try {
    raw = new URLSearchParams(globalThis.location?.search ?? "").get("hevcThreads");
  } catch {}
  if (raw == null) return 0;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(HEVC_MAX_THREADS, n);
}

/** WASM threads need SharedArrayBuffer, which needs cross-origin isolation
 *  (COOP: same-origin + COEP: require-corp) — the player already requires it
 *  for its ring buffer. Node (unit tests) has no Worker global: use single. */
export function canUseThreadedHEVC(threads = requestedHEVCThreads()) {
  return (
    threads > 0 &&
    typeof SharedArrayBuffer === "function" &&
    typeof Worker === "function" &&
    typeof self !== "undefined" &&
    globalThis.crossOriginIsolated !== false
  );
}

async function loadWasmBytes(url) {
  if (url.protocol === "file:") {
    // Node fallback (unit tests under node --test): direct read.
    const { readFile } = await import("node:fs/promises");
    return (await readFile(url)).buffer;
  }
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`libde265 wasm: HTTP ${res.status} (${url.href})`);
  return await res.arrayBuffer();
}

async function loadModule(threaded) {
  const key = threaded ? "threaded" : "single";
  if (!modulePromises.has(key)) {
    modulePromises.set(
      key,
      (async () => {
        const wasmBytes = await loadWasmBytes(threaded ? THREADED_WASM_URL : WASM_URL);
        const initialize = threaded
          ? (await import("../vendor/libde265-threaded/libde265.mjs")).default
          : initializeSingleThread;
        return initialize({
          instantiateWasm(info, receive) {
            WebAssembly.instantiate(wasmBytes, info).then((r) => receive(r.instance, r.module));
            return {};
          },
        });
      })(),
    );
  }
  return modulePromises.get(key);
}

function isStartCode(b, p) {
  return (
    b[p] === 0 &&
    b[p + 1] === 0 &&
    (b[p + 2] === 1 || (b[p + 2] === 0 && b[p + 3] === 1))
  );
}

/** Split an MKV video packet into raw NALs.
 *  HEVC tracks (V_MPEGH) are stored LENGTH-PREFIXED (4 bytes), like
 *  MP4 — unless the stream is already Annex B (start codes). We normalize to Annex B
 *  then split. */
export function packetNals(data) {
  if (!data || !data.length) return [];
  if (isStartCode(data, 0)) return splitAnnexB(data);
  return splitAnnexB(avccToAnnexB(data, 4));
}

/** Extract VPS/SPS/PPS (raw NALs) from an HEVCDecoderConfigurationRecord
 *  (hvcC). Accepts the 'hvcC' prefix or the bare record (Matroska spec). */
export function extractHvcCParameterSets(codecPrivate) {
  const ps = { vps: [], sps: [], pps: [] };
  if (!codecPrivate || codecPrivate.length < 24) return ps;
  let r = codecPrivate;
  if (r[0] === 0x68 && r[1] === 0x76 && r[2] === 0x63 && r[3] === 0x43) r = r.subarray(4);
  if (r[0] !== 1 || r.length < 23) return ps;
  const numArrays = r[22];
  if (numArrays === 0) return ps;
  let o = 23;
  for (let a = 0; a < numArrays && o + 3 <= r.length; a++) {
    o += 1; // arrayCompleteness + reserved
    if (o + 2 > r.length) break;
    const numNalus = (r[o] << 8) | r[o + 1];
    o += 2;
    for (let n = 0; n < numNalus && o + 2 <= r.length; n++) {
      const len = (r[o] << 8) | r[o + 1];
      o += 2;
      if (o + len > r.length) break;
      const nal = r.subarray(o, o + len);
      o += len;
      if (!nal.length) continue;
      const type = (nal[0] >> 1) & 0x3f;
      if (type === 32) ps.vps.push(nal);
      else if (type === 33) ps.sps.push(nal);
      else if (type === 34) ps.pps.push(nal);
    }
  }
  return ps;
}

function copyPlane(dst, dstOff, dstStride, src, srcOff, srcStride, width, rows) {
  if (srcStride === dstStride || width === srcStride) {
    dst.set(src.subarray(srcOff, srcOff + dstStride * rows), dstOff);
  } else {
    for (let y = 0; y < rows; y++) {
      const s = srcOff + y * srcStride;
      const d = dstOff + y * dstStride;
      for (let x = 0; x < width; x++) dst[d + x] = src[s + x];
    }
  }
}

function copyPlane16To8(dst, dstOff, dstStride, src, srcOff, srcStride, width, rows) {
  const u16 = new Uint16Array(src.buffer, src.byteOffset, src.byteLength >> 1);
  for (let y = 0; y < rows; y++) {
    const s = (srcOff + y * srcStride) >> 1;
    const d = dstOff + y * dstStride;
    for (let x = 0; x < width; x++) dst[d + x] = (u16[x] & 0xffff) >> 2;
  }
}

/** libde265 image → libav I420 frame (format 0), 8-bit (10→8 via >>2). */
function imageToI420Frame(img, ptsUs) {
  const w = img.getWidth(0);
  const h = img.getHeight(0);
  const bpp = img.getBitsPerPixel(0);
  const p0 = img.getImagePlane(0);
  const p1 = img.getImagePlane(1);
  const p2 = img.getImagePlane(2);
  const uvW = p1.width;
  const uvH = p1.height;
  const ySize = w * h;
  const uvSize = uvW * uvH;
  const data = new Uint8Array(ySize + uvSize * 2);
  if (bpp <= 8) {
    copyPlane(data, 0, w, p0.bytes, 0, p0.stride, w, h);
    copyPlane(data, ySize, uvW, p1.bytes, 0, p1.stride, uvW, uvH);
    copyPlane(data, ySize + uvSize, uvW, p2.bytes, 0, p2.stride, uvW, uvH);
  } else {
    copyPlane16To8(data, 0, w, p0.bytes, 0, p0.stride, w, h);
    copyPlane16To8(data, ySize, uvW, p1.bytes, 0, p1.stride, uvW, uvH);
    copyPlane16To8(data, ySize + uvSize, uvW, p2.bytes, 0, p2.stride, uvW, uvH);
  }
  return {
    format: 0,
    width: w,
    height: h,
    data,
    layout: [
      { offset: 0, stride: w },
      { offset: ySize, stride: uvW },
      { offset: ySize + uvSize, stride: uvW },
    ],
    pts: ptsUs,
    time_base_num: 1,
    time_base_den: 1000000,
  };
}

/** HEVC decoding session (one per video stream). */
export class HEVCSession {
  constructor(Module, codecpar, opts = {}) {
    this.m = Module;
    this.dec = new Module.Decoder();
    this.threads = 0;
    if (opts.threads > 0) {
      try {
        const err = this.dec.startWorkerThreads(opts.threads);
        if (Module.isOk(err)) {
          this.threads = opts.threads;
          console.log(`[sw-dec] libde265: ${opts.threads} worker threads`);
        } else {
          console.warn(
            `[sw-dec] libde265 startWorkerThreads(${opts.threads}) failed: ` +
              `${Module.getErrorText(err)} (${err}) — single-thread decode`,
          );
        }
      } catch (e) {
        console.warn("[sw-dec] libde265 startWorkerThreads failed:", e?.message ?? e);
      }
    }
    this._warned = new Set();
    this._pending = []; // frames output by libde265, held until finalization
    // Out-of-band VPS/SPS/PPS (MKV CodecPrivate = hvcC): some muxers
    // (ffmpeg) group the parameters in the first block as ONE fake
    // "NAL" that libde265 cannot split. We therefore provide them
    // explicitly before any packet.
    const ps = extractHvcCParameterSets(codecpar?.extradata ?? codecpar?.codecPrivate);
    this._paramNals = [...ps.vps, ...ps.sps, ...ps.pps];
    for (const nal of this._paramNals) this.dec.pushNal(nal, 0n);
    if (this._paramNals.length) {
      console.log(`[sw-dec] hvcC parameters provided: VPS=${ps.vps.length} SPS=${ps.sps.length} PPS=${ps.pps.length}`);
    }
  }

  /** Decode ONE access unit (demuxed packet, length-prefixed or Annex B).
   *  libde265 outputs B-frames in decode order → we hold its outputs
   *  then finalize (emit) any frame whose pts is < the current AU's pts
   *  : it can no longer be preceded by a future frame. The rendered stream is
   *  therefore sorted by pts (presentation order), consistent with WebCodecs. */
  decode(data, ptsUs) {
    const nals = packetNals(data);
    const pts = Math.max(0, Math.round(ptsUs | 0));
    for (const nal of nals) this.dec.pushNal(nal, BigInt(pts));
    this.dec.pushEndOfFrame();
    this._drain();
    return this._finalize(pts);
  }

  _drain() {
    let guard = 0;
    while (guard++ < 8192) {
      const r = this.dec.decode();
      if (r.error !== this.m.Error.OK) {
        if (r.error === this.m.Error.ERROR_WAITING_FOR_INPUT_DATA) break;
        if (!this._warned.has(r.error)) {
          this._warned.add(r.error);
          console.warn(`[sw-dec] libde265 ${this.m.getErrorText(r.error)} (${r.error})`);
        }
        break;
      }
      const img = this.dec.getNextPicture();
      if (!img) {
        if (!r.more) break;
        continue;
      }
      const fpts = img.pts == null ? 0 : Number(img.pts);
      const f = imageToI420Frame(img, fpts);
      img.delete();
      // sorted insertion by pts (stable: same pts → append)
      let k = this._pending.length;
      while (k > 0 && this._pending[k - 1].p > fpts) k--;
      this._pending.splice(k, 0, { p: fpts, f });
    }
  }

  _finalize(upToPts) {
    const out = [];
    while (this._pending.length && this._pending[0].p < upToPts) out.push(this._pending.shift().f);
    return out;
  }

  reset() {
    this._pending = [];
    try {
      this.dec.reset();
    } catch (e) {
      console.warn("[sw-dec] libde265 reset:", e);
    }
    // reset() clears the internal SPS/PPS; but ffmpeg groups the parameters
    // of the first block into a fake VPS "NAL" that libde265 cannot split.
    // We therefore re-provide the out-of-band hvcC (idempotent, essential after
    // seek: without it the stream never restarts).
    if (this._paramNals.length) {
      for (const nal of this._paramNals) this.dec.pushNal(nal, 0n);
    }
  }

  flush() {
    try {
      this.dec.flushData();
    } catch {}
    this._drain();
    return this._pending.map((x) => x.f);
  }

  destroy() {
    this._pending = [];
    try {
      this.dec.delete();
    } catch {}
  }
}

/** Create an HEVC session. codecpar provides the hvcC (out-of-band VPS/SPS/PPS).
 *  Otherwise libde265 decodes the parameters in-band.
 *
 *  opts.threads (or ?hevcThreads=1..4) selects the pthread-enabled build.
 *  When threads are requested but unavailable (no SAB/COOP-COEP, no module,
 *  Node unit tests), the single-thread build is used instead. */
export async function createHEVCSession(codecpar, opts = {}) {
  const requested = opts.threads ?? requestedHEVCThreads();
  let Module;
  let threads = 0;
  if (requested > 0 && canUseThreadedHEVC(requested)) {
    try {
      Module = await loadModule(true);
      threads = requested;
    } catch (e) {
      console.warn(
        "[sw-dec] libde265 threaded module unavailable, using single-thread:",
        e?.message ?? e,
      );
    }
  } else if (requested > 0) {
    console.warn(
      `[sw-dec] libde265 threads requested (${requested}) but unavailable ` +
        "(SharedArrayBuffer/Worker/COOP-COEP) — single-thread fallback",
    );
  }
  if (!Module) Module = await loadModule(false);
  return new HEVCSession(Module, codecpar, { threads });
}
