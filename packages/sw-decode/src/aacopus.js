// packages/sw-decode/src/aacopus.js — AAC/Opus software fallback.
// Backend: vendor/aacopus/aacopus.mjs (FFmpeg aac+opus decoders, LGPL-2.1+).
//
// Contract matches EAC3Session:
//   createAACSession(codecpar) / createOpusSession(codecpar) -> session
//   session.decode(packetBytes, ptsUs) -> frames[] (interleaved FLT)
//   session.reset() / session.destroy()
import createAacOpusModule from "../vendor/aacopus/aacopus.mjs";

const FRAME_SAMPLES = 5760; // Opus max frame; AAC is 1024/2048
const MAX_FRAMES_PER_PACKET = 8;
const MAX_CHANNELS = 8;
const IN_CAP = 65536;

let modulePromise = null;
async function loadModule() {
  if (!modulePromise) {
    modulePromise = (async () => {
      const mod = await createAacOpusModule();
      return {
        mod,
        create: mod.cwrap("aacopus_create", "number",
          ["number", "number", "number", "number", "number"]),
        decode: mod.cwrap("aacopus_decode", "number",
          ["number", "number", "number", "number", "number", "number", "number", "number"]),
        flush: mod.cwrap("aacopus_flush", null, ["number"]),
        free: mod.cwrap("aacopus_free", null, ["number"]),
      };
    })();
  }
  return modulePromise;
}

export class AACOpusSession {
  constructor(api, slot, { codec, channels, sampleRate, extradata }) {
    this.api = api;
    this.slot = slot;
    this.codec = codec; // "aac" | "opus"
    this.channels = channels;
    this.sampleRate = sampleRate;
    this.extradata = extradata;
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
      throw new Error(`[sw-dec] ${this.codec}: decoder error ${n}`);
    }
    if (n === 0) return [];
    const H32 = api.mod.HEAP32;
    const sr = H32[this._pSr / 4];
    let ch = H32[this._pCh / 4];
    if (sr !== this.sampleRate) {
      throw new Error(`[sw-dec] ${this.codec}: negotiated sr ${sr} ≠ declared ${this.sampleRate}`);
    }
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
      format: 3,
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
    try { this.api.flush(this.slot); } catch {}
  }

  destroy() {
    const { mod } = this;
    try { this.api.free(this.slot); } catch {}
    try { mod._free(this._inPtr); } catch {}
    try { mod._free(this._outPtr); } catch {}
    try { mod._free(this._pSr); } catch {}
    try { mod._free(this._pCh); } catch {}
    try { mod._free(this._pNb); } catch {}
  }
}

async function createSession(codec, codecpar) {
  const api = await loadModule();
  const { mod } = api;
  const extra = codecpar?.extradata ?? codecpar?.codecPrivate ?? new Uint8Array(0);
  let extraPtr = 0;
  if (extra?.length) {
    extraPtr = mod._malloc(extra.length);
    mod.HEAPU8.set(extra, extraPtr);
  }
  try {
    const codecId = codec === "opus" ? 86022 : 86018;
    const slot = api.create(
      codecId, extraPtr, extra?.length ?? 0,
      Number(codecpar?.channels ?? codecpar?.channelCount ?? 0),
      Number(codecpar?.sample_rate ?? codecpar?.sampleRate ?? 0),
    );
    if (slot < 0) throw new Error(`[sw-dec] ${codec}: init failed (${slot})`);
    return new AACOpusSession(api, slot, {
      codec,
      channels: Number(codecpar?.channels ?? codecpar?.channelCount ?? 0),
      sampleRate: Number(codecpar?.sample_rate ?? codecpar?.sampleRate ?? 0),
      extradata: extra,
    });
  } finally {
    if (extraPtr) mod._free(extraPtr);
  }
}

export function createAACSession(codecpar) {
  return createSession("aac", codecpar);
}
export function createOpusSession(codecpar) {
  return createSession("opus", codecpar);
}
