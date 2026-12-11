// packages/sw-decode/src/eac3.js — AC-3/E-AC-3 software decoding (audio fallback).
// Backend: vendor/eac3/eac3.mjs (decode-only FFmpeg ac3+eac3 build, LGPL-2.1+,
// see vendor/eac3/BUILD.md). Browsers expose (E)AC-3 neither in
// WebCodecs nor in managed MSE: when isConfigSupported fails, worker.js
// switches to setupFallbackAudioDecoder → ff_init_decoder(ac3/eac3).
//
// Contract (same as the historical libav path):
//   - createEAC3Session(codecpar) -> session
//     (codecpar = enriched track: { family:'ac3'|'eac3', channels,
//     sampleRate|sample_rate, extradata? } — (E)AC-3 has no extradata,
//     frames are self-delimiting)
//   - session.decode(packetBytes, ptsUs) -> frames[] (0 or 1 frame)
//     frame = { format:3 (FLT), sample_rate, channels, nb_samples,
//       data:Float32Array INTERLEAVED, pts (µs, Number), time_base_num:1,
//       time_base_den:1000000 } — consumed as-is by bufferAudioSamples
//     ("LibAV frame / interleaved data" branch).
//   - session.reset()   -> post-seek flush (overlap-add state reset)
//   - session.destroy() -> release slot + buffers
//
// The MDCT overlap-add state lives in the native context: decoding packets
// continuously yields exact PCM (verified bit-for-bit ±2.3e-8 against the same
// native FFmpeg, cf. vendor/eac3/BUILD.md).
import createEac3Module from "../vendor/eac3/eac3.mjs";

const FRAME_SAMPLES = 1536; // samples/channel per frame (AC-3 like E-AC-3)
const MAX_FRAMES_PER_PACKET = 8; // buffer bound (MKV/MP4 packets ≈ 1 frame)
const MAX_CHANNELS = 8;
const IN_CAP = 65536; // an (E)AC-3 frame is at most ~4KB

let modulePromise = null;
async function loadModule() {
  if (!modulePromise) {
    modulePromise = (async () => {
      const mod = await createEac3Module();
      return {
        mod,
        create: mod.cwrap("eac3_create", "number", ["number"]),
        decode: mod.cwrap("eac3_decode", "number",
          ["number", "number", "number", "number", "number", "number", "number", "number"]),
        flush: mod.cwrap("eac3_flush", null, ["number"]),
        free: mod.cwrap("eac3_free", null, ["number"]),
      };
    })();
  }
  return modulePromise;
}

const EAC3_ERRORS = {
  "-1": "invalid slot", "-2": "invalid buffer", "-3": "rejected packet",
  "-4": "internal decoder error", "-5": "unexpected output format",
  "-6": "packet too large / changing layout"
};

export class EAC3Session {
  constructor(api, slot, { codec, channels, sampleRate }) {
    this.api = api;
    this.slot = slot;
    this.codec = codec; // "ac3" | "eac3"
    this.channels = channels;
    this.sampleRate = sampleRate;
    const { mod } = api;
    this._mod = mod;
    this._inPtr = mod._malloc(IN_CAP);
    this._outCap = MAX_FRAMES_PER_PACKET * FRAME_SAMPLES;
    this._outPtr = mod._malloc(this._outCap * MAX_CHANNELS * 4);
    this._pSr = mod._malloc(4);
    this._pCh = mod._malloc(4);
    this._pNb = mod._malloc(4);
    this._warnedLayout = false;
  }

  decode(packetBytes, ptsUs) {
    const { api } = this;
    if (!packetBytes?.length) return [];
    if (packetBytes.length > IN_CAP) {
      throw new Error(`[sw-dec] ${this.codec} packet too large (${packetBytes.length} bytes)`);
    }
    api.mod.HEAPU8.set(packetBytes, this._inPtr);
    const n = api.decode(this.slot, this._inPtr, packetBytes.length,
      this._outPtr, this._outCap, this._pSr, this._pCh, this._pNb);
    if (n < 0) {
      throw new Error(`[sw-dec] ${this.codec}: ${EAC3_ERRORS[String(n)] ?? `error ${n}`}`);
    }
    if (n === 0) return [];
    const H32 = api.mod.HEAP32;
    const sr = H32[this._pSr / 4];
    let ch = H32[this._pCh / 4];
    if (sr !== this.sampleRate) {
      throw new Error(`[sw-dec] ${this.codec}: negotiated sr ${sr} ≠ declared ${this.sampleRate}`);
    }
    // The audio ring buffer is sized on the declared channels (codecpar).
    // In practice they match; otherwise we remap without breaking the flow.
    let data;
    if (ch === this.channels) {
      data = new Float32Array(api.mod.HEAPF32.buffer, this._outPtr, n * ch).slice();
    } else {
      if (!this._warnedLayout) {
        console.warn(`[sw-dec] ${this.codec}: ${ch} decoded channels ≠ ${this.channels} declared (remapping)`);
        this._warnedLayout = true;
      }
      const src = new Float32Array(api.mod.HEAPF32.buffer, this._outPtr, n * ch);
      data = new Float32Array(n * this.channels);
      const keep = Math.min(ch, this.channels);
      for (let i = 0; i < n; i++) {
        for (let c = 0; c < keep; c++) data[i * this.channels + c] = src[i * ch + c];
      }
      ch = this.channels;
    }
    return [{
      format: 3, // FLT (cf. fmtNames in worker.js)
      sample_rate: this.sampleRate,
      channels: ch,
      ch_layout_nb_channels: ch,
      nb_samples: n,
      data,
      pts: ptsUs,
      time_base_num: 1,
      time_base_den: 1000000,
    }];
  }

  reset() {
    try {
      this.api.flush(this.slot);
    } catch (e) {
      console.warn("[sw-dec] eac3 flush:", e);
    }
  }

  destroy() {
    try {
      this.api.free(this.slot);
    } catch {}
    const m = this._mod;
    try {
      m._free(this._inPtr);
      m._free(this._outPtr);
      m._free(this._pSr);
      m._free(this._pCh);
      m._free(this._pNb);
    } catch {}
    this.slot = -1;
  }
}

/** Create an AC-3/E-AC-3 session from codecpar (family + channels + rate). */
export async function createEAC3Session(codecpar) {
  const family = codecpar?.family;
  const codecId = family === "eac3" ? 86055 : 86019;
  const channels = Number(codecpar?.channels ?? codecpar?.channelCount ?? 0);
  const sampleRate = Number(codecpar?.sample_rate ?? codecpar?.sampleRate ?? 0);
  if (!channels || !sampleRate) {
    throw new Error(`[sw-dec] ${family ?? "ac3?"}: incomplete codecpar (ch=${channels} sr=${sampleRate})`);
  }
  const api = await loadModule();
  const slot = api.create(codecId);
  if (slot < 0) throw new Error(`[sw-dec] eac3_create failed (${slot})`);
  console.log(`[sw-dec] software decoder ${family} enabled (WASM FFmpeg): ${channels}ch ${sampleRate}Hz`);
  return new EAC3Session(api, slot, { codec: family, channels, sampleRate });
}
