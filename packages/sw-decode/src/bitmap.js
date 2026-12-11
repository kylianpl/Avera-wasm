// packages/sw-decode/src/bitmap.js — PGS/VobSub bitmap subtitle decoder.
// Backend: vendor/bitmap/bitmap.mjs (FFmpeg pgssub/dvdsub, LGPL-2.1+).
// Returns a cropped RGBA bitmap { x, y, w, h, data } or null for a clear.
import createBitmapModule from "../vendor/bitmap/bitmap.mjs";

let modulePromise = null;
async function loadModule() {
  if (!modulePromise) {
    modulePromise = (async () => {
      const mod = await createBitmapModule();
      return {
        mod,
        create: mod.cwrap("bitmap_create", "number", ["string", "number", "number"]),
        decode: mod.cwrap("bitmap_decode", "number",
          ["number", "number", "number", "number", "number", "number", "number", "number", "number"]),
        flush: mod.cwrap("bitmap_flush", null, ["number"]),
        free: mod.cwrap("bitmap_free", null, ["number"]),
      };
    })();
  }
  return modulePromise;
}

export class BitmapSubtitleSession {
  constructor(api, slot, { family, width, height }) {
    this.api = api;
    this.slot = slot;
    this.family = family;
    this.width = width;
    this.height = height;
    const { mod } = api;
    this._mod = mod;
    this._outCap = Math.max(1, width * height * 4);
    this._outPtr = mod._malloc(this._outCap);
    this._px = mod._malloc(4);
    this._py = mod._malloc(4);
    this._pw = mod._malloc(4);
    this._ph = mod._malloc(4);
  }

  async decode(packetBytes) {
    if (!packetBytes?.length) return null;
    // Matroska may store PGS/VobSub with zlib ContentEncoding (0x78 ..).
    if (packetBytes.length > 2 && packetBytes[0] === 0x78) {
      try {
        const stream = new Blob([packetBytes]).stream()
          .pipeThrough(new DecompressionStream("deflate"));
        packetBytes = new Uint8Array(await new Response(stream).arrayBuffer());
      } catch (e) {
        console.warn("[sw-dec] bitmap zlib:", e?.message ?? e);
      }
    }
    const p = this._mod._malloc(packetBytes.length);
    this._mod.HEAPU8.set(packetBytes, p);
    try {
      const r = this.api.decode(
        this.slot, p, packetBytes.length, this._outPtr, this._outCap,
        this._px, this._py, this._pw, this._ph,
      );
      if (r < 0) throw new Error(`[sw-dec] ${this.family}: bitmap decoder ${r}`);
      if (r === 0) return null;
      const x = this._mod.HEAP32[this._px / 4];
      const y = this._mod.HEAP32[this._py / 4];
      const w = this._mod.HEAP32[this._pw / 4];
      const h = this._mod.HEAP32[this._ph / 4];
      const data = new Uint8ClampedArray(
        this._mod.HEAPU8.buffer, this._outPtr, w * h * 4,
      ).slice();
      return { x, y, w, h, data };
    } finally {
      this._mod._free(p);
    }
  }

  reset() {
    try { this.api.flush(this.slot); } catch {}
  }

  destroy() {
    const { mod } = this;
    try { this.api.free(this.slot); } catch {}
    try { mod._free(this._outPtr); } catch {}
    try { mod._free(this._px); } catch {}
    try { mod._free(this._py); } catch {}
    try { mod._free(this._pw); } catch {}
    try { mod._free(this._ph); } catch {}
  }
}

export async function createBitmapSubtitleSession(codecpar) {
  const family = codecpar?.family === "vobsub" ? "vobsub" : "pgs";
  const api = await loadModule();
  const width = Number(codecpar?.width ?? codecpar?.displayWidth ?? 0) || 1920;
  const height = Number(codecpar?.height ?? codecpar?.displayHeight ?? 0) || 1080;
  const slot = api.create(family, width, height);
  if (slot < 0) throw new Error(`[sw-dec] ${family}: init failed (${slot})`);
  return new BitmapSubtitleSession(api, slot, { family, width, height });
}
