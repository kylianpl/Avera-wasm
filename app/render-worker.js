// app/render-worker.js — Slice 1 Phase 3: draw server.
// Receives transferable VideoFrames, paints them on an OffscreenCanvas, closes them.
// No presentation decisions here (queue/clock/stale stay on the decode side):
// this worker isolates GL/upload cost from the demux+decode thread.
import {
  WebGLRenderer,
  WebGPURenderer,
  Canvas2DRenderer,
  GL_OPTS,
  CTX2D_OPTS,
} from "./video-renderer.js";

let renderer = null;
let canvas = null;
let port = null; // to decode worker (acks)
let drawn = 0, replaced = 0; // replaced = frame replaced before redisplay (normal)
// Color/HDR state of the current stream (tone mapping on the WebGL renderer side).
let colorState = { mode: "sdr", bt2020: false, peak: 203 };
// E2E capture (opt-in): canvas image sent back to the main thread.
let capture = false;
let lastCapture = 0;
const CAPTURE_INTERVAL = 40; // ~25 fps

// The frame sent by the decode worker is a payload {source, timestamp, ...},
// not the VideoFrame itself. Close the actual source, otherwise every frame
// leaks and the hardware decoder stalls after a few frames ("A VideoFrame was
// garbage collected without being closed").
function closeFrame(frame) {
  const source = frame?.source || frame?.bitmap || frame;
  try { source?.close?.(); } catch {}
}

function maybeCapture() {
  if (!capture || !canvas) return;
  const now = performance.now();
  if (now - lastCapture < CAPTURE_INTERVAL) return;
  lastCapture = now;
  try {
    createImageBitmap(canvas).then((bitmap) => {
      try {
        self.postMessage({ type: "captureFrame", bitmap, ts: now }, [bitmap]);
      } catch { bitmap.close?.(); }
    }).catch(() => {});
  } catch {}
}
// Current image (transferred): redisplayed on every tick, replaced on
// every new frame, dropped on 'clear'. No queue (decode decides).
let inflight = null;
let inflightDraw = null; // pending draw promise for `inflight` (WebGPU)
let lastFrameTsUs = null;
// Dedicated rAF loop: redisplays the current image (required in WebGL without
// preserveDrawingBuffer — the compositor may invalidate the backbuffer).
// Same pixels as the original worker (which redrew the head on every tick).
let rafId = null, playing = false;
function loop() {
  rafId = null;
  if (!playing) return;
  if (inflight && renderer) {
    try {
      // Re-present the last texture only; never re-upload the source here
      // (the old code called draw() at 120-144 Hz, saturating the GPU).
      const r = renderer.redraw?.();
      if (r && typeof r.then === "function") {
        r.then(() => maybeCapture()).catch((e) => console.error("Renderer redraw error:", e));
      } else {
        maybeCapture();
      }
    } catch (e) {
      console.error("Renderer redraw error:", e);
    }
  }
  rafId = self.requestAnimationFrame(loop);
}
function playLoop() {
  if (rafId === null && playing) rafId = self.requestAnimationFrame(loop);
}

// Display width (physical pixels): the canvas does not paint larger
// than what is visible (4K source in a 1080p window).
let maxDisplayWidth = 0;
let renderPref = ""; // "" = auto; "webgl" | "canvas2d" | "webgpu" (?render=)
let lastDrawMs = 0;
let downscaleCanvas = null;
let downscaleCtx = null;
let downscaleW = 0;
let downscaleH = 0;

/** Downscale a large SDR frame to the display width before upload/copy.
 * Uploading a 4K frame 60 times/s was still the bottleneck on Chrome even
 * after removing the per-rAF uploads; HDR is skipped to preserve PQ/HLG. */
function maybeDownscale(frame) {
  if (colorState.mode !== "sdr") return;
  const maxW = maxDisplayWidth;
  if (!(maxW > 0)) return;
  const source = frame?.source || frame?.bitmap || frame;
  if (!source || source.kind === "rgba") return;
  if (typeof OffscreenCanvas === "undefined") return;
  const srcW = Number(frame.displayWidth) || Number(source.displayWidth) || Number(source.width) || 0;
  const srcH = Number(frame.displayHeight) || Number(source.displayHeight) || Number(source.height) || 0;
  if (!(srcW > 0 && srcH > 0) || srcW < 1600 || srcW <= maxW * 1.25) return;
  const targetW = Math.max(1, Math.round(maxW));
  const targetH = Math.max(1, Math.round(srcH * (targetW / srcW)));
  if (!downscaleCanvas || downscaleW !== targetW || downscaleH !== targetH) {
    downscaleCanvas = new OffscreenCanvas(targetW, targetH);
    downscaleCtx = downscaleCanvas.getContext("2d", { alpha: false });
    downscaleW = targetW;
    downscaleH = targetH;
  }
  try {
    downscaleCtx.imageSmoothingEnabled = true;
    downscaleCtx.imageSmoothingQuality = "low";
    downscaleCtx.drawImage(source, 0, 0, targetW, targetH);
  } catch {
    return; // keep the original frame
  }
  try { source.close?.(); } catch {}
  frame.source = downscaleCanvas;
  frame.displayWidth = targetW;
  frame.displayHeight = targetH;
}
function applyMaxWidth() {
  try { renderer?.setMaxDisplayWidth?.(maxDisplayWidth); } catch {}
}

self.onmessage = async (e) => {
  const d = e.data;
  switch (d.type) {
    case "init":
      canvas = d.canvas;
      port = d.port;
      renderPref = String(d.render ?? "");
      // Frames arrive on the PORT (decode worker), not on self:
      // without onmessage the port queues unread and frames pile up.
      port.onmessage = (ev) => onPortMessage(ev.data);
      renderer = await pickRenderer(canvas);
      applyMaxWidth();
      if (renderer.setColorState) renderer.setColorState(colorState);
      self.postMessage({ type: "renderReady", backend: renderer?.kind ?? "?" });
      break;
    case "play":
      playing = true;
      playLoop();
      break;
    case "pause":
      playing = false;
      if (rafId !== null) { try { self.cancelAnimationFrame(rafId); } catch {} rafId = null; }
      break;
    case "stats":
      self.postMessage({
        type: "renderStats", drawn, replaced, hasFrame: !!inflight,
        frameTsUs: lastFrameTsUs,
        drawMs: Math.round(lastDrawMs * 10) / 10,
        jsHeap: (() => {
          try { return performance.memory?.usedJSHeapSize ?? null; } catch { return null; }
        })(),
      });
      break;
    case "displaySize":
      maxDisplayWidth = Math.max(0, d.width | 0);
      applyMaxWidth();
      break;
    case "capture":
      // E2E test mode (?capture=1): sends canvas ImageBitmaps to
      // the main thread for A/V recording (MediaRecorder).
      capture = !!d.enabled;
      break;
    default:
      break;
  }
};

// Frames + clear from the decode worker (dedicated channel).
async function onPortMessage(d) {
  if (!d) return;
  if (d.type === "frame") {
    // New image to display: replaces the current one (closed), painted
    // immediately (the loop then redisplays it on every tick).
    if (!renderer || !d.frame) {
      // Always acknowledge: the decode worker limits frames in flight (2).
      closeFrame(d.frame);
      try { port?.postMessage({ type: "drawn" }); } catch {}
      return;
    }
    maybeDownscale(d.frame);
    if (inflight) {
      const prev = inflight;
      const prevDraw = inflightDraw;
      // WebGPU may still be using the previous external texture; close after
      // its draw promise settles. WebGL/Canvas2D close immediately.
      if (prevDraw) prevDraw.finally(() => closeFrame(prev)).catch(() => {});
      else closeFrame(prev);
      replaced++;
    }
    inflight = d.frame;
    lastFrameTsUs = Number.isFinite(d.frame.timestamp) ? d.frame.timestamp : null;
    if (lastFrameTsUs != null) {
      try { self.postMessage({ type: "framePts", ptsUs: lastFrameTsUs }); } catch {}
    }
    inflightDraw = null;
    const tDraw = performance.now();
    drawn++;
    const p = drawWithFallback(inflight);
    inflightDraw = p;
    p.then(() => {
      lastDrawMs = performance.now() - tDraw;
      port?.postMessage({ type: "drawn" });
    }).catch((err) => {
      console.error("Renderer draw error:", err);
      try { port?.postMessage({ type: "drawn" }); } catch {}
    });
    return;
  }
  if (d.type === "color") {
    // New color state (open / video track change).
    colorState = { ...colorState, ...(d.state ?? {}) };
    const hdr = colorState.mode === "pq" || colorState.mode === "hlg";
    if (renderer?.setColorState) {
      renderer.setColorState(colorState);
    } else if (hdr && renderer) {
      // WebGPU/Canvas2D: no tone mapping here → switch to WebGL (v1).
      try { renderer.clear?.(); } catch {}
      const next = await pickRenderer(canvas, { preferWebGL: true });
      next.setColorState?.(colorState);
      renderer = next;
      applyMaxWidth();
      console.log(`[render] HDR (${colorState.mode}): WebGL render + tone mapping`);
    }
    if (inflight) {
      try {
        const r = renderer.draw(inflight);
        inflightDraw = r && typeof r.then === "function" ? Promise.resolve(r) : null;
      } catch {}
    }
    return;
  }
  if (d.type === "clear") {
    // Forget the image (seek/track-change) WITHOUT clearing the canvas — parity
    // with the original (old pixels remain until the next frames).
    if (inflight) {
      const prev = inflight;
      const prevDraw = inflightDraw;
      inflight = null;
      inflightDraw = null;
      if (prevDraw) prevDraw.finally(() => closeFrame(prev)).catch(() => {});
      else closeFrame(prev);
    }
    return;
  }
}

async function switchToWebGL() {
  console.warn("[render] WebGPU draw failed, falling back to WebGL");
  renderer = await pickRenderer(canvas, { preferWebGL: true });
  applyMaxWidth();
  if (renderer.setColorState) renderer.setColorState(colorState);
  self.postMessage({ type: "renderReady", backend: renderer?.kind ?? "?" });
}

/** Draw a new frame; if WebGPU rejects (e.g. copy failure), switch to WebGL
 * and retry once. Sync throw and async rejection are both covered. */
async function drawWithFallback(frame) {
  try {
    const r = renderer.draw(frame);
    if (r && typeof r.then === "function") await r;
  } catch (err) {
    if (renderer?.kind === "webgpu") {
      await switchToWebGL();
      return drawWithFallback(frame);
    }
    throw err;
  }
}

async function pickRenderer(c, { preferWebGL = false } = {}) {
  // Raw RGBA frames (no WebCodecs VideoFrame) cannot use importExternalTexture.
  const rawOnly = typeof VideoFrame === "undefined";
  // WebGPU had a blank-canvas regression on mobile; keep it opt-in until
  // the regular-texture path is validated on real devices. WebGL2 + the
  // downscale path is the default; ?render=webgpu enables WebGPU.
  const webgpuAllowed = renderPref === "webgpu";
  // Same order and same probes as the original AVERA (worker.js createRenderer).
  // ?render=webgl|canvas2d: GPU diagnostic/workaround (HDR = WebGL).
  if (!preferWebGL && renderPref === "canvas2d") {
    console.log("Canvas2D forced (?render=canvas2d)");
    const r = new Canvas2DRenderer(c, c.getContext("2d", CTX2D_OPTS));
    r.kind = "2d";
    return r;
  }
  if (!preferWebGL && renderPref === "webgl") {
    const g2 = c.getContext("webgl2", GL_OPTS);
    if (g2) {
      console.log("WebGL2 forced (?render=webgl)");
      const r = new WebGLRenderer(c, "webgl2", g2);
      r.kind = "webgl2";
      return r;
    }
    const g1 = c.getContext("webgl", GL_OPTS);
    if (g1) {
      console.log("WebGL1 forced (?render=webgl)");
      const r = new WebGLRenderer(c, "webgl", g1);
      r.kind = "webgl";
      return r;
    }
    console.warn("WebGL unavailable, falling back automatically");
  }
  if (!preferWebGL && !rawOnly && webgpuAllowed && renderPref !== "canvas2d" && typeof WebGPURenderer !== "undefined" && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        console.log("Using WebGPU renderer");
        const r = new WebGPURenderer(c);
        r.kind = "webgpu";
        return r;
      }
    } catch (e) {
      console.warn("WebGPU not available, falling back to WebGL:", e);
    }
  }
  const gl2 = c.getContext("webgl2", GL_OPTS);
  if (gl2) {
    console.log("Using WebGL2 renderer");
    const r = new WebGLRenderer(c, "webgl2", gl2);
    r.kind = "webgl2";
    return r;
  }
  const gl1 = c.getContext("webgl", GL_OPTS);
  if (gl1) {
    console.log("Using WebGL renderer");
    const r = new WebGLRenderer(c, "webgl", gl1);
    r.kind = "webgl";
    return r;
  }
  console.log("Falling back to Canvas2D renderer");
  const r = new Canvas2DRenderer(c, c.getContext("2d", CTX2D_OPTS));
  r.kind = "2d";
  return r;
}
