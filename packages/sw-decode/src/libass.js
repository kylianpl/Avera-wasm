// packages/sw-decode/src/libass.js — libass WASM renderer.
// Vendor: vendor/libass/libass.mjs (libass + FreeType + FriBidi + HarfBuzz).
// One renderer per worker/session; call render(nowMs) and draw the RGBA frame.
import createLibassModule from "../vendor/libass/libass.mjs";

let modulePromise = null;
async function loadModule() {
  if (!modulePromise) {
    modulePromise = (async () => {
      const mod = await createLibassModule();
      return {
        mod,
        create: mod.cwrap("assr_create", "number", ["number", "number"]),
        addFont: mod.cwrap("assr_add_font", "number", ["string", "number", "number"]),
        setFonts: mod.cwrap("assr_set_fonts", null, []),
        header: mod.cwrap("assr_header", null, ["number", "number"]),
        chunk: mod.cwrap("assr_chunk", null, ["number", "number", "number", "number"]),
        setSize: mod.cwrap("assr_set_frame_size", null, ["number", "number"]),
        render: mod.cwrap("assr_render", "number", ["number", "number", "number", "number", "number"]),
        clear: mod.cwrap("assr_clear", null, []),
        destroy: mod.cwrap("assr_destroy", null, []),
      };
    })();
  }
  return modulePromise;
}

export class LibassRenderer {
  constructor(api, width, height) {
    this.api = api;
    this.mod = api.mod;
    this.width = width;
    this.height = height;
    this._outPtr = this.mod._malloc(width * height * 4);
    this._pW = this.mod._malloc(4);
    this._pH = this.mod._malloc(4);
  }

  addFont(name, bytes) {
    if (!bytes?.length) return;
    const p = this.mod._malloc(bytes.length);
    this.mod.HEAPU8.set(bytes, p);
    try { this.api.addFont(name, p, bytes.length); } finally { this.mod._free(p); }
  }

  setFonts() {
    try { this.api.setFonts(); } catch {}
  }

  header(bytes) {
    if (!bytes?.length) return;
    const p = this.mod._malloc(bytes.length);
    this.mod.HEAPU8.set(bytes, p);
    try { this.api.header(p, bytes.length); } finally { this.mod._free(p); }
  }

  chunk(line, startMs, durationMs) {
    const bytes = new TextEncoder().encode(String(line));
    if (!bytes.length) return;
    const p = this.mod._malloc(bytes.length + 1);
    this.mod.HEAPU8.set(bytes, p);
    this.mod.HEAPU8[p + bytes.length] = 0;
    try {
      this.api.chunk(p, bytes.length, Math.round(startMs), Math.max(0, Math.round(durationMs)));
    } finally {
      this.mod._free(p);
    }
  }

  setSize(width, height) {
    if (!(width > 0 && height > 0)) return;
    if (width !== this.width || height !== this.height) {
      try { this.mod._free(this._outPtr); } catch {}
      this.width = width;
      this.height = height;
      this._outPtr = this.mod._malloc(width * height * 4);
    }
    this.api.setSize(width, height);
  }

  render(nowMs) {
    const r = this.api.render(
      nowMs, this._outPtr, this.width * this.height * 4,
      this._pW, this._pH,
    );
    if (r < 0) return null;
    if (r === 0) return { width: this.width, height: this.height, data: null };
    const w = this.mod.HEAP32[this._pW / 4];
    const h = this.mod.HEAP32[this._pH / 4];
    const data = new Uint8ClampedArray(
      this.mod.HEAPU8.buffer, this._outPtr, w * h * 4,
    ).slice();
    return { width: w, height: h, data };
  }

  clear() {
    try { this.api.clear(); } catch {}
  }

  destroy() {
    try { this.api.destroy(); } catch {}
    try { this.mod._free(this._outPtr); } catch {}
    try { this.mod._free(this._pW); } catch {}
    try { this.mod._free(this._pH); } catch {}
  }
}

export async function createLibassRenderer(width, height) {
  const api = await loadModule();
  const r = api.create(width, height);
  if (r < 0) throw new Error(`[libass] init failed (${r})`);
  return new LibassRenderer(api, width, height);
}
