// packages/sw-decode/src/h264.js — H.264/AVC software fallback.
// Backend: vendor/h264/h264.mjs (FFmpeg h264 decoder, LGPL-2.1+).
// Contract matches MP4VSession/HEVCSession: decode() returns 0 or 1 I420 frame.
import createH264Module from "../vendor/h264/h264.mjs";
import { avccToAnnexB, nalLenSize } from "../../mkv-demux/src/annexb.js";

const MAX_SLOTS = 4;
let modulePromise = null;

async function loadModule() {
  if (!modulePromise) {
    modulePromise = (async () => {
      const mod = await createH264Module();
      return {
        mod,
        create: mod.cwrap("h264_create", "number",
          ["number", "number", "number", "number"]),
        decode: mod.cwrap("h264_decode", "number",
          ["number", "number", "number", "number", "number", "number", "number", "number", "number"]),
        flush: mod.cwrap("h264_flush", null, ["number"]),
        free: mod.cwrap("h264_free", null, ["number"]),
      };
    })();
  }
  return modulePromise;
}

function isStartCode(b, p = 0) {
  return b?.[p] === 0 && b[p + 1] === 0 &&
    (b[p + 2] === 1 || (b[p + 2] === 0 && b[p + 3] === 1));
}

export class H264Session {
  constructor(api, slot, codecpar) {
    this.api = api;
    this.slot = slot;
    this.width = Number(codecpar?.width ?? 0);
    this.height = Number(codecpar?.height ?? 0);
    this.nalLen = nalLenSize(codecpar?.extradata ?? codecpar?.codecPrivate);
    const { mod } = api;
    this._mod = mod;
    this._inCap = 2 * 1024 * 1024;
    this._inPtr = mod._malloc(this._inCap);
    this._outCap = Math.max(1, this.width * this.height * 3 / 2);
    this._outPtr = mod._malloc(this._outCap);
    this._pW = mod._malloc(4);
    this._pH = mod._malloc(4);
  }

  _ensureInput(len) {
    if (len <= this._inCap) return;
    let cap = this._inCap;
    while (cap < len) cap *= 2;
    try { this._mod._free(this._inPtr); } catch {}
    this._inPtr = this._mod._malloc(cap);
    this._inCap = cap;
  }

  decode(packetBytes, ptsUs) {
    if (!packetBytes?.length) return [];
    const annexB = isStartCode(packetBytes)
      ? packetBytes
      : avccToAnnexB(packetBytes, this.nalLen);
    if (!annexB.length) return [];
    this._ensureInput(annexB.length);
    this._mod.HEAPU8.set(annexB, this._inPtr);
    const r = this.api.decode(
      this.slot, this._inPtr, annexB.length,
      this._outPtr, this._outCap,
      this.width, this.height, this._pW, this._pH,
    );
    if (r < 0) throw new Error(`[sw-dec] h264: erreur décodeur ${r}`);
    if (r === 0) return [];
    const w = this._mod.HEAP32[this._pW / 4];
    const h = this._mod.HEAP32[this._pH / 4];
    const ySize = w * h;
    const uvW = (w + 1) >> 1, uvH = (h + 1) >> 1;
    const uvSize = uvW * uvH;
    const data = new Uint8Array(this._outPtr ? this._mod.HEAPU8.buffer : 0, this._outPtr, ySize + 2 * uvSize).slice();
    return [{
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
    try { mod._free(this._pW); } catch {}
    try { mod._free(this._pH); } catch {}
  }
}

export async function createH264Session(codecpar) {
  const api = await loadModule();
  const { mod } = api;
  const extra = codecpar?.extradata ?? codecpar?.codecPrivate ?? new Uint8Array(0);
  let extraPtr = 0;
  if (extra?.length) {
    extraPtr = mod._malloc(extra.length);
    mod.HEAPU8.set(extra, extraPtr);
  }
  try {
    const slot = api.create(extraPtr, extra?.length ?? 0,
      Number(codecpar?.width ?? 0), Number(codecpar?.height ?? 0));
    if (slot < 0) throw new Error(`[sw-dec] h264: init échouée (${slot})`);
    return new H264Session(api, slot, codecpar);
  } finally {
    if (extraPtr) mod._free(extraPtr);
  }
}
