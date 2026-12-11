// app/subtitle-render-worker.js — advanced subtitle rendering.
// Serves both ASS (libass WASM) and bitmap PGS/VobSub (FFmpeg WASM) on an
// OffscreenCanvas transferred by the main page. Decoding stays in this worker;
// the main thread only sends packets and render ticks.
import { createLibassRenderer } from "../packages/sw-decode/src/libass.js";
import { createBitmapSubtitleSession } from "../packages/sw-decode/src/bitmap.js";
import { inflateZlibSync } from "../packages/sub-decode/src/ass-zlib.js";

let canvas = null;
let ctx = null;
let width = 0, height = 0;
let mode = "none";
let ass = null;
let bitmap = null;
let bitmapCues = [];
let ready = false;
let pendingChunks = [];
let inkLogged = false;
let chunksReceived = 0;
let chunksProcessed = 0;

function defaultAssHeader(w, h) {
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${w}\nPlayResY: ${h}\n` +
    `WrapStyle: 0\nScaledBorderAndShadow: yes\n\n` +
    `[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n` +
    `Style: Default,Liberation Sans,42,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,20,20,30,1\n\n` +
    `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
}

function resize(w, h) {
  if (!(w > 0 && h > 0)) return;
  width = w; height = h;
  if (canvas) {
    canvas.width = w;
    canvas.height = h;
  }
  ass?.setSize(w, h);
}

function clearCanvas() {
  if (ctx) ctx.clearRect(0, 0, width, height);
}

async function initAss(d) {
  ready = false;
  inkLogged = false;
  chunksReceived = 0;
  chunksProcessed = 0;
  mode = "ass";
  bitmapCues = [];
  bitmap?.destroy();
  bitmap = null;
  if (ass) { ass.destroy(); ass = null; }
  resize(d.width, d.height);
  ass = await createLibassRenderer(width, height);
  let fontCount = 0;
  for (const url of d.fonts ?? []) {
    try {
      const res = await fetch(new URL(url, import.meta.url));
      if (res.ok) {
        ass.addFont(url.split("/").pop(), new Uint8Array(await res.arrayBuffer()));
        fontCount++;
      }
    } catch {}
  }
  // Embedded ASS fonts (Matroska attachments): names must match the ASS
  // Style Fontname (e.g. "JK Gothic M", "Open Sans").
  for (const f of d.fontData ?? []) {
    try {
      const data = f?.data instanceof Uint8Array ? f.data : new Uint8Array(f?.data ?? []);
      if (data.length) {
        ass.addFont(f.name || "font.ttf", data);
        fontCount++;
      }
    } catch {}
  }
  self.postMessage({ type: "fonts", count: fontCount });
  // Fonts must be registered before ass_set_fonts(): libass snapshots its
  // embedded-font provider at that point.
  ass.setFonts();
  const header = d.header?.length
    ? new TextDecoder().decode(d.header)
    : defaultAssHeader(width, height);
  ass.header(new TextEncoder().encode(header));
  clearCanvas();
  ready = true;
  for (const c of pendingChunks) {
    await handleChunk(c);
    chunksProcessed++;
  }
  pendingChunks = [];
}

async function initBitmap(d) {
  ready = false;
  inkLogged = false;
  chunksReceived = 0;
  chunksProcessed = 0;
  mode = "bitmap";
  if (ass) { ass.destroy(); ass = null; }
  bitmap?.destroy();
  bitmap = null;
  bitmapCues = [];
  resize(d.width, d.height);
  bitmap = await createBitmapSubtitleSession({
    family: d.family === "vobsub" ? "vobsub" : "pgs",
    width,
    height,
  });
  clearCanvas();
  ready = true;
  for (const c of pendingChunks) {
    await handleChunk(c);
    chunksProcessed++;
  }
  pendingChunks = [];
}

function renderBitmap(nowMs) {
  clearCanvas();
  let cue = null;
  for (const c of bitmapCues) {
    if (c.startMs <= nowMs && (c.endMs == null || nowMs < c.endMs)) cue = c;
  }
  if (!cue?.bitmap || !ctx) return;
  const b = cue.bitmap;
  const img = new ImageData(b.data, b.w, b.h);
  ctx.putImageData(img, b.x, b.y);
  if (!inkLogged) {
    let ink = 0;
    for (let i = 3; i < b.data.length; i += 4) if (b.data[i]) ink++;
    inkLogged = true;
    self.postMessage({ type: "ink", mode: "bitmap", pixels: ink });
  }
}

async function addBitmapChunk(d) {
  if (!bitmap) return;
  const b = await bitmap.decode(d.data);
  const start = d.startMs;
  if (!b) {
    // Clear packet: close any cue that started before this point.
    for (const c of bitmapCues) if (c.startMs < start) c.endMs = start;
    return;
  }
  for (const c of bitmapCues) if (c.endMs == null && c.startMs < start) c.endMs = start;
  bitmapCues.push({ startMs: start, endMs: d.durationMs > 0 ? start + d.durationMs : null, bitmap: b });
  if (bitmapCues.length > 120) bitmapCues.splice(0, bitmapCues.length - 120);
}

async function handleChunk(d) {
  if (mode === "ass" && ass) {
    // ass_process_chunk expects the raw Matroska event fields:
    // ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text.
    // Timing comes from the packet, not from a Dialogue: header.
    const data = inflateZlibSync(d.data);
    const raw = new TextDecoder("utf-8", { fatal: false }).decode(data).trim();
    if (raw && !/^Dialogue\s*:/i.test(raw)) ass.chunk(raw, d.startMs, d.durationMs || 1000);
  } else if (mode === "bitmap") {
    await addBitmapChunk(d);
  }
}

self.onmessage = async (e) => {
  const d = e.data;
  try {
    if (d.type === "init") {
      canvas = d.canvas;
      ctx = canvas?.getContext("2d", { alpha: true });
      width = d.width; height = d.height;
      if (canvas) { canvas.width = width; canvas.height = height; }
      if (d.mode === "ass") await initAss(d);
      else if (d.mode === "bitmap") await initBitmap(d);
      self.postMessage({ type: "ready", mode: d.mode });
    } else if (d.type === "setMode") {
      if (d.mode === "ass") await initAss(d);
      else if (d.mode === "bitmap") await initBitmap(d);
      else { mode = "none"; ready = false; pendingChunks = []; ass?.destroy(); ass = null; bitmap = null; bitmapCues = []; clearCanvas(); }
      self.postMessage({ type: "ready", mode: d.mode });
    } else if (d.type === "chunks") {
      for (const c of d.chunks ?? []) {
        chunksReceived++;
        if (!ready) { pendingChunks.push(c); }
        else { await handleChunk(c); chunksProcessed++; }
      }
    } else if (d.type === "chunk") {
      chunksReceived++;
      if (!ready) { pendingChunks.push(d); }
      else { await handleChunk(d); chunksProcessed++; }
    } else if (d.type === "render") {
      if (mode === "ass" && ass) {
        const f = ass.render(d.timeMs);
        if (!f?.data) clearCanvas();
        else if (ctx) {
          ctx.putImageData(new ImageData(f.data, f.width, f.height), 0, 0);
          if (!inkLogged) {
            let ink = 0;
            for (let i = 3; i < f.data.length; i += 4) if (f.data[i]) ink++;
            inkLogged = true;
            self.postMessage({ type: "ink", mode: "ass", pixels: ink });
          }
        }
      } else if (mode === "bitmap") {
        renderBitmap(d.timeMs);
      }
      // Ack even when not ready yet, so the main thread never stays
      // "in flight" and can request the next frame.
      self.postMessage({ type: "rendered" });
    } else if (d.type === "stats") {
      self.postMessage({
        type: "subStats",
        mode,
        pending: pendingChunks.length,
        cues: bitmapCues.length,
        received: chunksReceived,
        processed: chunksProcessed,
        backlog: Math.max(0, chunksReceived - chunksProcessed),
        jsHeap: (() => {
          try { return performance.memory?.usedJSHeapSize ?? null; } catch { return null; }
        })(),
      });
    } else if (d.type === "resize") {
      resize(d.width, d.height);
    } else if (d.type === "clear") {
      clearCanvas();
      ass?.clear();
      bitmapCues = [];
      bitmap?.reset();
      pendingChunks = [];
      inkLogged = false;
      chunksReceived = 0;
      chunksProcessed = 0;
    }
  } catch (err) {
    self.postMessage({ type: "error", error: String(err?.message ?? err) });
  }
};
