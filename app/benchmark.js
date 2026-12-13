// app/benchmark.js — device benchmark page (no telemetry, explicit consent).
//
// Runs synthetic WebCodecs/render/audio/subtitle benchmarks, collects the
// browser/GPU capabilities and (optionally) the last player counters kept in
// sessionStorage. The JSON report is only sent after the user checks the
// consent box and clicks Send.

import {
  summarize,
  round,
  makeReport,
  validateEndpoint,
} from "./benchmark-core.mjs";
import { BENCHMARK_ENDPOINT } from "./benchmark-config.js";

const $ = (id) => document.getElementById(id);
const els = {
  run: $("run"),
  stop: $("stop"),
  heavy: $("heavy"),
  pipeline: $("pipeline"),
  pipelinePreview: $("pipelinePreview"),
  bar: $("bar"),
  status: $("status"),
  log: $("log"),
  results: $("results"),
  comment: $("comment"),
  download: $("download"),
  copy: $("copy"),
  send: $("send"),
  consent: $("consent"),
  endpoint: $("endpoint"),
  sendStatus: $("sendStatus"),
  preview: $("preview"),
  size: $("size"),
};

let running = false;
let stopRequested = false;
let sending = false;
let report = null;
let reportId = null;
let environment = null;
let capabilities = null;
let appVersion = null;
let benchmarks = null;

const now = () => performance.now();
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isFn = (name) => typeof globalThis[name] === "function";

function log(line) {
  const t = new Date().toLocaleTimeString();
  els.log.textContent += `[${t}] ${line}\n`;
  els.log.scrollTop = els.log.scrollHeight;
}

function status(text, pct = null) {
  els.status.textContent = text;
  if (pct != null) els.bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
}

function escaped(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function makeCanvas(width, height) {
  if (typeof OffscreenCanvas !== "undefined") {
    try {
      return new OffscreenCanvas(width, height);
    } catch {}
  }
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return c;
}

function sourceCanvas(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("2D canvas unavailable");
  const g = ctx.createLinearGradient(0, 0, width, height);
  g.addColorStop(0, "#0b1d3a");
  g.addColorStop(0.5, "#2b6cb0");
  g.addColorStop(1, "#f6ad55");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#ffffff";
  ctx.globalAlpha = 0.75;
  for (let i = 0; i < 12; i++) {
    const s = Math.max(8, width / 20);
    ctx.fillRect((i * 97) % width, (i * 53) % height, s, s);
  }
  ctx.globalAlpha = 1;
  return canvas;
}

// ---------------------------------------------------------------- environment

async function collectGpu() {
  const out = { webgl2: null, webgpu: null };
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: false });
    if (gl) {
      // Firefox deprecates WEBGL_debug_renderer_info; RENDERER is enough
      // (and RFP masks it anyway).
      const isFirefox = /Firefox\//.test(navigator.userAgent);
      const dbg = isFirefox ? null : gl.getExtension("WEBGL_debug_renderer_info");
      out.webgl2 = {
        vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
        renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        version: gl.getParameter(gl.VERSION),
        shadingLanguage: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
        maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
        maxRenderbufferSize: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
        maxViewport: Array.from(gl.getParameter(gl.MAX_VIEWPORT_DIMS) ?? []),
      };
    }
  } catch (e) {
    out.webgl2 = { error: String(e?.message ?? e) };
  }
  try {
    if (navigator.gpu) {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        const info = adapter.info ?? {};
        out.webgpu = {
          vendor: info.vendor ?? null,
          architecture: info.architecture ?? null,
          device: info.device ?? null,
          description: info.description ?? null,
          features: Array.from(adapter.features ?? []),
          limits: adapter.limits ? {
            maxTextureDimension2D: adapter.limits.maxTextureDimension2D,
            maxBufferSize: adapter.limits.maxBufferSize,
            maxComputeWorkgroupStorageSize: adapter.limits.maxComputeWorkgroupStorageSize,
          } : null,
        };
      }
    }
  } catch (e) {
    out.webgpu = { error: String(e?.message ?? e) };
  }
  return out;
}

async function collectEnvironment() {
  const nav = navigator;
  const uaData = nav.userAgentData ?? null;
  const env = {
    userAgent: nav.userAgent,
    userAgentData: uaData ? {
      brands: uaData.brands?.map((b) => `${b.brand} ${b.version}`) ?? null,
      mobile: uaData.mobile ?? null,
      platform: uaData.platform ?? null,
    } : null,
    platform: nav.platform ?? null,
    language: nav.language ?? null,
    languages: nav.languages ? Array.from(nav.languages) : null,
    hardwareConcurrency: nav.hardwareConcurrency ?? null,
    deviceMemoryGB: nav.deviceMemory ?? null,
    maxTouchPoints: nav.maxTouchPoints ?? null,
    screen: {
      width: screen.width,
      height: screen.height,
      colorDepth: screen.colorDepth,
      pixelRatio: devicePixelRatio,
    },
    crossOriginIsolated: !!globalThis.crossOriginIsolated,
    secureContext: !!globalThis.isSecureContext,
    features: {
      sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
      atomics: typeof Atomics !== "undefined",
      webgl2: !!document.createElement("canvas").getContext("webgl2"),
      webgpu: !!navigator.gpu,
      offscreenCanvas: typeof OffscreenCanvas !== "undefined",
      videoFrame: typeof VideoFrame !== "undefined",
      videoDecoder: isFn("VideoDecoder"),
      audioDecoder: isFn("AudioDecoder"),
      videoEncoder: isFn("VideoEncoder"),
      audioEncoder: isFn("AudioEncoder"),
      audioWorklet: typeof AudioContext !== "undefined" && "audioWorklet" in AudioContext.prototype,
      documentPictureInPicture: !!globalThis.documentPictureInPicture,
      mediaRecorder: typeof MediaRecorder !== "undefined",
      mediaSource: typeof MediaSource !== "undefined",
    },
    gpu: await collectGpu(),
    storage: null,
    connection: null,
  };
  try {
    const estimate = nav.storage && nav.storage.estimate ? await nav.storage.estimate() : null;
    if (estimate) env.storage = { usage: estimate.usage ?? null, quota: estimate.quota ?? null };
  } catch {}
  const c = nav.connection;
  if (c) env.connection = {
    effectiveType: c.effectiveType ?? null,
    downlinkMbps: c.downlink ?? null,
    rttMs: c.rtt ?? null,
    saveData: c.saveData ?? null,
  };
  try {
    const res = await fetch("../version.json", { cache: "no-cache" });
    if (res.ok) appVersion = await res.json();
  } catch {}
  return env;
}

const VIDEO_CODECS = [
  { id: "h264-baseline", codec: "avc1.42001E", container: "video/mp4" },
  { id: "h264-high", codec: "avc1.640033", container: "video/mp4" },
  { id: "hevc-main", codec: "hvc1.1.6.L93.B0", container: "video/mp4" },
  { id: "vp8", codec: "vp8", container: "video/webm" },
  { id: "vp9", codec: "vp09.00.10.08", container: "video/webm" },
  { id: "av1", codec: "av01.0.05M.08", container: "video/mp4" },
];
const VIDEO_SIZES = [
  { id: "720p", width: 1280, height: 720 },
  { id: "1080p", width: 1920, height: 1080 },
  { id: "4K", width: 3840, height: 2160 },
];
const AUDIO_CODECS = [
  { id: "aac-lc", codec: "mp4a.40.2", container: "audio/mp4" },
  { id: "opus", codec: "opus", container: "audio/webm" },
  { id: "ac3", codec: "ac-3", container: "audio/mp4" },
  { id: "eac3", codec: "ec-3", container: "audio/mp4" },
  { id: "mp3", codec: "mp3", container: "audio/mpeg" },
  { id: "flac", codec: "flac", container: "audio/flac" },
];

async function supportVideo(codec, width, height, hardwareAcceleration) {
  if (!isFn("VideoDecoder")) return { supported: false, error: "VideoDecoder unavailable" };
  try {
    const cfg = { codec, codedWidth: width, codedHeight: height };
    if (hardwareAcceleration) cfg.hardwareAcceleration = hardwareAcceleration;
    const r = await VideoDecoder.isConfigSupported(cfg);
    return { supported: !!r.supported, error: r.supported ? null : (r.config ? null : "not supported") };
  } catch (e) {
    return { supported: false, error: String(e?.message ?? e) };
  }
}

async function mediaInfo(kind, item, size = null) {
  const mc = navigator.mediaCapabilities;
  if (!mc?.decodingInfo) return null;
  try {
    const body = { type: "file" };
    if (kind === "video") {
      body.video = {
        contentType: `${item.container}; codecs="${item.codec}"`,
        width: size.width,
        height: size.height,
        bitrate: Math.max(1_000_000, Math.round(size.width * size.height * 1.5)),
        framerate: 30,
      };
    } else {
      body.audio = {
        contentType: `${item.container}; codecs="${item.codec}"`,
        channels: "2",
        samplerate: 48000,
        bitrate: 128000,
      };
    }
    const r = await mc.decodingInfo(body);
    return { supported: !!r.supported, smooth: r.smooth ?? null, powerEfficient: r.powerEfficient ?? null };
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}

async function collectCapabilities() {
  const video = [];
  for (const item of VIDEO_CODECS) {
    for (const size of VIDEO_SIZES) {
      const r = await supportVideo(item.codec, size.width, size.height);
      const entry = {
        id: item.id,
        codec: item.codec,
        size: size.id,
        width: size.width,
        height: size.height,
        supported: r.supported,
        error: r.error,
      };
      if (item.id.startsWith("h264") || item.id === "hevc-main") {
        entry.mediaCapabilities = await mediaInfo("video", item, size);
      }
      video.push(entry);
    }
  }
  const accel = [];
  for (const id of ["h264-high", "hevc-main"]) {
    const item = VIDEO_CODECS.find((c) => c.id === id);
    for (const size of [VIDEO_SIZES[1], VIDEO_SIZES[2]]) {
      for (const mode of ["prefer-hardware", "prefer-software"]) {
        const r = await supportVideo(item.codec, size.width, size.height, mode);
        accel.push({ id, codec: item.codec, size: size.id, mode, supported: r.supported, error: r.error });
      }
    }
  }
  const audio = [];
  for (const item of AUDIO_CODECS) {
    let supported = false;
    let error = null;
    if (isFn("AudioDecoder")) {
      try {
        const r = await AudioDecoder.isConfigSupported({
          codec: item.codec,
          sampleRate: 48000,
          numberOfChannels: 2,
        });
        supported = !!r.supported;
      } catch (e) {
        error = String(e?.message ?? e);
      }
    } else {
      error = "AudioDecoder unavailable";
    }
    audio.push({
      id: item.id,
      codec: item.codec,
      supported,
      error,
      mediaCapabilities: await mediaInfo("audio", item),
    });
  }
  const encoders = { video: [], audio: [] };
  if (isFn("VideoEncoder")) {
    for (const item of [
      { id: "vp8", codec: "vp8" },
      { id: "h264", codec: "avc1.42001E" },
      { id: "vp9", codec: "vp09.00.10.08" },
    ]) {
      for (const size of [VIDEO_SIZES[0], VIDEO_SIZES[1]]) {
        try {
          const r = await VideoEncoder.isConfigSupported({
            codec: item.codec,
            width: size.width,
            height: size.height,
            bitrate: 2_000_000,
            framerate: 30,
          });
          encoders.video.push({ id: item.id, codec: item.codec, size: size.id, supported: !!r.supported });
        } catch (e) {
          encoders.video.push({ id: item.id, codec: item.codec, size: size.id, supported: false, error: String(e?.message ?? e) });
        }
      }
    }
  }
  if (isFn("AudioEncoder")) {
    for (const item of [
      { id: "opus", codec: "opus" },
      { id: "aac-lc", codec: "mp4a.40.2" },
    ]) {
      try {
        const r = await AudioEncoder.isConfigSupported({
          codec: item.codec,
          sampleRate: 48000,
          numberOfChannels: 2,
          bitrate: 128000,
        });
        encoders.audio.push({ id: item.id, codec: item.codec, supported: !!r.supported });
      } catch (e) {
        encoders.audio.push({ id: item.id, codec: item.codec, supported: false, error: String(e?.message ?? e) });
      }
    }
  }
  return { video, accel, audio, encoders };
}

// ---------------------------------------------------------------- render

const VERT = `attribute vec2 p; varying vec2 uv; void main(){ uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
const FRAG = `precision mediump float; varying vec2 uv; uniform sampler2D tex; void main(){ gl_FragColor = texture2D(tex, uv); }`;

function compile(gl, type, source) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(sh) || "shader compile failed");
  }
  return sh;
}

async function benchWebGL(width, height, source) {
  const canvas = makeCanvas(width, height);
  const gl = canvas.getContext("webgl2", {
    antialias: false,
    alpha: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
    preserveDrawingBuffer: false,
  });
  if (!gl) return null;
  try {
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error("program link failed");
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.viewport(0, 0, width, height);

    const uploads = [];
    const frames = [];
    const warm = 3;
    const iterations = width * height > 6_000_000 ? 18 : 40;
    for (let i = 0; i < warm + iterations; i++) {
      const t0 = now();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      const t1 = now();
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.finish();
      // gl.finish() alone can return before Chrome's GPU process is done;
      // a 1-pixel readback forces completion so the frame timing is real.
      try { gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); } catch {}
      const t2 = now();
      if (i >= warm) {
        uploads.push(t1 - t0);
        frames.push(t2 - t0);
      }
      if (i % 5 === 4) await sleep(0);
    }
    const frameSummary = summarize(frames);
    return {
      backend: "webgl2",
      width,
      height,
      upload: summarize(uploads),
      frame: frameSummary,
      fps: frameSummary ? round(1000 / frameSummary.mean, 1) : null,
    };
  } finally {
    // Let the context be garbage-collected; calling loseContext() logs a
    // "WebGL context was lost" warning in Firefox.
  }
}

async function benchWebGPU(width, height, source) {
  if (!navigator.gpu) return null;
  let device = null;
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return null;
    device = await adapter.requestDevice();
    const texture = device.createTexture({
      size: { width, height },
      format: "rgba8unorm",
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    const times = [];
    const warm = 2;
    const iterations = width * height > 6_000_000 ? 12 : 24;
    for (let i = 0; i < warm + iterations; i++) {
      const t0 = now();
      device.queue.copyExternalImageToTexture({ source }, { texture }, { width, height });
      await device.queue.onSubmittedWorkDone();
      const dt = now() - t0;
      if (i >= warm) times.push(dt);
      if (i % 4 === 3) await sleep(0);
    }
    const summary = summarize(times);
    return {
      backend: "webgpu",
      width,
      height,
      upload: summary,
      frame: summary,
      fps: summary ? round(1000 / summary.mean, 1) : null,
    };
  } catch (e) {
    return { backend: "webgpu", width, height, error: String(e?.message ?? e) };
  } finally {
    try { device?.destroy?.(); } catch {}
  }
}

async function benchCanvas2D(width, height, source) {
  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return null;
  const times = [];
  const warm = 3;
  const iterations = width * height > 6_000_000 ? 20 : 50;
  for (let i = 0; i < warm + iterations; i++) {
    const t0 = now();
    ctx.drawImage(source, 0, 0, width, height);
    // drawImage is queued: force rasterization so the timing is meaningful.
    try { ctx.getImageData(0, 0, 1, 1); } catch {}
    const dt = now() - t0;
    if (i >= warm) times.push(dt);
    if (i % 8 === 7) await sleep(0);
  }
  const summary = summarize(times);
  return {
    backend: "canvas2d",
    width,
    height,
    upload: summary,
    frame: summary,
    fps: summary ? round(1000 / summary.mean, 1) : null,
  };
}

async function benchRenderAll() {
  const out = [];
  for (const size of [
    { label: "1080p", width: 1920, height: 1080 },
    { label: "4K", width: 3840, height: 2160 },
  ]) {
    if (stopRequested) break;
    status(`Render ${size.label}…`, null);
    const source = sourceCanvas(size.width, size.height);
    const runners = [
      ["webgl2", benchWebGL],
      ["webgpu", benchWebGPU],
      ["canvas2d", benchCanvas2D],
    ];
    for (const [name, fn] of runners) {
      if (stopRequested) break;
      log(`render ${name} ${size.label}`);
      try {
        const r = await fn(size.width, size.height, source);
        if (r) out.push({ ...r, size: size.label });
      } catch (e) {
        out.push({ backend: name, size: size.label, width: size.width, height: size.height, error: String(e?.message ?? e) });
      }
      await sleep(0);
    }
  }
  return out;
}

// ---------------------------------------------------------------- decode

async function encodeClip({ codec, width, height, frames = 45 }) {
  if (!isFn("VideoEncoder")) return null;
  const cfg = {
    codec,
    width,
    height,
    bitrate: Math.max(1_500_000, Math.round(width * height * 2)),
    framerate: 30,
  };
  let support = null;
  try {
    support = await VideoEncoder.isConfigSupported(cfg);
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
  if (!support?.supported) return { error: "encoder config not supported" };
  const chunks = [];
  let decoderConfig = null;
  let encodeError = null;
  const canvas = sourceCanvas(width, height);
  const ctx = canvas.getContext("2d", { alpha: false });
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig) decoderConfig = meta.decoderConfig;
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      chunks.push({ type: chunk.type, timestamp: chunk.timestamp, duration: chunk.duration, data });
    },
    error: (e) => { encodeError = e; },
  });
  try {
    encoder.configure(cfg);
  } catch (e) {
    try { encoder.close(); } catch {}
    return { error: `configure: ${e?.message ?? e}` };
  }
  const t0 = now();
  for (let i = 0; i < frames; i++) {
    if (encoder.state !== "configured") {
      encodeError = encodeError ?? new Error(`encoder state ${encoder.state}`);
      break;
    }
    if (ctx) {
      const g = ctx.createLinearGradient(0, 0, width, height);
      g.addColorStop(0, `hsl(${(i * 7) % 360} 70% 45%)`);
      g.addColorStop(1, `hsl(${(i * 7 + 140) % 360} 70% 35%)`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = "#fff";
      ctx.fillRect((i * 13) % Math.max(1, width - 80), height / 2, 80, 80);
    }
    const frame = new VideoFrame(canvas, {
      timestamp: Math.round((i * 1_000_000) / 30),
      duration: Math.round(1_000_000 / 30),
    });
    try {
      encoder.encode(frame, { keyFrame: i % 30 === 0 });
    } catch (e) {
      encodeError = encodeError ?? e;
      try { frame.close(); } catch {}
      break;
    }
    try { frame.close(); } catch {}
    if (i % 10 === 9) await sleep(0);
  }
  try {
    await encoder.flush();
  } catch (e) {
    encodeError = encodeError ?? e;
  }
  const encodeMs = now() - t0;
  try { encoder.close(); } catch {}
  if (encodeError) return { error: String(encodeError?.message ?? encodeError) };
  if (!chunks.length) return { error: "encoder produced no chunks" };
  return {
    codec,
    width,
    height,
    frames: chunks.length,
    encodeMs: round(encodeMs),
    encodeFps: round((chunks.length * 1000) / Math.max(1, encodeMs), 1),
    decoderConfig,
    chunks,
  };
}

async function decodeClip(encoded, accel) {
  if (!encoded || encoded.error || !isFn("VideoDecoder")) {
    return { supported: false, error: encoded?.error ?? "VideoDecoder unavailable" };
  }
  const base = encoded.decoderConfig
    ? { ...encoded.decoderConfig }
    : { codec: encoded.codec, codedWidth: encoded.width, codedHeight: encoded.height };
  const cfg = { ...base, hardwareAcceleration: accel };
  try {
    const support = await VideoDecoder.isConfigSupported(cfg);
    if (!support.supported) return { supported: false, error: "config not supported" };
  } catch (e) {
    return { supported: false, error: String(e?.message ?? e) };
  }
  let out = 0;
  let decodeError = null;
  const decoder = new VideoDecoder({
    output: (frame) => {
      out++;
      try { frame.close(); } catch {}
    },
    error: (e) => { decodeError = e; },
  });
  try {
    decoder.configure(cfg);
    const t0 = now();
    for (const c of encoded.chunks) {
      decoder.decode(new EncodedVideoChunk({
        type: c.type,
        timestamp: c.timestamp,
        duration: c.duration,
        data: c.data,
      }));
    }
    await decoder.flush();
    const ms = now() - t0;
    if (decodeError) return { supported: false, error: String(decodeError?.message ?? decodeError) };
    return {
      supported: true,
      accel,
      frames: out,
      ms: round(ms),
      fps: round((out * 1000) / Math.max(1, ms), 1),
    };
  } catch (e) {
    return { supported: false, error: String(e?.message ?? e) };
  } finally {
    try { decoder.close(); } catch {}
  }
}

async function benchDecodeAll() {
  if (!isFn("VideoEncoder")) return [{ note: "VideoEncoder unavailable; decode benchmark skipped" }];
  const out = [];
  const clips = [
    { id: "vp8-720p", codec: "vp8", width: 1280, height: 720 },
    { id: "vp8-1080p", codec: "vp8", width: 1920, height: 1080 },
    { id: "h264-720p", codec: "avc1.42001E", width: 1280, height: 720 },
    { id: "h264-1080p", codec: "avc1.640028", width: 1920, height: 1080 },
    { id: "vp9-1080p", codec: "vp09.00.10.08", width: 1920, height: 1080 },
  ];
  for (const clip of clips) {
    if (stopRequested) break;
    status(`Encode ${clip.id}…`, null);
    log(`encode ${clip.id}`);
    const encoded = await encodeClip(clip);
    if (!encoded || encoded.error) {
      out.push({ id: clip.id, codec: clip.codec, width: clip.width, height: clip.height, error: encoded?.error ?? "encode failed" });
      continue;
    }
    const entry = {
      id: clip.id,
      codec: clip.codec,
      width: clip.width,
      height: clip.height,
      frames: encoded.frames,
      encodeMs: encoded.encodeMs,
      encodeFps: encoded.encodeFps,
      hardware: await decodeClip(encoded, "prefer-hardware"),
      software: await decodeClip(encoded, "prefer-software"),
    };
    out.push(entry);
    await sleep(0);
  }
  return out;
}

// ---------------------------------------------------------------- WASM HEVC threads

/** Decode the same HEVC access units repeatedly with the single-thread
 *  libde265 module and with the 4-worker pthread build. This isolates the
 *  decoder from playback/render pacing (a 640x360 clip is already real-time
 *  in the player, so the pipeline numbers cannot show the thread gain). */
async function benchWasmHevcThreads() {
  const fixture = await fetchFixture("hevc-1080p-sample.mkv");
  const [
    { CompatLib, ff_init_demuxer_file, ff_read_frame_multi, AVERROR_EOF, AVMEDIA_TYPE_VIDEO },
    { createHEVCSession },
  ] = await Promise.all([
    import("../packages/demux-compat/src/compat.js"),
    import("../packages/sw-decode/src/index.js"),
  ]);
  const data = new Uint8Array(fixture.buf);
  const lib = new CompatLib();
  const name = "hevc-bench.mkv";
  await lib.mkblockreaderdev(name, data.length);
  lib.onblockread = async (filename, pos) => {
    const start = Math.floor(pos / 1048576) * 1048576;
    const end = Math.min(data.length, start + 1048576);
    await lib.ff_block_reader_dev_send(name, start, data.subarray(start, end));
  };
  const [session, streams] = await ff_init_demuxer_file(lib, name);
  const video = streams.find((s) => s.codec_type === AVMEDIA_TYPE_VIDEO);
  if (!video) throw new Error("HEVC fixture has no video stream");
  const packets = [];
  let eof = false;
  while (!eof && packets.length < 20000) {
    const [res, dict] = await ff_read_frame_multi(session, {}, { limit: 262144 });
    if (res === AVERROR_EOF) { eof = true; break; }
    if (res !== 0) break;
    for (const p of dict[video.index] ?? []) packets.push(p);
  }
  if (!packets.length) throw new Error("HEVC fixture produced no packets");

  const decodePass = async (requestedThreads, passes) => {
    let actualThreads = 0;
    const runOnce = async () => {
      const ctx = await createHEVCSession(video.codecpar, { threads: requestedThreads });
      actualThreads = Math.max(actualThreads, ctx.threads ?? 0);
      let frames = 0;
      for (const packet of packets) {
        if (stopRequested) break;
        frames += ctx.decode(packet.data, packet.pts).length;
      }
      if (!stopRequested) frames += ctx.flush().length;
      ctx.destroy();
      return frames;
    };
    await runOnce(); // warmup: module/worker-pool load, first-frame costs
    const t0 = now();
    let frames = 0;
    let done = 0;
    for (let i = 0; i < passes && !stopRequested; i++) {
      frames += await runOnce();
      done++;
    }
    const ms = now() - t0;
    return {
      requestedThreads,
      threads: actualThreads,
      passes: done,
      frames,
      ms: round(ms),
      fps: round((frames * 1000) / Math.max(1, ms), 1),
    };
  };

  const one = await decodePass(0, 2);
  const four = await decodePass(4, 2);
  return {
    fixture: "hevc-1080p-sample.mkv",
    width: video.width ?? video.codecpar?.width ?? null,
    height: video.height ?? video.codecpar?.height ?? null,
    accessUnits: packets.length,
    one,
    four,
    speedup: one.fps > 0 ? round(four.fps / one.fps, 2) : null,
  };
}

// ---------------------------------------------------------------- audio

async function benchAudio() {
  const out = { offlineRender: null, encoders: capabilities?.encoders?.audio ?? [] };
  try {
    const seconds = 1;
    const ctx = new OfflineAudioContext(2, 48000 * seconds, 48000);
    for (let i = 0; i < 6; i++) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 180 * (i + 1);
      gain.gain.value = 0.04;
      osc.connect(gain).connect(ctx.destination);
      osc.start(0);
      osc.stop(seconds);
    }
    const t0 = now();
    await ctx.startRendering();
    const ms = now() - t0;
    out.offlineRender = {
      seconds,
      ms: round(ms),
      realtimeFactor: round((seconds * 1000) / Math.max(1, ms), 2),
    };
  } catch (e) {
    out.offlineRender = { error: String(e?.message ?? e) };
  }
  return out;
}

// ---------------------------------------------------------------- subtitles

async function benchLibassOne(width, height, frames) {
  const { createLibassRenderer } = await import("../packages/sw-decode/src/libass.js");
  const renderer = await createLibassRenderer(width, height);
  try {
    try {
      const res = await fetch("./fonts/LiberationSans-Regular.ttf");
      if (res.ok) {
        renderer.addFont("Liberation Sans", new Uint8Array(await res.arrayBuffer()));
      }
    } catch {}
    renderer.setFonts();
    const header = [
      "[Script Info]",
      "ScriptType: v4.00+",
      `PlayResX: ${width}`,
      `PlayResY: ${height}`,
      "",
      "[V4+ Styles]",
      "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
      "Style: Default,Liberation Sans,64,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,20,20,30,1",
      "",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ].join("\n");
    renderer.header(new TextEncoder().encode(header));
    renderer.chunk(
      "Dialogue: 0,0:00:00.00,0:00:10.00,Default,,0,0,0,,AVera Player benchmark — 0123456789 — 字幕テスト",
      0,
      10000,
    );
    for (let i = 0; i < 4; i++) renderer.render(i * 16);
    const times = [];
    for (let i = 0; i < frames; i++) {
      const t0 = now();
      renderer.render(i * 16);
      times.push(now() - t0);
    }
    const summary = summarize(times);
    return {
      width,
      height,
      frames,
      render: summary,
      fps: summary ? round(1000 / summary.mean, 1) : null,
    };
  } finally {
    try { renderer.destroy(); } catch {}
  }
}

async function benchLibass() {
  const out = [];
  for (const [width, height, frames] of [[1920, 1080, 60], [3840, 2160, 12]]) {
    if (stopRequested) break;
    status(`libass ${width}x${height}…`, null);
    log(`libass ${width}x${height}`);
    try {
      out.push(await benchLibassOne(width, height, frames));
    } catch (e) {
      out.push({ width, height, error: String(e?.message ?? e) });
    }
    await sleep(0);
  }
  return out;
}

// ---------------------------------------------------------------- player

const PLAYER_FIXTURES = [
  { id: "mkv-h264-aac", file: "av-sync-10s.mkv", type: "video/x-matroska", seconds: 6, query: "" },
  { id: "mkv-h264-aac-sw", file: "av-sync-10s.mkv", type: "video/x-matroska", seconds: 6, query: "&fallback=1" },
  { id: "mkv-ass-srt", file: "mkv-sub-srt-ass.mkv", type: "video/x-matroska", seconds: 6, query: "" },
  { id: "mkv-hevc", file: "hevc-sample.mkv", type: "video/x-matroska", seconds: 6, query: "" },
  { id: "avi-h264-aac", file: "avi-h264-aac.avi", type: "video/x-msvideo", seconds: 6, query: "" },
  { id: "ts-h264-aac", file: "ts-h264-aac.ts", type: "video/mp2t", seconds: 6, query: "" },
  { id: "ogg-opus", file: "ogg-opus.ogg", type: "audio/ogg", seconds: 5, query: "" },
  { id: "flac", file: "flac-stereo.flac", type: "audio/flac", seconds: 5, query: "" },
];

const fixtureCache = new Map();

async function fetchFixture(file) {
  if (fixtureCache.has(file)) return fixtureCache.get(file);
  const urls = [
    new URL(`./benchmark/fixtures/${file}`, location.href),
    new URL(`../tests/fixtures/${file}`, location.href),
  ];
  let lastError = null;
  for (const url of urls) {
    try {
      const res = await fetch(url, { cache: "force-cache" });
      if (res.ok) {
        const buf = await res.arrayBuffer();
        const out = { url: url.href, buf };
        fixtureCache.set(file, out);
        return out;
      }
      lastError = new Error(`${url.pathname}: HTTP ${res.status}`);
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError ?? new Error(`fixture ${file} unavailable`);
}

function waitFor(fn, timeout = 15000, interval = 100) {
  return new Promise((resolve, reject) => {
    const started = now();
    const tick = () => {
      let ok = false;
      try { ok = !!fn(); } catch {}
      if (ok) return resolve();
      if (now() - started > timeout) return reject(new Error("timeout"));
      setTimeout(tick, interval);
    };
    tick();
  });
}

async function runPlayerFixture(fixture) {
  let fixtureData = null;
  try {
    fixtureData = await fetchFixture(fixture.file);
  } catch (e) {
    return { id: fixture.id, file: fixture.file, error: String(e?.message ?? e) };
  }
  const { url: fixtureUrl, buf } = fixtureData;
  const iframe = document.createElement("iframe");
  iframe.setAttribute("title", `player ${fixture.id}`);
  iframe.src = `./index.html?bench=1&debug=1&src=${encodeURIComponent(fixtureUrl)}${fixture.query ?? ""}`;
  els.pipelinePreview.replaceChildren(iframe);
  const win = () => iframe.contentWindow;
  try {
    await waitFor(() => {
      const w = win();
      const b = w?.document?.getElementById("playStopButton");
      return w?.__averaDebug && b && !b.disabled;
    }, 20000);
    try {
      const vol = win().document.getElementById("volumeControl");
      if (vol) {
        vol.value = "0";
        vol.dispatchEvent(new Event("input", { bubbles: true }));
      }
    } catch {}
    try {
      const sub = win().document.getElementById("subtitleStream");
      const opt = sub
        ? Array.from(sub.options).find((o) => Number(o.value) >= 0)
        : null;
      if (opt) {
        sub.value = opt.value;
        sub.dispatchEvent(new Event("change", { bubbles: true }));
      }
    } catch {}
    win().document.getElementById("playStopButton").click();
    await waitFor(() => {
      const b = win()?.document?.getElementById("playStopButton");
      return b && !b.classList.contains("paused");
    }, 8000).catch(() => {});

    const samples = [];
    const started = now();
    while (now() - started < fixture.seconds * 1000) {
      await sleep(1000);
      const w = win();
      if (!w) break;
      let st = null;
      try { st = await w.__averaDebug.stats(); } catch {}
      const hist = w.__playbackHistory ?? [];
      const last = hist[hist.length - 1] ?? {};
      const sub = w.__subStats ?? {};
      samples.push({
        mt: last.mt ?? null,
        av: last.av ?? st?.avDriftMs ?? null,
        vo: last.vo ?? st?.vOut ?? null,
        vf: last.vf ?? st?.vFed ?? null,
        vq: last.vq ?? st?.vQ ?? null,
        aq: last.aq ?? st?.aQ ?? null,
        ring: last.ring ?? st?.ringSecs ?? null,
        vb: last.vb ?? st?.vBuf ?? null,
        dec: last.dec ?? st?.decQ ?? null,
        ds: last.ds ?? st?.staleDropped ?? null,
        dl: last.dl ?? st?.lateDropped ?? null,
        rpc: last.rpc ?? st?.readRpcMs ?? null,
        vDec: last.vdec ?? st?.vDec ?? null,
        vDecMode: st?.vDecMode ?? null,
        fps: last.fps ?? w.__renderStats?.fps ?? null,
        subMode: sub.mode ?? null,
        subPkts: st?.subPkts ?? null,
        subCues: st?.subCues ?? null,
        subBacklog: sub.backlog ?? null,
      });
    }

    let snapshot = null;
    let text = null;
    try {
      const rep = win().__averaDebug.report();
      snapshot = rep.snapshot;
      text = rep.text;
    } catch {}
    try {
      const b = win().document.getElementById("playStopButton");
      if (b && !b.classList.contains("paused")) b.click();
    } catch {}
    const finalSample = samples[samples.length - 1] ?? {};
    const elapsedSec = Math.max(0.001, (now() - started) / 1000);
    const decoded = finalSample.vo ?? snapshot?.video?.out ?? null;
    return {
      id: fixture.id,
      file: fixture.file,
      bytes: buf.byteLength,
      query: fixture.query || "",
      decoder: finalSample.vDec ?? snapshot?.video?.decoder ?? null,
      decoderMode: finalSample.vDecMode ?? null,
      demuxKind: snapshot?.source?.kind ?? null,
      fps: finalSample.fps ?? snapshot?.render?.fps ?? null,
      decoded,
      elapsedSec: round(elapsedSec, 2),
      decodeFps: decoded != null ? round(decoded / elapsedSec, 1) : null,
      drops: finalSample.ds ?? null,
      late: finalSample.dl ?? null,
      ring: finalSample.ring ?? null,
      readRpcMs: finalSample.rpc ?? null,
      samples,
      summary: snapshot?.summary ?? null,
      snapshot,
      text,
    };
  } catch (e) {
    return { id: fixture.id, file: fixture.file, error: String(e?.message ?? e) };
  } finally {
    try { iframe.remove(); } catch {}
  }
}

async function benchPlayerPipelines() {
  const out = [];
  for (const fixture of PLAYER_FIXTURES) {
    if (stopRequested) break;
    status(`Player pipeline: ${fixture.id}…`, null);
    log(`player ${fixture.id}`);
    out.push(await runPlayerFixture(fixture));
    els.pipelinePreview.replaceChildren();
    await sleep(0);
  }
  return out;
}

// ---------------------------------------------------------------- report

function collectMemory() {
  const m = performance.memory;
  return {
    jsHeap: m ? {
      used: m.usedJSHeapSize,
      total: m.totalJSHeapSize,
      limit: m.jsHeapSizeLimit,
    } : null,
  };
}

function readLastPlayback() {
  try {
    const raw = localStorage.getItem("avera.lastPlayback");
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return null;
    const at = Date.parse(data.at ?? "");
    // Ignore a stale snapshot (older than 24 h).
    if (!Number.isFinite(at) || Date.now() - at > 24 * 3600 * 1000) return null;
    return data;
  } catch {
    return null;
  }
}

function buildReport() {
  if (!reportId) reportId = globalThis.crypto?.randomUUID?.() ?? null;
  report = makeReport({
    environment,
    capabilities,
    benchmarks,
    appVersion,
    comment: els.comment.value,
    id: reportId,
  });
  try {
    report.testLabel = localStorage.getItem("avera.testLabel") || "";
    report.lastPlaybackReportId = localStorage.getItem("avera.lastPlaybackReportId") || null;
    localStorage.setItem("avera.lastBenchmarkReportId", report.reportId);
  } catch {}
  return report;
}

function updatePreview() {
  if (!report) {
    els.preview.textContent = "";
    els.size.textContent = "0";
    els.download.disabled = true;
    els.copy.disabled = true;
    els.send.disabled = true;
    return;
  }
  const text = JSON.stringify(report, null, 2);
  els.preview.textContent = text;
  els.size.textContent = String(new TextEncoder().encode(text).length);
  els.download.disabled = false;
  els.copy.disabled = false;
  updateSendState();
}

function updateSendState() {
  const endpoint = validateEndpoint(BENCHMARK_ENDPOINT, location.href);
  if (endpoint) {
    try {
      const u = new URL(endpoint);
      els.endpoint.textContent = `Send endpoint: ${u.origin}${u.pathname}`;
    } catch {
      els.endpoint.textContent = "Send endpoint configured.";
    }
  } else {
    els.endpoint.textContent = "No send endpoint configured — download or copy the JSON instead.";
  }
  els.send.disabled = !report || !els.consent.checked || !endpoint || running || sending;
}

function renderResults() {
  const cards = [];
  if (environment) {
    const gpu = environment.gpu ?? {};
    const wgl = gpu.webgl2 ?? {};
    cards.push(`
      <div class="card">
        <h2>Environment</h2>
        <div class="facts">
          <div><b>Browser</b>${escaped(environment.userAgent)}</div>
          <div><b>Platform</b>${escaped(environment.platform)} · ${environment.hardwareConcurrency ?? "?"} threads · ${environment.deviceMemoryGB ?? "?"} GB</div>
          <div><b>GPU (WebGL2)</b>${escaped(wgl.renderer ?? wgl.error ?? "unavailable")}</div>
          <div><b>WebGPU</b>${escaped(gpu.webgpu?.description ?? gpu.webgpu?.device ?? (environment.features.webgpu ? "available" : "unavailable"))}</div>
          <div><b>Isolation</b>${environment.crossOriginIsolated ? "cross-origin isolated (SAB)" : "not cross-origin isolated"}</div>
        </div>
      </div>`);
  }
  if (capabilities) {
    const rows = capabilities.video.map((v) =>
      `<tr><td>${escaped(v.id)}</td><td>${escaped(v.size)}</td><td class="${v.supported ? "ok" : "bad"}">${v.supported ? "yes" : "no"}</td><td>${escaped(v.mediaCapabilities?.powerEfficient ?? "—")}</td><td>${escaped(v.error ?? "")}</td></tr>`,
    ).join("");
    const ar = capabilities.audio.map((a) =>
      `<tr><td>${escaped(a.id)}</td><td class="${a.supported ? "ok" : "bad"}">${a.supported ? "yes" : "no"}</td><td>${escaped(a.mediaCapabilities?.powerEfficient ?? "—")}</td><td>${escaped(a.error ?? "")}</td></tr>`,
    ).join("");
    const enc = [...capabilities.encoders.video, ...capabilities.encoders.audio]
      .map((e) => `<tr><td>${escaped(e.id)}</td><td>${escaped(e.size ?? "audio")}</td><td class="${e.supported ? "ok" : "bad"}">${e.supported ? "yes" : "no"}</td></tr>`)
      .join("");
    cards.push(`
      <div class="card">
        <h2>Codec capabilities</h2>
        <details open>
          <summary>Video decode (${capabilities.video.filter((v) => v.supported).length}/${capabilities.video.length})</summary>
          <table><thead><tr><th>Codec</th><th>Size</th><th>Supported</th><th>Power efficient</th><th>Note</th></tr></thead><tbody>${rows}</tbody></table>
        </details>
        <details>
          <summary>Hardware/software preference</summary>
          <table><thead><tr><th>Codec</th><th>Size</th><th>Mode</th><th>Supported</th></tr></thead><tbody>${capabilities.accel.map((a) => `<tr><td>${escaped(a.id)}</td><td>${escaped(a.size)}</td><td>${escaped(a.mode)}</td><td class="${a.supported ? "ok" : "bad"}">${a.supported ? "yes" : "no"}</td></tr>`).join("")}</tbody></table>
        </details>
        <details>
          <summary>Audio decode (${capabilities.audio.filter((a) => a.supported).length}/${capabilities.audio.length})</summary>
          <table><thead><tr><th>Codec</th><th>Supported</th><th>Power efficient</th><th>Note</th></tr></thead><tbody>${ar}</tbody></table>
        </details>
        <details>
          <summary>Encoders</summary>
          <table><thead><tr><th>Codec</th><th>Size</th><th>Supported</th></tr></thead><tbody>${enc}</tbody></table>
        </details>
      </div>`);
  }
  if (benchmarks?.render?.length) {
    const rows = benchmarks.render.map((r) => r.error
      ? `<tr><td>${escaped(r.backend)}</td><td>${escaped(r.size)}</td><td colspan="4" class="bad">${escaped(r.error)}</td></tr>`
      : `<tr><td>${escaped(r.backend)}</td><td>${escaped(r.size)}</td><td>${round(r.upload?.mean)} ms</td><td>${round(r.frame?.mean)} ms</td><td>${escaped(r.fps ?? "—")} fps</td><td>${round(r.frame?.p95)} ms</td></tr>`).join("");
    cards.push(`
      <div class="card">
        <h2>Render / upload</h2>
        <table><thead><tr><th>Backend</th><th>Size</th><th>Upload mean</th><th>Frame mean</th><th>FPS</th><th>Frame p95</th></tr></thead><tbody>${rows}</tbody></table>
      </div>`);
  }
  if (benchmarks?.decode?.length) {
    const rows = benchmarks.decode.map((d) => {
      if (d.note || d.error) return `<tr><td>${escaped(d.id ?? d.codec)}</td><td colspan="6" class="bad">${escaped(d.note ?? d.error)}</td></tr>`;
      return `<tr><td>${escaped(d.id)}</td><td>${escaped(d.width)}x${escaped(d.height)}</td><td>${escaped(d.encodeFps ?? "—")} fps</td><td>${escaped(d.hardware?.fps ?? "—")} fps</td><td class="${d.hardware?.supported ? "ok" : "bad"}">${d.hardware?.supported ? "yes" : "no"}</td><td>${escaped(d.software?.fps ?? "—")} fps</td><td class="${d.software?.supported ? "ok" : "bad"}">${d.software?.supported ? "yes" : "no"}</td></tr>`;
    }).join("");
    cards.push(`
      <div class="card">
        <h2>Video encode / decode</h2>
        <table><thead><tr><th>Clip</th><th>Size</th><th>Encode</th><th>HW decode</th><th>HW</th><th>SW decode</th><th>SW</th></tr></thead><tbody>${rows}</tbody></table>
      </div>`);
  }
  if (benchmarks?.wasmHevc) {
    const w = benchmarks.wasmHevc;
    if (w.error) {
      cards.push(`
        <div class="card">
          <h2>WASM HEVC decoder threads</h2>
          <p class="bad">${escaped(w.error)}</p>
        </div>`);
    } else {
      const rows = [w.one, w.four].filter(Boolean).map((r) =>
        `<tr><td>${r.requestedThreads === 0 ? "Single-thread" : `${escaped(r.requestedThreads)} threads`}</td><td>${escaped(r.threads ?? 0)}</td><td>${escaped(r.passes ?? "—")}</td><td>${escaped(r.frames ?? "—")}</td><td>${escaped(r.ms ?? "—")} ms</td><td>${escaped(r.fps ?? "—")} fps</td></tr>`).join("");
      cards.push(`
        <div class="card">
          <h2>WASM HEVC decoder threads</h2>
          <p class="muted">
            Same ${escaped(w.accessUnits ?? "?")} HEVC access units
            (${escaped(w.width ?? "?")}×${escaped(w.height ?? "?")}) decoded
            repeatedly by libde265, excluding module load and first-frame
            warmup. Single-thread uses the vendored single-thread module;
            4 threads use the pthread build. Requires SharedArrayBuffer and
            COOP/COEP for the threaded build.
            <b>4T / 1T speedup: ${escaped(w.speedup ?? "—")}×</b>
          </p>
          <table><thead><tr><th>Mode</th><th>Active threads</th><th>Passes</th><th>Frames</th><th>Time</th><th>Decode</th></tr></thead><tbody>${rows}</tbody></table>
        </div>`);
    }
  }
  if (benchmarks?.audio) {
    const a = benchmarks.audio.offlineRender;
    cards.push(`
      <div class="card">
        <h2>Audio</h2>
        <div class="facts">
          <div><b>Offline render (1 s)</b>${a?.error ? escaped(a.error) : `${escaped(a?.ms ?? "—")} ms (${escaped(a?.realtimeFactor ?? "—")}× real time)`}</div>
          <div><b>Audio encoders</b>${(benchmarks.audio.encoders ?? []).map((e) => `${escaped(e.id)}: ${e.supported ? "yes" : "no"}`).join(" · ") || "—"}</div>
        </div>
      </div>`);
  }
  if (benchmarks?.pipeline?.length) {
    const rows = benchmarks.pipeline.map((p) => p.error
      ? `<tr><td>${escaped(p.id)}</td><td colspan="7" class="bad">${escaped(p.error)}</td></tr>`
      : `<tr><td>${escaped(p.id)}</td><td>${escaped(p.decoder ?? "—")}</td><td>${escaped(p.demuxKind ?? "—")}</td><td>${escaped(p.fps ?? "—")}</td><td>${escaped(p.drops ?? "—")}</td><td>${escaped(p.ring ?? "—")}</td><td>${escaped(p.readRpcMs ?? "—")}</td><td>${escaped((p.text ?? "").length)}</td></tr>`).join("");
    cards.push(`
      <div class="card">
        <h2>Real player pipeline (fixtures)</h2>
        <p class="muted">
          Each fixture is downloaded before the run; the iframe uses the real
          player (demux, decode, render, audio, subtitles). The -sw run
          forces the WASM software decoders. The full per-run text report is in
          the JSON report.
        </p>
        <table><thead><tr><th>Fixture</th><th>Decoder</th><th>Demux</th><th>FPS</th><th>Drops</th><th>Ring</th><th>Read RPC</th><th>Text</th></tr></thead><tbody>${rows}</tbody></table>
      </div>`);
  }
  if (benchmarks?.subtitles?.length) {
    const rows = benchmarks.subtitles.map((s) => s.error
      ? `<tr><td>${escaped(s.width)}x${escaped(s.height)}</td><td colspan="4" class="bad">${escaped(s.error)}</td></tr>`
      : `<tr><td>${escaped(s.width)}x${escaped(s.height)}</td><td>${escaped(s.frames)}</td><td>${round(s.render?.mean)} ms</td><td>${escaped(s.fps ?? "—")} fps</td><td>${round(s.render?.p95)} ms</td></tr>`).join("");
    cards.push(`
      <div class="card">
        <h2>Subtitle renderer (libass)</h2>
        <table><thead><tr><th>Size</th><th>Frames</th><th>Mean</th><th>FPS</th><th>p95</th></tr></thead><tbody>${rows}</tbody></table>
      </div>`);
  }
  if (benchmarks?.lastPlayback) {
    const p = benchmarks.lastPlayback;
    cards.push(`
      <div class="card">
        <h2>Last player session</h2>
        <div class="facts">
          <div><b>Video decoder</b>${escaped(p.vDec ?? "—")} · queue ${escaped(p.vQ ?? "—")} · frames ${escaped(p.vBuf ?? "—")}/${escaped(p.frameMax ?? "—")}</div>
          <div><b>Audio ring</b>${escaped(p.ringSecs ?? "—")} s (min ${escaped(p.ringMin ?? "—")} s) · refill ${escaped(p.aRefillMs ?? "—")} ms</div>
          <div><b>Drops</b>stale ${escaped(p.staleDropped ?? "—")} · late ${escaped(p.lateDropped ?? "—")} · A/V drift ${escaped(p.avDriftMs ?? "—")} ms</div>
          <div><b>Demux</b>read ${escaped(p.readRpcMs ?? "—")} ms · ${escaped(p.readRpcs ?? "—")} RPCs</div>
        </div>
      </div>`);
  }
  if (benchmarks?.memory?.jsHeap) {
    const h = benchmarks.memory.jsHeap;
    cards.push(`
      <div class="card">
        <h2>Memory</h2>
        <div class="facts"><div><b>JS heap</b>${Math.round(h.used / 1048576)} / ${Math.round(h.total / 1048576)} MiB (limit ${Math.round(h.limit / 1048576)} MiB)</div></div>
      </div>`);
  }
  els.results.innerHTML = cards.join("");
}

async function runAll() {
  if (running) return;
  running = true;
  stopRequested = false;
  report = null;
  reportId = null;
  environment = null;
  capabilities = null;
  benchmarks = null;
  els.run.disabled = true;
  els.stop.disabled = false;
  els.consent.checked = false;
  els.consent.disabled = true;
  els.sendStatus.textContent = "";
  els.log.textContent = "";
  els.results.innerHTML = "";
  els.bar.style.width = "0%";
  updatePreview();
  try {
    status("Collecting environment…", 2);
    environment = await collectEnvironment();
    log("Environment collected.");
    await sleep(0);
    if (stopRequested) throw new Error("stopped");

    status("Checking codec capabilities…", 10);
    capabilities = await collectCapabilities();
    log("Codec capabilities collected.");
    await sleep(0);
    if (stopRequested) throw new Error("stopped");

    status("Render benchmarks…", 30);
    const render = await benchRenderAll();
    if (stopRequested) throw new Error("stopped");

    status("Video encode/decode benchmarks…", 52);
    const decode = await benchDecodeAll();
    if (stopRequested) throw new Error("stopped");

    status("Audio benchmark…", 68);
    const audio = await benchAudio();
    if (stopRequested) throw new Error("stopped");

    status("WASM HEVC thread benchmark…", 72);
    const wasmHevc = await benchWasmHevcThreads().catch((e) => ({ error: String(e?.message ?? e) }));
    if (stopRequested) throw new Error("stopped");

    let pipeline = [];
    if (els.pipeline?.checked) {
      status("Real-player pipeline (fixtures)…", 78);
      pipeline = await benchPlayerPipelines();
    }
    if (stopRequested) throw new Error("stopped");

    let subtitles = [];
    if (els.heavy.checked) {
      status("Subtitle renderer (libass)…", 94);
      subtitles = await benchLibass();
    }
    if (stopRequested) throw new Error("stopped");

    status("Memory and last player session…", 97);
    benchmarks = {
      render,
      decode,
      audio,
      wasmHevc,
      pipeline,
      subtitles,
      memory: collectMemory(),
      lastPlayback: readLastPlayback(),
    };
    buildReport();
    renderResults();
    updatePreview();
    els.consent.disabled = false;
    status("Done. Review the report, then send it if you consent.", 100);
    log("Benchmark complete.");
  } catch (e) {
    if (String(e?.message ?? e) === "stopped") {
      status("Stopped.", null);
      log("Stopped.");
      if (environment) {
        benchmarks = { render: [], decode: [], audio: null, wasmHevc: null, pipeline: [], subtitles: [], memory: collectMemory(), lastPlayback: readLastPlayback() };
        buildReport();
        renderResults();
        updatePreview();
        els.consent.disabled = false;
      }
    } else {
      status(`Failed: ${e?.message ?? e}`, 100);
      log(`Error: ${e?.message ?? e}`);
      console.error(e);
    }
  } finally {
    running = false;
    els.run.disabled = false;
    els.stop.disabled = true;
    updateSendState();
  }
}

function downloadReport() {
  if (!report) return;
  const text = JSON.stringify(report, null, 2);
  const blob = new Blob([text], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `avera-benchmark-${Date.now()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function copyReport() {
  if (!report) return;
  const text = JSON.stringify(report, null, 2);
  try {
    await navigator.clipboard.writeText(text);
    els.sendStatus.textContent = "Report copied to the clipboard.";
  } catch {
    els.sendStatus.textContent = "Clipboard unavailable; use Download JSON.";
  }
}

async function sendReport() {
  if (!report || !els.consent.checked || sending) return;
  const endpoint = validateEndpoint(BENCHMARK_ENDPOINT, location.href);
  if (!endpoint) {
    els.sendStatus.textContent = "No endpoint configured; download or copy the JSON.";
    return;
  }
  sending = true;
  updateSendState();
  els.sendStatus.textContent = "Sending…";
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report),
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!res.ok) {
      const hint = [404, 405, 501].includes(res.status)
        ? `endpoint not enabled on this server (HTTP ${res.status})`
        : `HTTP ${res.status}`;
      throw new Error(hint);
    }
    els.sendStatus.textContent = "Report sent. Thank you!";
  } catch (e) {
    els.sendStatus.textContent = `Send failed: ${e?.message ?? e}. Download/copy the JSON instead.`;
  } finally {
    sending = false;
    updateSendState();
  }
}

// ---------------------------------------------------------------- wiring

els.run.addEventListener("click", () => { void runAll(); });
els.stop.addEventListener("click", () => { stopRequested = true; status("Stopping…", null); });
els.download.addEventListener("click", downloadReport);
els.copy.addEventListener("click", () => { void copyReport(); });
els.send.addEventListener("click", () => { void sendReport(); });
els.consent.addEventListener("change", updateSendState);
els.comment.addEventListener("input", () => {
  if (environment) {
    buildReport();
    updatePreview();
  }
});

updatePreview();
updateSendState();
