import { PLAYBACK_ENDPOINT, LIVE_INTERVAL_MS } from "./report-config.js";
import { validateEndpoint } from "./benchmark-core.mjs";
import { formatPlaybackText, summarizeHistory } from "./playback-report-core.mjs";

const BENCH_MODE = new URLSearchParams(location.search).get("bench") === "1";

// Touch UI: phones/tablets get tap-to-show controls, mute instead of the OS
// volume slider, and landscape fullscreen when the video is horizontal.
const TOUCH_MEDIA = window.matchMedia?.("(hover: none), (pointer: coarse)");
let touchUi = !!TOUCH_MEDIA?.matches;
function refreshTouchUi() {
  touchUi = !!TOUCH_MEDIA?.matches;
  document.documentElement.classList.toggle("touch-ui", touchUi);
}
refreshTouchUi();
TOUCH_MEDIA?.addEventListener?.("change", refreshTouchUi);

var gainNode;
var readerNode;
var audioContext;
var audioWorkletScript;
var totalTime = 0;
var lastOffsetMediaTime = 0;
var currentSourceLabel = "";
var volumeLevel = 1;
var lastNonZeroVolume = 1;
var muted = false;
let wakeLockSentinel = null;
let wakeLockPending = null;
let wakeLockWarned = false;
var audioStreamActivated = false;
var HAS_SAB = typeof SharedArrayBuffer !== "undefined";
var audioGenerationBuffer = HAS_SAB ? new SharedArrayBuffer(4) : null;
var audioGenerationFlag = HAS_SAB ? new Int32Array(audioGenerationBuffer) : null;
if (HAS_SAB) Atomics.store(audioGenerationFlag, 0, 0);

// Document Picture-in-Picture moves #playerStage into another document. These
// helpers keep lookups working whether an element lives in the main page or in
// the PiP window.
var pipWindow = null;
function pipDoc() {
  return pipWindow && !pipWindow.closed ? pipWindow.document : null;
}
function byId(id) {
  return document.getElementById(id) ?? pipDoc()?.getElementById(id) ?? null;
}
function query(selector) {
  return document.querySelector(selector) ?? pipDoc()?.querySelector(selector) ?? null;
}
function activeElement() {
  return pipDoc()?.activeElement ?? document.activeElement;
}

byId("playStopButton").disabled = true;

// Volume + mute state. On touch devices the slider is hidden (the OS owns
// the volume) and only the mute button is shown; the slider remains on
// desktop/keyboard. Both values persist across reloads.
function clampVolume(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
}
function saveVolumePrefs() {
  try {
    localStorage.setItem("avera.volume", String(volumeLevel));
    localStorage.setItem("avera.muted", muted ? "1" : "0");
  } catch {}
}
function updateVolumeUi() {
  const input = byId("volumeControl");
  if (input && input.value !== String(volumeLevel)) {
    input.value = String(volumeLevel);
  }
  const button = byId("muteButton");
  if (button) {
    const isMuted = muted || volumeLevel <= 0;
    button.classList.toggle("is-muted", isMuted);
    button.dataset.level = isMuted ? "muted" : volumeLevel <= 0.5 ? "low" : "high";
    button.setAttribute("aria-pressed", String(isMuted));
    const label = isMuted ? "Unmute" : "Mute";
    button.setAttribute("aria-label", label);
    button.title = label;
  }
}
function applyVolumeToGain() {
  updateVolumeUi();
  if (!gainNode || !audioContext) return;
  const target = muted ? 0 : volumeLevel;
  try {
    gainNode.gain.setValueAtTime(target, audioContext.currentTime);
  } catch {
    try { gainNode.gain.value = target; } catch {}
  }
}
function setVolumeLevel(value, persist = true) {
  volumeLevel = clampVolume(Number(value));
  if (volumeLevel > 0) {
    lastNonZeroVolume = volumeLevel;
    muted = false;
  } else {
    muted = true;
  }
  applyVolumeToGain();
  if (persist) saveVolumePrefs();
}
function toggleMute() {
  muted = !muted;
  if (!muted && volumeLevel === 0) volumeLevel = lastNonZeroVolume || 1;
  applyVolumeToGain();
  saveVolumePrefs();
}
function loadVolumePrefs() {
  try {
    const savedVolume = parseFloat(localStorage.getItem("avera.volume"));
    if (Number.isFinite(savedVolume)) {
      volumeLevel = clampVolume(savedVolume);
      if (volumeLevel > 0) lastNonZeroVolume = volumeLevel;
    }
    muted = localStorage.getItem("avera.muted") === "1";
  } catch {}
  updateVolumeUi();
}

function URLFromFiles(files) {
  // merge multiple files into one blob URL
  const promises = files.map((file) =>
    fetch(file).then((response) => response.text()),
  );

  return Promise.all(promises).then((texts) => {
    const text = texts.join("");
    const blob = new Blob([text], { type: "application/javascript" });

    return URL.createObjectURL(blob);
  });
}
URLFromFiles(["./libs/ringbuf.js", "audio-reader.js"]).then((url) => {
  audioWorkletScript = url;
});

function formatTime(seconds) {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  return (
    (hrs > 0 ? String(hrs).padStart(2, "0") + ":" : "") +
    String(mins).padStart(2, "0") +
    ":" +
    String(secs).padStart(2, "0")
  );
}

let lastWorkletGen = null; // E2E: generation of the current worklet

// An AudioContext can stay suspended (headless, autoplay blocked, no
// device): resume()/suspend() then remain PENDING forever.
// We never block the playback loop on it (otherwise no UI clock
// and no updateMediaTime messages: player frozen, seen under headless Firefox).
function settleAudio(promise, ms = 400) {
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise((r) => setTimeout(r, ms)),
  ]);
}

async function initializeAudio(channelCount, sampleRate, sharedArrayBuffer) {
  if (!HAS_SAB || !audioGenerationFlag) {
    console.warn("[audio] SharedArrayBuffer unavailable — audio disabled");
    return null;
  }
  if (audioContext && audioContext.sampleRate !== sampleRate) {
    console.warn(
      `initializeAudio: rate mismatch (ctx=${audioContext.sampleRate} vs stream=${sampleRate}), recreating`,
    );
    console.log(`[audio] closing ${audioContext.sampleRate}Hz (→ ${sampleRate}Hz)`);
    await audioContext.close();
    audioContext = null;
    audioStreamActivated = false;
  }
  if (readerNode) {
    console.log(`[audio] disconnect old readerNode`);
    readerNode.disconnect();
    readerNode = null;
  }
  Atomics.add(audioGenerationFlag, 0, 1);
  console.log(`[audio] generation bumped to ${Atomics.load(audioGenerationFlag, 0)}`);
  if (!audioContext) {
    try {
      console.log(`[audio] new AudioContext(${sampleRate}Hz) — from initializeAudio`);
      audioContext = new AudioContext({
        sampleRate: sampleRate,
        latencyHint: "playback",
      });
      console.log(`[audio] suspend (initial state: ${audioContext.state})`);
      await settleAudio(audioContext.suspend());
    } catch (e) {
      console.error("** Error: Unable to create audio context");
      return null;
    }
  }

  try {
    var gen = Atomics.load(audioGenerationFlag, 0);
    lastWorkletGen = gen;
    console.log(`[audio] new AudioWorkletNode(gen=${gen}, ch=${channelCount})`);
    readerNode = new AudioWorkletNode(audioContext, "audio-reader", {
      processorOptions: {
        sharedArrayBuffer: sharedArrayBuffer,
        mediaChannelCount: channelCount,
        generationBuffer: audioGenerationBuffer,
        generation: gen,
      },
      outputChannelCount: [channelCount],
    });
  } catch (e) {
    try {
      if (!audioWorkletScript) {
        console.warn("** Warning: Audio worklet script not ready");
        audioWorkletScript = await URLFromFiles([
          "./libs/ringbuf.js",
          "audio-reader.js",
        ]);
      }
      console.log(`[audio] addModule + new AudioWorkletNode(gen=${gen}, ch=${channelCount})`);
      await audioContext.audioWorklet.addModule(audioWorkletScript);
      readerNode = new AudioWorkletNode(audioContext, "audio-reader", {
        processorOptions: {
          sharedArrayBuffer: sharedArrayBuffer,
          mediaChannelCount: channelCount,
          generationBuffer: audioGenerationBuffer,
          generation: gen,
        },
        outputChannelCount: [channelCount],
      });
    } catch (e) {
      console.error(`** Error: Unable to create worklet node: ${e}`);
      return null;
    }
  }
  if (!gainNode || gainNode.context !== audioContext) {
    console.log(`[audio] new gainNode`);
    gainNode = audioContext.createGain();
  }
  applyVolumeToGain();
  readerNode.port.onmessage = (e) => {
    if (e.data.type === "partialReads") {
      console.warn(`[audio] Partial reads: ${e.data.count} (read ${e.data.read}/${e.data.expected})`);
    }
  };
}

async function stopAudio() {
  if (readerNode) {
    console.log(`[audio] stopAudio → disconnect readerNode`);
    readerNode.disconnect();
  }
  audioStreamActivated = false;
  if (audioContext) {
    console.log(`[audio] stopAudio → suspend (state: ${audioContext.state})`);
    await settleAudio(audioContext.suspend());
  }
}
async function startAudio() {
  if (audioContext) {
    if (readerNode && gainNode && !audioStreamActivated) {
      console.log(`[audio] startAudio → connect readerNode → gainNode → destination`);
      readerNode.connect(gainNode).connect(audioContext.destination);
      audioStreamActivated = true;
    }
    console.log(`[audio] startAudio → resume (state: ${audioContext.state})`);
    await settleAudio(audioContext.resume());
  }
}

document.addEventListener("DOMContentLoaded", async function () {
  // Demo release badge (written by tools/build-dist.mjs; absent in dev).
  fetch("../version.json", { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : null))
    .then((v) => {
      if (!v?.version) return;
      window.__demoVersion = v;
      const el = byId("demoVersion");
      if (el) {
        const commit = String(v.commit ?? "").slice(0, 7);
        el.textContent = commit ? `${v.version} · ${commit}` : String(v.version);
      }
    })
    .catch(() => {});

  ///////////////////////////
  // Common configurations //
  ///////////////////////////

  const worker = new Worker("worker.js", { type: "module" });
  window.__avWorker = worker; // debug beta (stats…)
  // Slice 2 Phase 3: separate demux worker. Channels:
  // avChannel: decode → render (frames); demuxChannel: decode ↔ demux (RPC).
  const renderWorker = new Worker("render-worker.js", { type: "module" });
  window.__avRenderWorker = renderWorker; // debug beta
  const demuxWorker = new Worker("demux-worker.js", { type: "module" });
  window.__avDemuxWorker = demuxWorker; // debug beta
  // Worker errors do not propagate otherwise (total silence at boot).
  for (const [w, n] of [[worker, "decode"], [renderWorker, "render"], [demuxWorker, "demux"]]) {
    w.onerror = (e) => console.error(`[${n}-worker]`, e.message ?? e);
    w.onmessageerror = (e) => console.error(`[${n}-worker] messageerror`, e);
  }
  const avChannel = new MessageChannel();
  const demuxChannel = new MessageChannel();
  demuxWorker.postMessage({ type: "init", port: demuxChannel.port2 }, [demuxChannel.port2]);
  renderWorker.onmessage = (e) => {
    if (e.data && e.data.type === "renderReady") {
      window.__renderBackend = e.data.backend;
      console.log(`[render] ready, backend=${e.data.backend}`);
    } else if (e.data && e.data.type === "framePts") {
      if (Number.isFinite(e.data.ptsUs)) window.__lastFramePtsUs = e.data.ptsUs;
    } else if (e.data && e.data.type === "renderStats") {
      // Merge (do not replace): workerLagReport adds fps/frame timing that
      // this message does not carry.
      window.__renderStats = { ...(window.__renderStats ?? {}), ...e.data };
      const frameTs = Number(e.data.frameTsUs);
      if (Number.isFinite(frameTs)) {
        // Audio clock minus the displayed frame PTS: positive means the
        // audio clock is ahead of the frame currently on screen.
        e.data.avOffsetMs = Math.round(getMediaTime() * 1000 - frameTs / 1000);
      }
      if (statsPanel?.classList.contains("open")) renderStatsPanel();
      if (DEBUG_STATS) {
        console.info(
          `[render] drawn ${e.data.drawn} · replaced ${e.data.replaced} · frame ${e.data.hasFrame ? "yes" : "no"}`,
        );
      }
    } else if (e.data && e.data.type === "captureFrame") {
      // E2E test mode: copy into a visible/recordable canvas.
      const cap = window.__capture;
      if (!cap) { e.data.bitmap.close?.(); return; }
      const ctx = cap.ctx;
      if (cap.canvas.width !== e.data.bitmap.width || cap.canvas.height !== e.data.bitmap.height) {
        cap.canvas.width = e.data.bitmap.width;
        cap.canvas.height = e.data.bitmap.height;
      }
      ctx.drawImage(e.data.bitmap, 0, 0);
      e.data.bitmap.close?.();
      cap.frames = (cap.frames ?? 0) + 1;
    }
  };
  // Capture mode (E2E): enabled by ?capture=1.
  if (new URLSearchParams(location.search).get("capture") === "1") {
    const capCanvas = document.createElement("canvas");
    capCanvas.width = 640;
    capCanvas.height = 360;
    capCanvas.style.display = "none";
    document.body.appendChild(capCanvas);
    window.__capture = { canvas: capCanvas, ctx: capCanvas.getContext("2d"), frames: 0 };
    renderWorker.postMessage({ type: "capture", enabled: true });
    // E2E access (read-only): worker stats + audio level at gainNode.
    window.__e2e = {
      worker,
      uiState() { return { isPlaying, totalTime, time: getMediaTime(), clockStart: mediaClockStartSeconds, offset: lastOffsetMediaTime }; },
      requestStats() {
        worker.postMessage({ type: "stats" });
        renderWorker.postMessage({ type: "stats" });
      },
      audioDebug() {
        return { flag: audioGenerationFlag?.[0] ?? null, workletGen: lastWorkletGen, ctx: audioContext?.state };
      },
      audioState() {
        return audioContext
          ? {
              state: audioContext.state,
              time: audioContext.currentTime,
              rate: audioContext.sampleRate,
              outputLatency: audioContext.outputLatency ?? 0,
              baseLatency: audioContext.baseLatency ?? 0,
            }
          : null;
      },
      audioPeak() {
        if (!audioContext || !gainNode) return null;
        if (!window.__an) {
          window.__an = audioContext.createAnalyser();
          window.__an.fftSize = 2048;
          gainNode.connect(window.__an);
        }
        const b = new Float32Array(window.__an.fftSize);
        window.__an.getFloatTimeDomainData(b);
        let m = 0;
        for (const v of b) m = Math.max(m, Math.abs(v));
        return m;
      },
    };
    console.log("[capture] E2E mode enabled");
  }
  // --- Diagnostic console (always available) -----------------------------
  // `?debug=1`: a [stats] readout every 5 s during playback.
  // Without the flag: `await __averaDebug.stats()` for an on-demand readout.
  let DEBUG_STATS = new URLSearchParams(location.search).get("debug") === "1";
  let statsTimerId = null;

  function logStatsLine(st) {
    const d = st.demux ?? {};
    const mo = (v) => (v == null ? "?" : (v / 1048576).toFixed(1));
    const secs = (d.ioElapsedMs ?? 0) / 1000;
    const mbps = d.ioBytes && secs > 0
      ? ((d.ioBytes * 8) / secs / 1e6).toFixed(1)
      : "?";
    const ring = st.ringSecs == null ? "?" : st.ringSecs.toFixed(2);
    const ringMin = st.ringMin == null ? "?" : st.ringMin.toFixed(2);
    console.info(
      `[stats] t=${formatTime(getMediaTime())} ` +
        `| io ${mo(d.ioBytes)}/${mo(d.sizeBytes)} Mio (${mbps} Mb/s, ${d.ioRequests ?? "?"} req)` +
        ` | demux @${mo(d.pos)} MiB · read @${mo(d.seqNext)} MiB${d.eof ? " EOF" : ""}` +
        ` · retries ${d.ioRetries ?? 0}` +
        ` | ring ${ring}s (min ${ringMin}) refill ${st.aRefillMs ?? "?"}ms` +
        ` | vBuf ${st.vBuf}/${st.frameMax ?? "?"} dec ${st.decQ ?? "?"}` +
        ` | aQ ${st.aQ} | drops ${st.staleDropped} + late ${st.lateDropped ?? 0}` +
        ` | fed ${st.vFed} out ${st.vOut} | stale clock ${st.staleClock ?? 0}`,
    );
  }

  let lastStatsRememberAt = 0;
  function rememberStats(st) {
    if (BENCH_MODE) return;
    // Keep a small, URL-free snapshot for the benchmark page (local only).
    const t = performance.now();
    if (t - lastStatsRememberAt < 5000) return;
    lastStatsRememberAt = t;
    try {
      const keep = {
        at: new Date().toISOString(),
        vDec: st.vDec ?? null,
        vQ: st.vQ ?? null,
        aQ: st.aQ ?? null,
        vBuf: st.vBuf ?? null,
        frameMax: st.frameMax ?? null,
        decQ: st.decQ ?? null,
        ringSecs: st.ringSecs ?? null,
        ringMin: st.ringMin ?? null,
        aRefillMs: st.aRefillMs ?? null,
        readRpcMs: st.readRpcMs ?? null,
        readRpcs: st.readRpcs ?? null,
        staleDropped: st.staleDropped ?? null,
        lateDropped: st.lateDropped ?? null,
        vFed: st.vFed ?? null,
        vOut: st.vOut ?? null,
        aFed: st.aFed ?? null,
        aOut: st.aOut ?? null,
        avDriftMs: st.avDriftMs ?? null,
        staleClock: st.staleClock ?? null,
      };
      localStorage.setItem("avera.lastPlayback", JSON.stringify(keep));
    } catch {}
  }

  function startStatsTimer() {
    if (!DEBUG_STATS || statsTimerId) return;
    statsTimerId = setInterval(() => {
      if (!isPlaying) return;
      try { worker.postMessage({ type: "stats" }); } catch {}
    }, 5000);
  }

  function stopStatsTimer() {
    if (statsTimerId) { clearInterval(statsTimerId); statsTimerId = null; }
  }

  window.__averaDebug = {
    /** On-demand readout (resolves on the next statsReport). */
    stats() {
      return new Promise((resolve) => {
        window.__statsResolve = resolve;
        try { worker.postMessage({ type: "stats" }); } catch { resolve(null); }
        setTimeout(() => {
          if (window.__statsResolve === resolve) {
            window.__statsResolve = null;
            resolve(window.__avStats ?? null);
          }
        }, 2000);
      });
    },
    render() {
      renderWorker.postMessage({ type: "stats" });
      return window.__renderStats ?? null;
    },
    report() {
      const snapshot = statsSnapshot();
      return { snapshot, text: formatPlaybackText(snapshot) };
    },
    enable() {
      DEBUG_STATS = true;
      startStatsTimer();
      console.info("[debug] periodic stats enabled");
    },
    disable() {
      DEBUG_STATS = false;
      stopStatsTimer();
      console.info("[debug] periodic stats disabled");
    },
    info() {
      const sel = byId("video");
      const src = sel?.value ?? null;
      let abs = null;
      try { abs = src ? new URL(src, location.href).href : null; } catch {}
      return { src, url: abs };
    },
    osIntegration() {
      const md = navigator.mediaSession?.metadata;
      return {
        mediaSession: "mediaSession" in navigator,
        metadata: md ? {
          title: md.title ?? null,
          artist: md.artist ?? null,
          album: md.album ?? null,
          artwork: md.artwork?.length ?? 0,
        } : null,
        playbackState: navigator.mediaSession?.playbackState ?? null,
        wakeLockSupported: "wakeLock" in navigator,
        wakeLockActive: !!wakeLockSentinel,
        touchUi,
      };
    },
  };
  console.info(
    DEBUG_STATS
      ? "[debug] periodic stats (5 s) enabled"
      : "[debug] on-demand stats: await __averaDebug.stats() · Settings → Playback report · ?debug=1",
  );

  let isPlaying = false;
  let mediaClockStartTime = performance.now() + performance.timeOrigin;
  let mediaClockStartSeconds = 0;
  let availableStreams = null;
  // Subtitles: absolute cues (ns) provided by the worker on selection.
  // Seek has nothing to redo (absolute times); the overlay follows getMediaTime().
  let subtitleCues = [];
  let chapters = [];
  let advancedSubtitleWorker = null;
  let advancedSubtitleMode = "text";
  let advancedSubtitleRaf = null;
  let advancedSubtitleInFlight = false;
  let advancedSubtitleNextTime = null;
  let advancedSubtitleSize = null;
  const subtitleCanvas = byId("subtitleCanvas");
  const videoCanvasEl = byId("videoCanvas");

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function advancedSubtitleDimensions() {
    // Match the displayed video canvas when it already has a frame: its
    // intrinsic size follows the frame's display aspect (SAR/rotation) and
    // the current window cap, so ASS letterboxing lines up with the video.
    const vw = Number(videoCanvasEl?.width) || 0;
    const vh = Number(videoCanvasEl?.height) || 0;
    if (vw > 0 && vh > 0 && !(vw === 400 && vh === 300)) {
      return { width: vw, height: vh };
    }
    const v = availableStreams?.video?.find((s) => s.selected) ?? availableStreams?.video?.[0];
    return {
      width: Number(v?.width) || 1920,
      height: Number(v?.height) || 1080,
    };
  }
  function setAdvancedSubtitle(mode, payload = {}) {
    advancedSubtitleMode = mode || "text";
    window.__advancedSubtitleInk = 0;
    window.__advancedSubtitleInkMode = mode || "text";
    window.__assFontCount = 0;
    if (mode && mode !== "text") {
      subtitleCanvas?.classList.add("show");
      const dims = advancedSubtitleDimensions();
      const init = {
        type: advancedSubtitleWorker ? "setMode" : "init",
        mode,
        width: dims.width,
        height: dims.height,
        header: payload.header ?? null,
        family: payload.family ?? null,
        fontData: payload.fontData ?? [],
        fonts: ["./fonts/LiberationSans-Regular.ttf", "./fonts/LiberationSans-Bold.ttf"],
      };
      if (!advancedSubtitleWorker) {
        advancedSubtitleWorker = new Worker("subtitle-render-worker.js", { type: "module" });
        advancedSubtitleWorker.onmessage = (e) => {
          if (e.data?.type === "ink") {
            window.__advancedSubtitleInk = e.data.pixels;
            window.__advancedSubtitleInkMode = e.data.mode;
          } else if (e.data?.type === "rendered") {
            window.__advancedSubtitleRenders = (window.__advancedSubtitleRenders ?? 0) + 1;
            advancedSubtitleInFlight = false;
            if (advancedSubtitleNextTime != null) {
              const t = advancedSubtitleNextTime;
              advancedSubtitleNextTime = null;
              requestAdvancedSubtitleRender(t);
            }
          } else if (e.data?.type === "fonts") {
            window.__assFontCount = e.data.count;
          } else if (e.data?.type === "subStats") {
            window.__subStats = e.data;
          } else if (e.data?.type === "error") {
            console.warn("[subtitle-render]", e.data.error);
          }
        };
        advancedSubtitleWorker.onerror = (e) => console.warn("[subtitle-render-worker]", e.message ?? e);
        const off = subtitleCanvas.transferControlToOffscreen();
        advancedSubtitleWorker.postMessage({ ...init, canvas: off }, [off]);
      } else {
        advancedSubtitleWorker.postMessage(init);
      }
      startAdvancedSubtitleLoop();
    } else {
      stopAdvancedSubtitleLoop();
      subtitleCanvas?.classList.remove("show");
      advancedSubtitleWorker?.postMessage({ type: "setMode", mode: "text" });
      window.__subStats = null;
    }
  }
  // mpv renders subtitles once per displayed video frame. The browser
  // equivalent is requestAnimationFrame: sample the media clock at the same
  // cadence as the video presentation instead of a fixed 10/30 fps timer.
  // One render is in flight at a time; intermediate ticks are coalesced so a
  // slow libass frame cannot build a backlog.
  function requestAdvancedSubtitleRender(timeMs) {
    if (advancedSubtitleMode === "text" || !advancedSubtitleWorker) return;
    if (advancedSubtitleInFlight) {
      advancedSubtitleNextTime = timeMs;
      return;
    }
    advancedSubtitleInFlight = true;
    advancedSubtitleWorker.postMessage({ type: "render", timeMs });
  }
  function startAdvancedSubtitleLoop() {
    if (advancedSubtitleRaf !== null) return;
    const tick = () => {
      if (advancedSubtitleMode === "text" || !advancedSubtitleWorker) {
        advancedSubtitleRaf = null;
        return;
      }
      advancedSubtitleRaf = requestAnimationFrame(tick);
      const vw = Number(videoCanvasEl?.width) || 0;
      const vh = Number(videoCanvasEl?.height) || 0;
      if (vw > 0 && vh > 0 &&
          (advancedSubtitleSize?.w !== vw || advancedSubtitleSize?.h !== vh)) {
        advancedSubtitleSize = { w: vw, h: vh };
        advancedSubtitleWorker.postMessage({ type: "resize", width: vw, height: vh });
      }
      // Align ASS with the frame actually on screen, not the (slightly
      // ahead) audio clock. Slow pans make the 20-40 ms frame hold visible.
      const frameUs = window.__lastFramePtsUs;
      requestAdvancedSubtitleRender(
        Number.isFinite(frameUs) ? frameUs / 1000 : getMediaTime() * 1000,
      );
    };
    advancedSubtitleRaf = requestAnimationFrame(tick);
  }
  function stopAdvancedSubtitleLoop() {
    if (advancedSubtitleRaf !== null) {
      cancelAnimationFrame(advancedSubtitleRaf);
      advancedSubtitleRaf = null;
    }
    advancedSubtitleInFlight = false;
    advancedSubtitleNextTime = null;
    advancedSubtitleSize = null;
  }
  function forwardSubtitleChunks(chunks) {
    if (advancedSubtitleMode === "text" || !advancedSubtitleWorker) return;
    const list = chunks ?? [];
    if (!list.length) return;
    // One batched message + transfer: Bad Apple has ~100k tiny ASS events
    // (one per 30 ms), and per-chunk postMessages overwhelmed the main thread
    // and the subtitle worker.
    const transfer = list
      .map((c) => c.data?.buffer)
      .filter((b) => b instanceof ArrayBuffer);
    advancedSubtitleWorker.postMessage({ type: "chunks", chunks: list }, transfer);
  }

  function subtitleCueKey(c) {
    return `${c.startNs}:${c.endNs}:${c.text}`;
  }

  function mergeSubtitleCues(cues) {
    const byKey = new Map(subtitleCues.map((c) => [subtitleCueKey(c), c]));
    for (const c of cues) {
      const k = subtitleCueKey(c);
      if (!byKey.has(k)) byKey.set(k, c);
    }
    subtitleCues = [...byKey.values()].sort((a, b) => a.startNs - b.startNs);
  }

  function updateSubtitleOverlay(currentSeconds) {
    const ov = byId("subtitleOverlay");
    if (!ov) return;
    if (advancedSubtitleMode !== "text") {
      if (ov.style.display !== "none") { ov.style.display = "none"; ov.innerHTML = ""; }
      return;
    }
    const tNs = currentSeconds * 1e9;
    let hit = null;
    for (const c of subtitleCues) {
      if (c.startNs <= tNs && tNs < c.endNs) { hit = c; break; }
    }
    if (!hit) {
      if (ov.style.display !== "none") {
        ov.style.display = "none";
        ov.innerHTML = "";
        ov.style.color = "";
        ov.style.fontWeight = "";
        ov.style.fontStyle = "";
        ov.style.textDecoration = "";
        ov.style.textAlign = "";
        ov.style.bottom = "";
        delete ov.dataset.cueKey;
      }
      return;
    }
    const style = hit.style ?? {};
    const key = `${hit.startNs}|${hit.text}|${JSON.stringify(hit.runs ?? null)}`;
    if (ov.dataset.cueKey !== key) {
      ov.dataset.cueKey = key;
      if (hit.runs?.length) {
        const frag = document.createDocumentFragment();
        for (const run of hit.runs) {
          const span = document.createElement("span");
          span.textContent = run.text;
          const st = run.style ?? {};
          if (st.color) span.style.color = st.color;
          if (st.bold) span.style.fontWeight = "700";
          if (st.italic) span.style.fontStyle = "italic";
          if (st.underline) span.style.textDecoration = "underline";
          if (st.fontSize) span.style.fontSize = `${st.fontSize / 48}em`;
          frag.appendChild(span);
        }
        ov.replaceChildren(frag);
      } else {
        ov.innerHTML = escapeHtml(hit.text).replace(/\n/g, "<br>");
      }
    }
    ov.style.color = style.color ?? "";
    ov.style.fontWeight = style.bold ? "700" : "";
    ov.style.fontStyle = style.italic ? "italic" : "";
    ov.style.textDecoration = style.underline ? "underline" : "";
    ov.style.textAlign = style.align
      ? (style.align % 3 === 1 ? "left" : style.align % 3 === 0 ? "right" : "center")
      : "center";
    if (style.align) {
      const vertical = Math.ceil(style.align / 3);
      ov.style.bottom = vertical === 3 ? "72%" : vertical === 2 ? "40%" : "6%";
    } else {
      ov.style.bottom = "";
    }
    if (ov.style.display !== "block") ov.style.display = "block";
  }
  // Source change: the audio clock must restart from 0 on the
  // (potentially new) AudioContext. Without this, if initializeAudio
  // recreates the context (different sampleRate: iceage 48kHz → kaguya 44.1kHz),
  // lastOffsetMediaTime keeps -theOldCurrentTime (large negative) and
  // getMediaTime() stays clamped to 0: audio OK, time 00:00, video frozen on the
  // 1st frame (worker clock overwritten to 0 every 200ms) then a 10s stall.
  let pendingSourceReset = false;
  function rebaseAudioClockToZero() {
    if (audioContext) {
      const lat = (audioContext.outputLatency || 0) + (audioContext.baseLatency || 0);
      lastOffsetMediaTime = lat - audioContext.currentTime;
    } else {
      lastOffsetMediaTime = 0;
    }
    mediaClockStartSeconds = 0;
    mediaClockStartTime = performance.now() + performance.timeOrigin;
  }

  // Wait for samples to load before proceeding
  await waitForSamplesToLoad();

  // Beta: ?src=<url> adds/selects a local source
  const srcParam = new URLSearchParams(location.search).get("src");
  // Decoder preferences. Video/audio can independently use WebCodecs HW,
  // WebCodecs SW or the WASM fallback; HEVC WASM can use 0 (single-thread)
  // to 4 pthread workers. URL parameters win over persisted UI choices.
  const decoderQs = new URLSearchParams(location.search);
  const DECODER_MODES = new Set(["hw", "sw", "wasm"]);
  const detectOldFirefoxSW = () => {
    try {
      const ua = navigator.userAgent;
      if (!/Firefox\/\d+/.test(ua)) return false;
      const m = ua.match(/(?:rv|Firefox)[:/](\d+)/);
      const v = m ? parseInt(m[1], 10) : 999;
      return /Linux/.test(ua) && v < 157;
    } catch {
      return false;
    }
  };
  const storedDecoderMode = (key) => {
    try {
      const value = localStorage.getItem(key);
      return DECODER_MODES.has(value) ? value : null;
    } catch {
      return null;
    }
  };
  const queryDecoderMode = (key) => {
    const value = decoderQs.get(key);
    return DECODER_MODES.has(value) ? value : null;
  };
  const nowasm = decoderQs.get("nowasm") === "1";
  const legacyForceSW = (() => {
    try { return localStorage.getItem("forceSW"); } catch { return null; }
  })();
  let videoDecoderMode =
    queryDecoderMode("vdec") ??
    (decoderQs.get("sw") === "1" ? "sw" :
      decoderQs.get("sw") === "0" ? "hw" :
      storedDecoderMode("avera.videoDecoder") ??
      (legacyForceSW === "1" ? "sw" :
        legacyForceSW === "0" ? "hw" :
        detectOldFirefoxSW() ? "sw" : "hw"));
  let audioDecoderMode =
    queryDecoderMode("adec") ??
    (storedDecoderMode("avera.audioDecoder") ?? "hw");
  if (nowasm && videoDecoderMode === "wasm") videoDecoderMode = "hw";
  if (nowasm && audioDecoderMode === "wasm") audioDecoderMode = "hw";
  const clampThreads = (value) => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) ? Math.min(4, Math.max(0, n)) : 0;
  };
  let hevcThreads = (() => {
    const raw = decoderQs.get("hevcThreads");
    if (raw != null) return clampThreads(raw);
    try { return clampThreads(localStorage.getItem("avera.hevcThreads")); } catch { return 0; }
  })();
  if (nowasm) hevcThreads = 0;
  const VIDEO_DECODER_MODE = videoDecoderMode;
  const AUDIO_DECODER_MODE = audioDecoderMode;
  const HEVC_THREADS = hevcThreads;
  const forceSW = VIDEO_DECODER_MODE === "sw";
  try {
    if (srcParam) {
      const sel = byId("video");
      const o = document.createElement("option");
      o.value = srcParam;
      o.textContent = srcParam.split("/").pop() || srcParam;
      sel.appendChild(o);
      sel.value = srcParam;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    }
  } catch {}

  // set the video from local storage if available (never override ?src or
  // the benchmark iframe).
  const savedVideo = BENCH_MODE || srcParam ? null : localStorage.getItem("video");
  if (savedVideo) {
    byId("video").value = savedVideo;
  }

  // Get the play/stop button and set up event listener
  const playStopButton = byId("playStopButton");
  playStopButton.addEventListener("click", toggleVideo);

  byId("codecNoticeClose")?.addEventListener("click", () => {
    byId("codecNotice").style.display = "none";
  });
  byId("audioNoticeClose")?.addEventListener("click", () => {
    byId("audioNotice").style.display = "none";
  });
  byId("subtitleNoticeClose")?.addEventListener("click", () => {
    byId("subtitleNotice").style.display = "none";
  });
  const codecFixDialog = byId("codecFixDialog");
  byId("codecFixButton")?.addEventListener("click", () => {
    codecFixDialog?.showModal();
  });
  byId("codecFixClose")?.addEventListener("click", () => {
    codecFixDialog?.close();
  });
  codecFixDialog?.querySelectorAll(".copy-pref").forEach((button) => {
    button.addEventListener("click", async () => {
      const target = byId(button.dataset.target);
      if (!target) return;
      const text = target.textContent;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const area = document.createElement("textarea");
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      const label = button.textContent;
      button.textContent = "Copied";
      setTimeout(() => { button.textContent = label; }, 1500);
    });
  });

  const timelineBar = byId("progressBar");
  let suppressTimelineClick = false;
  let scrubbing = false;
  let scrubRatio = 0;
  let timelinePreviewUntil = 0;

  async function loadStoryboardFor(src) {
    const token = ++storyboardToken;
    storyboard = null;
    byId("storyboardThumb")?.classList.remove("show");
    if (!src || /^blob:/.test(src)) return;
    try {
      const params = new URLSearchParams(location.search);
      const opt = byId("video")?.selectedOptions?.[0];
      const optSidecar = opt?.dataset?.storyboard || "";
      const param = params.get("storyboard") || "";
      if (param !== "1" && !param && !optSidecar) return;
      const u = new URL(src, location.href);
      if (u.origin !== location.origin) return;
      const custom = param && param !== "1" ? new URL(param, location.href) : null;
      const sbUrl = custom ?? new URL(u.pathname.replace(/\.[^./]+$/, "") + ".storyboard.json", u);
      const res = await fetch(sbUrl.href, { cache: "no-cache" });
      if (!res.ok) return;
      const data = await res.json();
      if (token !== storyboardToken) return;
      if (!data?.image || !(data.tileWidth > 0) || !(data.tileHeight > 0) ||
          !(data.columns > 0) || !(data.rows > 0) || !(data.interval > 0) || !(data.count > 0)) return;
      storyboard = {
        ...data,
        imageUrl: new URL(data.image, sbUrl.href).href,
      };
    } catch {}
  }
  function updateStoryboardPreview(seconds, ratio) {
    const thumb = byId("storyboardThumb");
    if (!storyboard || !thumb) {
      thumb?.classList.remove("show");
      return;
    }
    const index = Math.min(storyboard.count - 1, Math.max(0, Math.floor(seconds / storyboard.interval)));
    const col = index % storyboard.columns;
    const row = Math.floor(index / storyboard.columns);
    thumb.style.width = `${storyboard.tileWidth}px`;
    thumb.style.height = `${storyboard.tileHeight}px`;
    thumb.style.backgroundImage = `url("${storyboard.imageUrl}")`;
    thumb.style.backgroundSize =
      `${storyboard.columns * storyboard.tileWidth}px ${storyboard.rows * storyboard.tileHeight}px`;
    thumb.style.backgroundPosition =
      `-${col * storyboard.tileWidth}px -${row * storyboard.tileHeight}px`;
    thumb.style.left = `${ratio * 100}%`;
    thumb.classList.add("show");
  }
  function previewTimeline(seconds, ratio) {
    timelinePreviewUntil = performance.now() + 1500;
    const currentTimeEl = byId("currentTime");
    if (currentTimeEl) currentTimeEl.textContent = formatTime(seconds);
    const progressEl = byId("progress");
    if (progressEl) progressEl.style.width = `${Math.min(100, Math.max(0, ratio * 100))}%`;
    timelineBar?.setAttribute("aria-valuenow", seconds.toFixed(1));
    updateSubtitleOverlay(seconds);
  }
  function resetSubtitleForSeek(time = null) {
    // Drop the frame-PTS anchor so the next frame re-anchors subtitles.
    // Do NOT flush libass: its events are absolute, so the new time renders
    // immediately when it is already loaded. Clearing here made ASS blink
    // for 1-2 s after a seek.
    window.__lastFramePtsUs = null;
    if (advancedSubtitleMode === "text") {
      // Re-evaluate the absolute cue map at the target instead of blanking
      // it: a clear-then-render race made the cue disappear for one sample
      // after a seek.
      updateSubtitleOverlay(time == null ? getMediaTime() : time);
    }
  }

  function seekTimeline(seconds, ratio) {
    if (!(totalTime > 0)) return;
    timelinePreviewUntil = performance.now() + 1500;
    const target = Math.min(totalTime, Math.max(0, seconds));
    resetSubtitleForSeek(target);
    worker.postMessage({
      type: "seek",
      seconds: target,
      videoTimeStart: performance.now() + performance.timeOrigin,
    });
    previewTimeline(target, ratio);
    timelineBar?.setAttribute("aria-valuemax", totalTime.toFixed(1));
    updateMediaSessionPosition(target);
  }
  function ratioAt(event) {
    const rect = timelineBar.getBoundingClientRect();
    return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  }

  timelineBar?.addEventListener("click", (event) => {
    if (suppressTimelineClick) {
      suppressTimelineClick = false;
      return;
    }
    const ratio = ratioAt(event);
    seekTimeline(ratio * totalTime, ratio);
  });
  timelineBar?.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !(totalTime > 0)) return;
    event.preventDefault();
    scrubbing = true;
    scrubRatio = ratioAt(event);
    timelineBar.setPointerCapture?.(event.pointerId);
    previewTimeline(scrubRatio * totalTime, scrubRatio);
    showOverlay();
  });
  timelineBar?.addEventListener("pointermove", (event) => {
    if (!scrubbing) return;
    event.preventDefault();
    scrubRatio = ratioAt(event);
    previewTimeline(scrubRatio * totalTime, scrubRatio);
  });
  timelineBar?.addEventListener("pointerup", (event) => {
    if (!scrubbing) return;
    scrubbing = false;
    scrubRatio = ratioAt(event);
    suppressTimelineClick = true;
    seekTimeline(scrubRatio * totalTime, scrubRatio);
    try { timelineBar.releasePointerCapture?.(event.pointerId); } catch {}
  });
  timelineBar?.addEventListener("pointercancel", () => {
    scrubbing = false;
  });
  timelineBar?.addEventListener("keydown", (event) => {
    if (!(totalTime > 0)) return;
    const current = Math.min(totalTime, Math.max(0, getMediaTime()));
    let target = null;
    if (event.key === "ArrowLeft") target = current - 5;
    else if (event.key === "ArrowRight") target = current + 5;
    else if (event.key === "Home") target = 0;
    else if (event.key === "End") target = totalTime;
    if (target == null) return;
    event.preventDefault();
    seekTimeline(target, target / totalTime);
  });
  let storyboard = null;
  let storyboardToken = 0;
  const localSourceFiles = new Map();
  byId("video").addEventListener("change", async (event) => {
    if (!BENCH_MODE) {
      // blob: URLs do not survive a reload; do not persist them.
      if (/^blob:/.test(event.target.value)) localStorage.removeItem("video");
      else localStorage.setItem("video", event.target.value);
    }
    isPlaying = false;
    updatePlayStopButton();
    sendMediaTimeUpdates(false);
    byId("playStopButton").disabled = true;
    byId("buffering").style.display = "block";
    byId("progress").style.width = "0%";
    byId("currentTime").textContent = formatTime(0);
    byId("duration").textContent = "Loading...";

    if (audioContext) {
      lastOffsetMediaTime = -(audioContext.currentTime ?? 0);
      await audioContext.suspend();
      if (readerNode) {
        readerNode.disconnect();
        readerNode = null;
        Atomics.add(audioGenerationFlag, 0, 1);
        console.log(`[audio] source change — generation bumped to ${Atomics.load(audioGenerationFlag, 0)}`);
      }
    } else {
      lastOffsetMediaTime = 0;
    }

    setAdvancedSubtitle("text");
    totalTime = 0;
    mediaClockStartSeconds = 0;
    mediaClockStartTime = performance.now() + performance.timeOrigin;
    pendingSourceReset = true; // rebase clock on arrival (cf. initFinished/audioConfig)
    // Reinit (source change): the renderer forgets its image.
  worker.postMessage({
      type: "reinit",
      video: event.target.value || null,
      file: localSourceFiles.get(event.target.value) ?? null,
      wasm: new URLSearchParams(location.search).get("nowasm") !== "1",
      forceFallback: new URLSearchParams(location.search).get("fallback") === "1",
      hevcThreads: HEVC_THREADS,
      videoDecoderMode: VIDEO_DECODER_MODE,
      audioDecoderMode: AUDIO_DECODER_MODE,
    });
  renderWorker.postMessage({ type: "clear" });
  void loadStoryboardFor(event.target.value);
  });

  // --- demo input: file picker, drag & drop, manual URL --------------------
  const videoSelect = byId("video");
  const dropZone = byId("dropZone");
  const fileInput = byId("fileInput");
  const urlInput = byId("urlInput");
  const urlLoad = byId("urlLoad");
  const clearSource = byId("clearSource");
  const sourceWarning = byId("sourceWarning");
  const sourceMeta = byId("sourceMeta");
  let objectUrl = null;

  function setSourceMeta(text) {
    if (sourceMeta) sourceMeta.textContent = text ?? "";
  }
  function addSource(value, label, dynamic = true) {
    let opt = [...videoSelect.options].find((o) => o.value === value);
    if (!opt) {
      opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label || value;
      if (dynamic) opt.dataset.dynamic = "1";
      videoSelect.appendChild(opt);
    }
    videoSelect.value = value;
    videoSelect.dispatchEvent(new Event("change", { bubbles: true }));
    setSourceMeta(label || value);
    currentSourceLabel = label || value || "";
    lastContainerMetadata = null;
    updateMediaSessionMetadata();
  }
  function useFile(file) {
    if (!file) return;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(file);
    localSourceFiles.set(objectUrl, file);
    sourceWarning.hidden = true;
    addSource(objectUrl, file.name);
    setSourceMeta(`${file.name} · ${fmtBytes(file.size)}`);
  }
  function showCorsWarning(u, detail) {
    if (!sourceWarning) return;
    sourceWarning.hidden = false;
    sourceWarning.textContent =
      `This URL is cross-origin and could not be read (CORS/Range).\n` +
      `${u.origin} must allow CORS and byte ranges:\n` +
      `  Access-Control-Allow-Origin: *\n` +
      `  Access-Control-Expose-Headers: Content-Range, Accept-Ranges\n\n` +
      `If this is a trusted site, a NoCORS browser extension can bypass it for this tab. ` +
      `It disables browser protections, so never use it blindly.\n\n` +
      `Details: ${detail || "fetch failed"}`;
  }
  async function probeRemote(u) {
    try {
      const res = await fetch(u.href, {
        method: "GET",
        headers: { Range: "bytes=0-1" },
        mode: "cors",
        credentials: "omit",
      });
      if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
      try { await res.body?.cancel(); } catch {}
      return { error: null, status: res.status };
    } catch (e) {
      return { error: e?.message || String(e), status: 0 };
    }
  }
  async function loadManualUrl() {
    const raw = (urlInput?.value ?? "").trim();
    if (!raw) return;
    let u;
    try {
      u = new URL(raw, location.href);
    } catch {
      sourceWarning.hidden = false;
      sourceWarning.textContent = "This is not a valid URL.";
      return;
    }
    if (!/^(https?:|blob:)$/.test(u.protocol)) {
      sourceWarning.hidden = false;
      sourceWarning.textContent = "Only http(s) URLs (or local files) are supported.";
      return;
    }
    let rangeStatus = 206;
    if (u.origin !== location.origin) {
      const probe = await probeRemote(u);
      if (probe.error) {
        showCorsWarning(u, probe.error);
        return;
      }
      rangeStatus = probe.status;
    }
    sourceWarning.hidden = true;
    addSource(u.href, decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || u.host));
    setSourceMeta(`${u.origin} · ${rangeStatus === 206 ? "Range OK" : "Range ignored (seeking may be slow)"}`);
  }
  function clearCurrentSource() {
    const opt = videoSelect.selectedOptions?.[0];
    if (opt?.dataset.dynamic) opt.remove();
    if (objectUrl) {
      localSourceFiles.delete(objectUrl);
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
    if (sourceWarning) sourceWarning.hidden = true;
    setSourceMeta("");
    currentSourceLabel = "";
    lastContainerMetadata = null;
    updateMediaSessionMetadata();
    const first = videoSelect.options[0];
    if (first) {
      videoSelect.value = first.value;
      videoSelect.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      videoSelect.innerHTML = "";
    }
  }

  dropZone?.addEventListener("click", () => fileInput?.click());
  dropZone?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput?.click();
    }
  });
  fileInput?.addEventListener("change", () => {
    useFile(fileInput.files?.[0]);
    fileInput.value = "";
  });
  for (const ev of ["dragenter", "dragover"]) {
    dropZone?.addEventListener(ev, (e) => {
      e.preventDefault();
      dropZone.classList.add("drag");
    });
  }
  for (const ev of ["dragleave", "dragend"]) {
    dropZone?.addEventListener(ev, () => dropZone.classList.remove("drag"));
  }
  dropZone?.addEventListener("drop", (e) => {
    e.preventDefault();
    dropZone.classList.remove("drag");
    const file = e.dataTransfer?.files?.[0];
    if (file) useFile(file);
  });
  urlLoad?.addEventListener("click", loadManualUrl);
  urlInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      loadManualUrl();
    }
  });
  clearSource?.addEventListener("click", clearCurrentSource);

  // Toggle video on button click
  async function toggleVideo() {
    if (isPlaying) {
      worker.postMessage({
        type: "stop",
        pausedVideoTime: getMediaTime(),
        videoTimeStart: performance.now() + performance.timeOrigin,
      });
      renderWorker.postMessage({ type: "pause" });
    } else {
      worker.postMessage({
        type: "start",
        pausedVideoTime: getMediaTime(),
        videoTimeStart: performance.now() + performance.timeOrigin,
      });
      renderWorker.postMessage({ type: "play" });
    }
  }

  // Update button text and style based on animation state
  function updatePlayStopButton() {
    if (isPlaying) {
      playStopButton.classList.remove("paused");
    } else {
      playStopButton.classList.add("paused");
    }
    playStopButton.setAttribute("aria-label", isPlaying ? "Pause" : "Play");
    byId("centerPlayButton")?.setAttribute("aria-label", isPlaying ? "Pause" : "Play");
    playerShell?.classList.toggle("is-playing", isPlaying);
    playerStage?.classList.toggle("is-playing", isPlaying);
    updateMediaSessionPlaybackState();
    updateMediaSessionPosition();
    if (isPlaying) void acquireWakeLock();
    else void releaseWakeLock();
    showOverlay();
  }

  // --- embedded overlay controls ------------------------------------------
  const playerShell = document.querySelector(".player-shell");
  const playerStage = byId("playerStage");
  const centerPlayButton = byId("centerPlayButton");
  const tracksButton = byId("tracksButton");
  const settingsButton = byId("settingsButton");
  const fullscreenButton = byId("fullscreenButton");
  const pipButton = byId("pipButton");
  const tracksPanel = byId("tracksPanel");
  const settingsPanel = byId("settingsPanel");
  const statsPanel = byId("statsPanel");
  const statsButton = byId("statsButton");
  const statsBody = byId("statsBody");
  const statsCopy = byId("statsCopy");
  const statsDownload = byId("statsDownload");
  const statsClose = byId("statsClose");
  const statsPip = byId("statsPip");
  const contextMenu = byId("contextMenu");
  const subtitleSize = byId("subtitleSize");
  const subtitlePosition = byId("subtitlePosition");
  const avOffset = byId("avOffset");
  const avOffsetValue = byId("avOffsetValue");
  let overlayTimer = null;

  const SUB_POS = { bottom: "6%", middle: "40%", top: "72%" };
  function applySubtitlePrefs() {
    const ov = byId("subtitleOverlay");
    if (!ov) return;
    const scale = Number(subtitleSize?.value || 1);
    ov.style.setProperty("--subtitle-scale", String(Number.isFinite(scale) ? scale : 1));
    ov.style.setProperty("--subtitle-bottom", SUB_POS[subtitlePosition?.value] ?? SUB_POS.bottom);
  }
  function applyAvOffset() {
    const ms = Number(avOffset?.value) || 0;
    if (avOffsetValue) avOffsetValue.textContent = `${ms > 0 ? "+" : ""}${ms} ms`;
    try { worker.postMessage({ type: "avOffset", ms }); } catch {}
  }
  try {
    const savedSize = localStorage.getItem("subtitleSize");
    const savedPos = localStorage.getItem("subtitlePosition");
    const savedOffset = localStorage.getItem("avOffsetMs");
    if (savedSize && subtitleSize) subtitleSize.value = savedSize;
    if (savedPos && subtitlePosition) subtitlePosition.value = savedPos;
    if (savedOffset != null && avOffset) avOffset.value = savedOffset;
  } catch {}
  loadVolumePrefs();
  applySubtitlePrefs();
  applyAvOffset();
  avOffset?.addEventListener("input", () => {
    try { localStorage.setItem("avOffsetMs", avOffset.value); } catch {}
    applyAvOffset();
  });
  subtitleSize?.addEventListener("change", () => {
    try { localStorage.setItem("subtitleSize", subtitleSize.value); } catch {}
    applySubtitlePrefs();
  });
  subtitlePosition?.addEventListener("change", () => {
    try { localStorage.setItem("subtitlePosition", subtitlePosition.value); } catch {}
    applySubtitlePrefs();
  });

  function openPanel(panel) {
    for (const p of [tracksPanel, settingsPanel]) {
      if (p && p !== panel) p.classList.remove("open");
    }
    if (!panel) return;
    panel.classList.add("open");
    showOverlay();
  }
  function closePanels() {
    for (const p of [tracksPanel, settingsPanel]) p?.classList.remove("open");
    tracksButton?.setAttribute("aria-expanded", "false");
    settingsButton?.setAttribute("aria-expanded", "false");
  }
  function togglePanel(panel, button) {
    const open = !!panel && !panel.classList.contains("open");
    closePanels();
    if (open) {
      panel.classList.add("open");
      button?.setAttribute("aria-expanded", "true");
      showOverlay();
    }
  }
  // Stats is a pinned HUD: it survives outside clicks and opening other
  // panels. Close it with its own ×, Escape, or the S shortcut.
  function toggleStats(force) {
    const open = force ?? !statsPanel?.classList.contains("open");
    statsPanel?.classList.toggle("open", open);
    statsButton?.setAttribute("aria-expanded", String(open));
    if (open) {
      resetStatsHistory();
      try { worker.postMessage({ type: "stats" }); } catch {}
      try { renderWorker.postMessage({ type: "stats" }); } catch {}
      try { advancedSubtitleWorker?.postMessage({ type: "stats" }); } catch {}
      showOverlay();
    }
  }
  // --- stats for nerds ------------------------------------------------------
  function shortUrl(u) {
    if (!u) return "—";
    try {
      const x = new URL(u, location.href);
      // Same origin: full path is useful. Remote origin: do not
      // expose a possible private path/token in a bug capture.
      if (x.origin === location.origin) return `${x.origin}${x.pathname}`;
      const base = x.pathname.split("/").filter(Boolean).pop() ?? "";
      return `${x.origin}/…/${base}`;
    } catch {
      return String(u).split(/[?#]/)[0];
    }
  }
  function fmtBytes(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return "0";
    if (v >= 1073741824) return `${(v / 1073741824).toFixed(2)} GiB`;
    if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MiB`;
    if (v >= 1024) return `${(v / 1024).toFixed(0)} KiB`;
    return `${v} B`;
  }
  function selectedStream(kind) {
    const list = availableStreams?.[kind] ?? [];
    return list.find((s) => s.selected) ?? list[0] ?? null;
  }
  function statsSnapshot() {
    const st = window.__avStats ?? {};
    const r = window.__renderStats ?? {};
    const sub = window.__subStats ?? {};
    const d = st.demux ?? {};
    const v = selectedStream("video");
    const a = selectedStream("audio");
    const s = selectedStream("subtitle");
    const memMain = performance.memory?.usedJSHeapSize ?? 0;
    const memWorkers = (Number(st.jsHeap) || 0) +
      (Number(r.jsHeap) || 0) +
      (Number(sub.jsHeap) || 0);
    const heap = memMain + memWorkers;
    const ioMbps = Number(d.ioElapsedMs) > 0
      ? (Number(d.ioBytes) * 8) / (Number(d.ioElapsedMs) / 1000) / 1e6
      : null;
    return {
      generatedAt: new Date().toISOString(),
      report: {
        playbackId,
        testLabel: testLabel || null,
        startedAt: playbackStartedAt,
        endedAt: !isPlaying ? new Date().toISOString() : null,
        benchmarkRunId: currentBenchmarkRunId(),
      },
      app: {
        time: Number.isFinite(totalTime) ? Number(getMediaTime().toFixed(3)) : null,
        duration: totalTime || null,
        playing: !!isPlaying,
        avOffsetMs: Number(avOffset?.value) || 0,
        forceSW: !!forceSW,
        videoDecoderMode: st.vDecMode ?? VIDEO_DECODER_MODE,
        audioDecoderMode: st.aDecMode ?? AUDIO_DECODER_MODE,
        hevcThreads: HEVC_THREADS,
        forceFallback: new URLSearchParams(location.search).get("fallback") === "1",
        version: window.__demoVersion?.version ?? null,
        commit: window.__demoVersion?.commit ?? null,
        page: shortUrl(location.href),
      },
      environment: {
        userAgent: navigator.userAgent,
        platform: navigator.platform ?? null,
        language: navigator.language ?? null,
        hardwareConcurrency: navigator.hardwareConcurrency ?? null,
        deviceMemoryGB: navigator.deviceMemory ?? null,
        screen: {
          width: screen.width,
          height: screen.height,
          colorDepth: screen.colorDepth,
          pixelRatio: devicePixelRatio,
        },
        crossOriginIsolated: !!globalThis.crossOriginIsolated,
        sharedArrayBuffer: HAS_SAB,
        features: {
          videoDecoder: typeof VideoDecoder !== "undefined",
          audioDecoder: typeof AudioDecoder !== "undefined",
          videoEncoder: typeof VideoEncoder !== "undefined",
          audioEncoder: typeof AudioEncoder !== "undefined",
          webgpu: !!navigator.gpu,
          offscreenCanvas: typeof OffscreenCanvas !== "undefined",
        },
      },
      source: {
        kind: d.kind ?? lastMediaInfo?.kind ?? null,
        sizeBytes: d.sizeBytes ?? lastMediaInfo?.sizeBytes ?? null,
        duration: lastMediaInfo?.duration ?? totalTime ?? null,
        url: shortUrl(d.url ?? lastMediaInfo?.url ?? null),
        eof: !!d.eof,
      },
      mediaInfo: lastMediaInfo,
      streams: lastInitStreams ?? availableStreams ?? null,
      chapters: Array.isArray(chapters) ? chapters.slice() : lastChapters,
      metadata: lastContainerMetadata ?? null,
      video: v ? {
        index: v.index,
        codec: v.codec, width: v.width, height: v.height,
        stream: v,
        decoder: st.vDec ?? null, decoderState: st.decState ?? null,
        packetQueue: st.vQ ?? null, packetQueueBytes: st.vQBytes ?? null,
        queueTarget: st.vQTarget ?? null, heavySource: st.heavySource ?? null,
        frameBuffer: st.vBuf ?? null, frameMax: st.frameMax ?? null,
        bufferHeadTs: st.vBuf0Ts ?? null, clockMs: st.vClockMs ?? null,
        decoderQueue: st.decQ ?? null, inFlight: st.inFlightFrames ?? null,
        fed: st.vFed ?? null, out: st.vOut ?? null,
        posted: st.posted ?? null, drawn: st.renderDrawn ?? null,
        droppedStale: st.staleDropped ?? null, droppedLate: st.lateDropped ?? null,
      } : null,
      audio: a ? {
        index: a.index,
        codec: a.codec, channels: a.channelCount, sampleRate: a.sampleRate,
        stream: a,
        fed: st.aFed ?? null, out: st.aOut ?? null,
        packetQueue: st.aQ ?? null, packetQueueBytes: st.aQBytes ?? null,
        ringSeconds: st.ringSecs ?? null,
        ringMinSeconds: st.ringMin ?? null, refillMs: st.aRefillMs ?? null,
        driftMs: st.avDriftMs ?? null,
        fillAgoMs: st.aFillAgo ?? null,
        outputLatencyMs: audioContext
          ? Math.round(((audioContext.outputLatency ?? 0) + (audioContext.baseLatency ?? 0)) * 1000)
          : null,
      } : null,
      pipeline: {
        demuxPos: d.pos ?? null, readAheadPos: d.seqNext ?? null,
        sizeBytes: d.sizeBytes ?? null, kind: d.kind ?? null,
        eof: !!d.eof, ioElapsedMs: d.ioElapsedMs ?? null,
        ioBytes: d.ioBytes ?? null, ioMbps,
        ioRequests: d.ioRequests ?? null, ioRetries: d.ioRetries ?? null,
        readRpcMs: st.readRpcMs ?? null, readRpcs: st.readRpcs ?? null,
        staleClock: st.staleClock ?? null,
      },
      subtitles: {
        index: st.subIdx ?? -1,
        title: s?.title ?? s?.metadata?.title ?? null,
        stream: s ?? null,
        mode: sub.mode ?? null,
        packets: st.subPkts ?? null,
        cues: st.subCues ?? null,
        pending: sub.pending ?? null,
        received: sub.received ?? null,
        processed: sub.processed ?? null,
        backlog: sub.backlog ?? null,
        jsHeap: sub.jsHeap ?? null,
      },
      render: {
        backend: window.__renderBackend ?? null,
        fps: r.fps ?? null,
        avgFrameTime: r.avgFrameTime ?? null,
        lastFrameTime: r.lastFrameTime ?? null,
        totalLagEvents: r.totalLagEvents ?? null,
        avOffsetMs: r.avOffsetMs ?? null,
        frameTsUs: r.frameTsUs ?? null,
        drawMs: r.drawMs ?? null,
        jsHeap: r.jsHeap ?? null,
        drawn: r.drawn ?? null, replaced: r.replaced ?? null,
        inFlight: st.inFlightFrames ?? null,
        hasFrame: !!r.hasFrame,
      },
      browser: {
        userAgent: navigator.userAgent,
        platform: navigator.platform ?? null,
        sharedArrayBuffer: HAS_SAB,
        heap: performance.memory
          ? { used: performance.memory.usedJSHeapSize, limit: performance.memory.jsHeapSizeLimit }
          : null,
        heaps: { main: memMain, decode: st.jsHeap ?? null, render: r.jsHeap ?? null, subtitle: sub.jsHeap ?? null, total: heap },
      },
      summary: summarizeHistory(playbackHistory),
      history: playbackHistory.slice(),
      graphHistory: Object.fromEntries(
        Object.entries(statsHistory).map(([k, v]) => [k, v.slice(-STATS_HISTORY_MAX)]),
      ),
    };
  }

  function statRow(label, value, cls = "") {
    const row = document.createElement("div");
    row.className = "stats-row";
    const k = document.createElement("span");
    k.className = "k";
    k.textContent = label;
    const v = document.createElement("span");
    v.className = `v${cls ? ` ${cls}` : ""}`;
    v.textContent = value == null || value === "" ? "—" : String(value);
    row.append(k, v);
    return row;
  }
  function statSection(title, rows) {
    const section = document.createElement("div");
    section.className = "stats-section";
    const h = document.createElement("div");
    h.className = "stats-section-title";
    h.textContent = title;
    section.appendChild(h);
    for (const row of rows) section.appendChild(row);
    return section;
  }
  // --- live graphs ---------------------------------------------------------
  const STATS_HISTORY_MAX = 120; // 120 × 500 ms = 60 s (graphs)
  const statsHistory = { av: [], avFrame: [], mem: [], buf: [], vq: [], aq: [], sq: [], bw: [] };
  window.__statsHistory = statsHistory;
  let statsLastAt = 0;
  let statsLastIoBytes = null;

  // --- playback report -----------------------------------------------------
  // A rolling 1 Hz history is kept while a source is playing. It is only
  // sent after the user checks the consent box; the graphs keep their own
  // 60 s window above.
  const PLAYBACK_HISTORY_MAX = 7200; // 2 h at 1 sample/s
  const playbackHistory = [];
  window.__playbackHistory = playbackHistory;
  let playbackId = null;
  let playbackStartedAt = null;
  let lastPlaybackSampleAt = 0;
  let lastLiveSentIndex = 0;
  let liveSeq = 0;
  let liveReportTimer = null;
  let liveReportEnabled = false;
  let reportConsent = false;
  let testLabel = (() => {
    try { return localStorage.getItem("avera.testLabel") || ""; } catch { return ""; }
  })();
  let lastMediaInfo = null;
  let lastContainerMetadata = null;
  let lastInitStreams = null;
  let lastChapters = [];

  function currentBenchmarkRunId() {
    try { return localStorage.getItem("avera.lastBenchmarkReportId") || null; } catch { return null; }
  }
  function newPlaybackId() {
    try { return crypto.randomUUID(); } catch { return `${Date.now()}-${Math.random().toString(36).slice(2)}`; }
  }
  function resetPlaybackReport() {
    playbackHistory.length = 0;
    playbackStartedAt = null;
    lastPlaybackSampleAt = 0;
    lastLiveSentIndex = 0;
    liveSeq = 0;
    playbackId = newPlaybackId();
    if (!BENCH_MODE) {
      try { localStorage.setItem("avera.lastPlaybackReportId", playbackId); } catch {}
    }
    updateReportUi();
  }

  function resetStatsHistory() {
    for (const k of Object.keys(statsHistory)) statsHistory[k].length = 0;
    statsLastAt = 0;
    statsLastIoBytes = null;
  }
  function pushStatsSample(arr, value) {
    arr.push(Number.isFinite(value) ? value : null);
    if (arr.length > STATS_HISTORY_MAX) arr.shift();
  }
  function currentSubQueue(st) {
    const sub = window.__subStats;
    if (sub && sub.mode === "ass") return Number(sub.backlog) || 0;
    if (sub && sub.mode === "bitmap") {
      return (Number(sub.pending) || 0) + (Number(sub.cues) || 0);
    }
    return Number(st.subCues) || 0;
  }
  // Exponential smoothing for noisy series (A/V sampling jitter, I/O bursts).
  function emaSamples(arr, alpha = 0.28) {
    let prev = null;
    return arr.map((v) => {
      if (!Number.isFinite(v)) return prev;
      prev = prev == null ? v : prev + alpha * (v - prev);
      return prev;
    });
  }
  function lastFinite(arr) {
    for (let i = arr.length - 1; i >= 0; i--) {
      if (Number.isFinite(arr[i])) return arr[i];
    }
    return null;
  }
  function recordStatsSample(st) {
    const now = performance.now();
    const dt = statsLastAt ? Math.max(0.001, (now - statsLastAt) / 1000) : 0;
    statsLastAt = now;

    pushStatsSample(statsHistory.av, st.avDriftMs);
    pushStatsSample(statsHistory.avFrame, window.__renderStats?.avOffsetMs);
    const memMain = performance.memory?.usedJSHeapSize ?? 0;
    const memWorkers = (Number(st.jsHeap) || 0) +
      (Number(window.__renderStats?.jsHeap) || 0) +
      (Number(window.__subStats?.jsHeap) || 0);
    const mem = memMain + memWorkers;
    pushStatsSample(statsHistory.mem, mem > 0 ? mem : null);
    // Approximate player-managed memory: compressed packet queues, decoded
    // audio ring (Float32) and decoded video frames (I420 estimate).
    const vSel = availableStreams?.video?.find((s) => s.selected) ?? availableStreams?.video?.[0];
    const aSel = availableStreams?.audio?.find((s) => s.selected) ?? availableStreams?.audio?.[0];
    const ringBytes = (Number(st.ringSecs) || 0) *
      (Number(aSel?.sampleRate) || 0) * (Number(aSel?.channelCount) || 0) * 4;
    const frameBytes = (Number(st.vBuf) || 0) *
      (Number(vSel?.width) || 0) * (Number(vSel?.height) || 0) * 1.5;
    const bufferBytes = (Number(st.vQBytes) || 0) + (Number(st.aQBytes) || 0) +
      ringBytes + frameBytes;
    pushStatsSample(statsHistory.buf, bufferBytes > 0 ? bufferBytes : null);
    pushStatsSample(statsHistory.vq, Number(st.vQ));
    pushStatsSample(statsHistory.aq, Number(st.aQ));
    pushStatsSample(statsHistory.sq, currentSubQueue(st));

    const io = Number(st.demux?.ioBytes);
    let bw = null;
    if (Number.isFinite(io)) {
      if (statsLastIoBytes != null && io >= statsLastIoBytes && dt > 0) {
        bw = (io - statsLastIoBytes) / dt;
      }
      statsLastIoBytes = io;
    }
    pushStatsSample(statsHistory.bw, bw);
    recordPlaybackSample(st, { mem, bufferBytes, bw });
  }

  function recordPlaybackSample(st, computed = {}) {
    const t = performance.now();
    if (t - lastPlaybackSampleAt < 900) return;
    lastPlaybackSampleAt = t;
    if (!playbackId) return;
    const n = (v) => {
      const x = Number(v);
      return Number.isFinite(x) ? x : null;
    };
    const r = window.__renderStats ?? {};
    const sub = window.__subStats ?? {};
    const d = st.demux ?? {};
    const fps = Number(r.fps);
    const mt = Number(getMediaTime());
    const sample = {
      t: Date.now(),
      mt: Number.isFinite(mt) ? Number(mt.toFixed(3)) : null,
      play: !!isPlaying,
      av: n(st.avDriftMs),
      avf: n(r.avOffsetMs),
      mem: n(computed.mem),
      buf: n(computed.bufferBytes),
      vq: n(st.vQ),
      aq: n(st.aQ),
      sq: n(currentSubQueue(st)),
      bw: n(computed.bw),
      vb: n(st.vBuf),
      dec: n(st.decQ),
      ring: n(st.ringSecs),
      ringMin: n(st.ringMin),
      refill: n(st.aRefillMs),
      rpc: n(st.readRpcMs),
      ds: n(st.staleDropped),
      dl: n(st.lateDropped),
      vf: n(st.vFed),
      vo: n(st.vOut),
      af: n(st.aFed),
      ao: n(st.aOut),
      io: n(d.ioBytes),
      req: n(d.ioRequests),
      ret: n(d.ioRetries),
      pos: n(d.pos),
      read: n(d.seqNext),
      fps: Number.isFinite(fps) && fps > 0 ? fps : null,
      lag: n(r.totalLagEvents),
      rdraw: n(r.drawMs),
      vdec: st.vDec ?? null,
      subMode: sub.mode ?? null,
      subBacklog: n(sub.backlog),
      subCues: n(sub.cues),
    };
    playbackHistory.push(sample);
    if (playbackHistory.length > PLAYBACK_HISTORY_MAX) playbackHistory.shift();
    if (playbackStartedAt == null) playbackStartedAt = new Date().toISOString();
  }

  function statGraph({ label, value, series, min = 0, max = null, zero = null, log = false }) {
    const wrap = document.createElement("div");
    wrap.className = "stats-graph";
    const head = document.createElement("div");
    head.className = "stats-graph-head";
    const name = document.createElement("span");
    name.textContent = label;
    const val = document.createElement("span");
    val.className = "stats-graph-value";
    val.textContent = value ?? "—";
    head.append(name, val);
    wrap.appendChild(head);

    const NS = "http://www.w3.org/2000/svg";
    const W = 200, H = 44;
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("preserveAspectRatio", "none");
    const scale = (v) => (log ? Math.log10(1 + Math.max(0, v - min)) : v - min);
    const all = series.flatMap((s) =>
      s.samples.filter((v) => Number.isFinite(v)).map(scale));
    let hi = max == null ? null : scale(max);
    if (hi == null) {
      hi = all.length ? Math.max(...all) : 1;
      hi = hi > 0 ? hi * 1.15 : 1;
    }
    const span = Math.max(1e-6, hi);
    const y = (v) => Math.max(2, Math.min(H - 2, H - (scale(v) / span) * (H - 4) - 2));
    const x = (i, n) => (n <= 1 ? W : (i / (n - 1)) * W);
    if (zero != null) {
      const line = document.createElementNS(NS, "line");
      line.setAttribute("x1", 0); line.setAttribute("x2", W);
      line.setAttribute("y1", y(zero)); line.setAttribute("y2", y(zero));
      line.setAttribute("stroke", "rgba(255,255,255,.18)");
      line.setAttribute("stroke-dasharray", "2 3");
      svg.appendChild(line);
    }
    for (const s of series) {
      const pts = [];
      s.samples.forEach((v, i) => {
        if (Number.isFinite(v)) pts.push(`${x(i, s.samples.length).toFixed(1)},${y(v).toFixed(1)}`);
      });
      if (pts.length < 2) continue;
      const poly = document.createElementNS(NS, "polyline");
      poly.setAttribute("points", pts.join(" "));
      poly.setAttribute("fill", "none");
      poly.setAttribute("stroke", s.color);
      poly.setAttribute("stroke-width", "1.5");
      poly.setAttribute("vector-effect", "non-scaling-stroke");
      svg.appendChild(poly);
    }
    wrap.appendChild(svg);
    if (series.some((s) => s.label)) {
      const legend = document.createElement("div");
      legend.className = "stats-graph-legend";
      for (const s of series) {
        if (!s.label) continue;
        const item = document.createElement("span");
        const dot = document.createElement("i");
        dot.style.background = s.color;
        item.append(dot, document.createTextNode(s.label));
        legend.appendChild(item);
      }
      wrap.appendChild(legend);
    }
    return wrap;
  }

  function renderStatsPanel() {
    if (!statsBody) return;
    const s = statsSnapshot();
    const st = window.__avStats ?? {};
    const d = st.demux ?? {};
    const v = s.video;
    const a = s.audio;
    const retries = Number(d.ioRetries ?? 0);
    const fps = (() => {
      const lag = window.__renderStats?.fps;
      return lag == null ? null : `${Math.round(lag)} fps`;
    })();
    const drift = Number.isFinite(st.avDriftMs) ? st.avDriftMs : null;
    const frameOffset = Number.isFinite(window.__renderStats?.avOffsetMs)
      ? window.__renderStats.avOffsetMs
      : null;
    const driftValue = drift ?? frameOffset;
    const driftCls = driftValue == null ? "" : Math.abs(driftValue) > 100 ? "bad" : Math.abs(driftValue) > 40 ? "warn" : "ok";
    const driftColor = driftCls === "bad" ? "#ff8080" : driftCls === "warn" ? "#ffcc66" : "#7ee2a8";
    const memBytes = lastFinite(statsHistory.mem);
    const bufBytes = lastFinite(statsHistory.buf);
    const bwBytes = lastFinite(statsHistory.bw);
    const subQ = currentSubQueue(st);
    const vq = Number(st.vQ) || 0;
    const aq = Number(st.aQ) || 0;
    const graphSection = statSection("Live graphs", [
      statGraph({
        label: "A/V sync (audio − video)",
        value: driftValue == null ? "—" : `${driftValue > 0 ? "+" : ""}${Math.round(driftValue)} ms`,
        series: [
          { samples: emaSamples(statsHistory.av), color: driftColor, label: "clock drift" },
          { samples: emaSamples(statsHistory.avFrame), color: "#8aa0ff", label: "frame age" },
        ],
        min: -150, max: 150, zero: 0,
      }),
      statGraph({
        label: "Memory (JS heap / buffers)",
        value: `heap ${memBytes == null ? "—" : fmtBytes(memBytes)} · buf ${bufBytes == null ? "—" : fmtBytes(bufBytes)}`,
        series: [
          { samples: statsHistory.mem, color: "#6f8cff", label: "JS heap" },
          { samples: statsHistory.buf, color: "#7ee2a8", label: "buffers" },
        ],
        min: 0,
      }),
      statGraph({
        label: "Packet queues",
        value: `v ${vq} · a ${aq} · s ${subQ}`,
        series: [
          { samples: statsHistory.vq, color: "#6f8cff", label: "video" },
          { samples: statsHistory.aq, color: "#7ee2a8", label: "audio" },
          { samples: statsHistory.sq, color: "#ffcc66", label: "sub" },
        ],
        min: 0, log: true,
      }),
      statGraph({
        label: "Download",
        value: bwBytes == null ? "—" : `${(bwBytes / 1048576).toFixed(2)} MiB/s`,
        series: [{ samples: emaSamples(statsHistory.bw, 0.35), color: "#c084fc" }],
        min: 0,
      }),
    ]);
    const sections = [
      graphSection,
      statSection("Playback", [
        statRow("Time", `${formatTime(s.app.time ?? 0)} / ${formatTime(s.app.duration ?? 0)}`),
        statRow("State", s.app.playing ? "playing" : "paused", s.app.playing ? "ok" : ""),
        statRow("Demo", s.app.version
          ? `${s.app.version}${s.app.commit ? ` · ${String(s.app.commit).slice(0, 7)}` : ""}`
          : "dev"),
        statRow("A/V offset", `${Number(avOffset?.value) > 0 ? "+" : ""}${Number(avOffset?.value) || 0} ms`),
        statRow("A/V drift",
          drift == null && frameOffset == null
            ? "—"
            : `frame ${frameOffset == null ? "—" : `${frameOffset > 0 ? "+" : ""}${frameOffset}`} ms · clock ${drift == null ? "—" : `${drift > 0 ? "+" : ""}${drift}`} ms`,
          driftCls),
        statRow("Page", s.app.page),
      ]),
      statSection("Source", [
        statRow("Container", s.source.kind ?? "—"),
        statRow("Size", fmtBytes(s.source.sizeBytes)),
        statRow("URL", s.source.url),
      ]),
      statSection("Video", v ? [
        statRow("Stream", `${v.width ?? "?"}×${v.height ?? "?"} · ${v.codec ?? "?"}`),
        statRow("Decoder", `${v.decoder ?? "?"}${v.decoderState ? ` (${v.decoderState})` : ""}`),
        statRow("Packet queue", `${v.packetQueue ?? "?"} pkts · ${fmtBytes(v.packetQueueBytes)}`),
        statRow("Frame buffer", `${v.frameBuffer ?? "?"}/${v.frameMax ?? "?"} · dec ${v.decoderQueue ?? "?"} · in flight ${v.inFlight ?? "?"}`),
        statRow("Frames", `fed ${v.fed ?? "?"} · out ${v.out ?? "?"} · posted ${v.posted ?? "?"} · drawn ${v.drawn ?? "?"}`),
        statRow("Drops", `stale ${v.droppedStale ?? "?"} · late ${v.droppedLate ?? "?"}`),
      ] : [statRow("Stream", "none")]),
      statSection("Audio", a ? [
        statRow("Stream", `${a.codec ?? "?"} · ${a.channels ?? "?"}ch · ${a.sampleRate ? `${(a.sampleRate / 1000).toFixed(1)} kHz` : "?"}`),
        statRow("Frames", `fed ${a.fed ?? "?"} · out ${a.out ?? "?"}`),
        statRow("Packet queue", `${a.packetQueue ?? "?"} pkts · ${fmtBytes(a.packetQueueBytes)}`),
        statRow("Ring", `${a.ringSeconds == null ? "—" : `${a.ringSeconds.toFixed(2)} s`} (min ${a.ringMinSeconds == null ? "—" : `${a.ringMinSeconds.toFixed(2)} s`})`),
        statRow("Refill", `${a.refillMs ?? "—"} ms`),
        statRow("Output latency", a.outputLatencyMs == null ? "—" : `${a.outputLatencyMs} ms`),
      ] : [statRow("Stream", "none")]),
      statSection("Pipeline", [
        statRow("Demux", `${fmtBytes(s.pipeline.demuxPos)} / ${fmtBytes(s.source.sizeBytes)}${s.pipeline.eof ? " · EOF" : ""}`),
        statRow("I/O", `${s.pipeline.ioRequests ?? "?"} req · ${fmtBytes(s.pipeline.ioBytes)} · retries ${retries}`,
          retries > 0 ? "warn" : "ok"),
        statRow("Read RPC", `${s.pipeline.readRpcMs ?? "?"} ms · ${s.pipeline.readRpcs ?? "?"} calls`),
        statRow("Stale clock", s.pipeline.staleClock ?? "?"),
      ]),
      statSection("Subtitles", [
        statRow("Track", s.subtitles.index >= 0 ? `${s.subtitles.index} · ${s.subtitles.title ?? "untitled"}` : "off"),
        statRow("Cues", `${s.subtitles.cues ?? "?"} cues · ${s.subtitles.packets ?? "?"} packets`),
      ]),
      statSection("Browser", [
        statRow("Platform", s.browser.platform ?? "—"),
        statRow("SAB", s.browser.sharedArrayBuffer ? "yes" : "no", s.browser.sharedArrayBuffer ? "ok" : "warn"),
        statRow("Render", `${s.render.backend ?? "?"} · drawn ${s.render.drawn ?? "?"} · replaced ${s.render.replaced ?? "?"}`),
        statRow("FPS", fps ?? "—"),
        statRow("JS heap", s.browser.heap
          ? `${fmtBytes(s.browser.heap.used)} / ${fmtBytes(s.browser.heap.limit)}`
          : "—"),
      ]),
    ];
    statsBody.replaceChildren(...sections);
  }
  async function copyStats() {
    const text = JSON.stringify(statsSnapshot(), null, 2);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    if (statsCopy) {
      const old = statsCopy.textContent;
      statsCopy.textContent = "Copied";
      setTimeout(() => { statsCopy.textContent = old; }, 1200);
    }
  }
  function downloadStats() {
    const blob = new Blob([JSON.stringify(statsSnapshot(), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "avera-stats.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  statsCopy?.addEventListener("click", copyStats);
  statsDownload?.addEventListener("click", downloadStats);

  // --- playback report menu ------------------------------------------------
  const reportLabel = byId("reportLabel");
  const reportConsentBox = byId("reportConsent");
  const reportLiveBox = byId("reportLive");
  const reportSendBtn = byId("reportSend");
  const reportCopyBtn = byId("reportCopy");
  const reportDownloadBtn = byId("reportDownload");
  const reportStatus = byId("reportStatus");
  const reportPreviewBox = byId("reportPreviewBox");
  const reportPreview = byId("reportPreview");

  if (reportLabel) reportLabel.value = testLabel;
  reportLabel?.addEventListener("input", () => {
    testLabel = reportLabel.value.slice(0, 80);
    try { localStorage.setItem("avera.testLabel", testLabel); } catch {}
    updateReportUi();
  });

  function reportEndpoint() {
    return validateEndpoint(PLAYBACK_ENDPOINT, location.href);
  }
  function reportReady() {
    return !!playbackId && playbackHistory.length > 0;
  }
  function setReportStatus(text) {
    if (reportStatus) reportStatus.textContent = text;
  }
  function updateReportUi() {
    if (!reportConsentBox) return;
    const ready = reportReady();
    const consent = !!reportConsentBox.checked;
    reportConsent = consent;
    if (reportLiveBox) reportLiveBox.disabled = !consent || !ready;
    if (reportSendBtn) reportSendBtn.disabled = !consent || !ready;
    if (!consent && reportLiveBox) {
      reportLiveBox.checked = false;
      liveReportEnabled = false;
      stopLiveReports();
    }
    if (reportStatus) {
      if (!playbackId) reportStatus.textContent = "Load a video to start collecting.";
      else if (!playbackHistory.length) reportStatus.textContent = "Collecting… play the video to get samples.";
      else {
        const secs = Math.round((Date.now() - Number(playbackHistory[0].t)) / 1000);
        reportStatus.textContent =
          `${playbackHistory.length} samples · ${secs}s · ` +
          (reportEndpoint() ? "endpoint ready" : "no endpoint configured");
      }
    }
  }
  function buildPlaybackPayload(type = "final") {
    if (!playbackId) return null;
    const snapshot = statsSnapshot();
    const base = {
      schema: 1,
      type,
      playbackId,
      testLabel: testLabel || null,
      benchmarkRunId: currentBenchmarkRunId(),
      createdAt: new Date().toISOString(),
      app: snapshot.app,
      environment: snapshot.environment,
      source: snapshot.source,
      streams: snapshot.streams,
      chapters: snapshot.chapters,
      metadata: snapshot.metadata,
      summary: snapshot.summary,
    };
    if (type === "live") {
      const samples = playbackHistory.slice(lastLiveSentIndex);
      if (!samples.length) return null;
      base.seq = ++liveSeq;
      base.startIndex = lastLiveSentIndex;
      base.samples = samples;
      base.snapshot = { ...snapshot, history: undefined, graphHistory: undefined };
      return base;
    }
    base.snapshot = snapshot;
    base.text = formatPlaybackText(snapshot);
    return base;
  }
  async function postPlayback(payload, { keepalive = false } = {}) {
    const endpoint = reportEndpoint();
    if (!endpoint) throw new Error("no endpoint configured");
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      credentials: "omit",
      referrerPolicy: "no-referrer",
      keepalive,
    });
    if (!res.ok) {
      const hint = [404, 405, 501].includes(res.status)
        ? `endpoint not enabled on this server (HTTP ${res.status})`
        : `HTTP ${res.status}`;
      throw new Error(hint);
    }
    return res;
  }
  async function sendFinalReport() {
    if (!reportConsentBox?.checked) { setReportStatus("Check the consent box first."); return; }
    if (!reportReady()) { setReportStatus("Load and play a video first."); return; }
    const payload = buildPlaybackPayload("final");
    if (!payload) return;
    setReportStatus("Sending playback report…");
    try {
      await postPlayback(payload);
      try { localStorage.setItem("avera.lastPlaybackReportId", playbackId); } catch {}
      setReportStatus(
        `Sent ${payload.snapshot.history.length} samples ` +
        `(${new TextEncoder().encode(payload.text).length} B text).`,
      );
    } catch (e) {
      setReportStatus(`Send failed: ${e?.message ?? e}. Copy/download instead.`);
    }
  }
  async function flushLiveReport() {
    if (!liveReportEnabled || !reportConsentBox?.checked || !isPlaying) return;
    const payload = buildPlaybackPayload("live");
    if (!payload) return;
    const count = payload.samples.length;
    try {
      await postPlayback(payload);
      lastLiveSentIndex += count;
      setReportStatus(`Live: sent ${count} samples (${playbackHistory.length} kept).`);
    } catch (e) {
      setReportStatus(`Live send failed: ${e?.message ?? e}.`);
    }
  }
  function startLiveReports() {
    if (liveReportTimer) return;
    setReportStatus("Live: sending every 10 s.");
    liveReportTimer = setInterval(() => { void flushLiveReport(); }, LIVE_INTERVAL_MS);
    void flushLiveReport();
  }
  function stopLiveReports() {
    if (liveReportTimer) { clearInterval(liveReportTimer); liveReportTimer = null; }
  }
  reportConsentBox?.addEventListener("change", () => {
    reportConsent = !!reportConsentBox.checked;
    if (!reportConsent) {
      if (reportLiveBox) reportLiveBox.checked = false;
      liveReportEnabled = false;
      stopLiveReports();
    }
    updateReportUi();
  });
  reportLiveBox?.addEventListener("change", () => {
    liveReportEnabled = !!reportLiveBox.checked && !!reportConsentBox?.checked;
    if (liveReportEnabled) startLiveReports();
    else stopLiveReports();
    updateReportUi();
  });
  reportSendBtn?.addEventListener("click", () => { void sendFinalReport(); });
  reportCopyBtn?.addEventListener("click", async () => {
    if (!reportReady()) { setReportStatus("Load and play a video first."); return; }
    const text = formatPlaybackText(statsSnapshot());
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    setReportStatus("Report text copied.");
  });
  reportDownloadBtn?.addEventListener("click", () => {
    if (!reportReady()) { setReportStatus("Load and play a video first."); return; }
    const payload = buildPlaybackPayload("final");
    if (!payload) return;
    const blob = new Blob([JSON.stringify({ ...payload, text: formatPlaybackText(statsSnapshot()) }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `avera-playback-${playbackId}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setReportStatus("Report downloaded.");
  });
  reportPreviewBox?.addEventListener("toggle", () => {
    if (!reportPreviewBox.open || !reportPreview) return;
    reportPreview.textContent = reportReady()
      ? formatPlaybackText(statsSnapshot())
      : "Load and play a video to collect a report.";
  });
  addEventListener("pagehide", () => {
    if (!liveReportEnabled || !reportConsentBox?.checked || !reportReady()) return;
    const payload = buildPlaybackPayload("final");
    if (!payload) return;
    const endpoint = reportEndpoint();
    if (!endpoint) return;
    const body = JSON.stringify(payload);
    // fetch(keepalive) is capped (~64 KiB by browsers); the live NDJSON
    // batches already preserve the session, so skip an oversized final here.
    if (body.length > 60_000) return;
    try {
      fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        keepalive: true,
      }).catch(() => {});
    } catch {}
  });
  updateReportUi();

  statsClose?.addEventListener("click", () => {
    if (statsPipWindow) statsPipWindow.close();
    toggleStats(false);
  });
  statsPip?.addEventListener("click", () => toggleStatsPiP());
  setInterval(() => {
    if (!statsPanel?.classList.contains("open")) return;
    try { worker.postMessage({ type: "stats" }); } catch {}
    try { renderWorker.postMessage({ type: "stats" }); } catch {}
    try { advancedSubtitleWorker?.postMessage({ type: "stats" }); } catch {}
  }, 500);

  // Playback report sampler: one stats snapshot per second while playing
  // (the stats panel already requests every 500 ms; recordPlaybackSample
  // throttles to 1 Hz, so skip the extra work when it is open). Most ticks
  // are light: only the demux counters are cached; a full stats RPC every
  // 5 s refreshes them (the 1 s RPC competed with demux reads).
  let playbackStatsTick = 0;
  setInterval(() => {
    if (!isPlaying || statsPanel?.classList.contains("open")) return;
    playbackStatsTick++;
    const full = playbackStatsTick % 5 === 1;
    try { worker.postMessage({ type: "stats", light: !full }); } catch {}
    try { renderWorker.postMessage({ type: "stats" }); } catch {}
    try { advancedSubtitleWorker?.postMessage({ type: "stats" }); } catch {}
    if (settingsPanel?.classList.contains("open")) updateReportUi();
  }, 1000);

  // Controls stay visible while a menu is open, while paused, or while an
  // overlay control has focus. During playback they fade after 5 s without
  // mouse movement and the cursor is hidden with them (PC only).
  function setControlsVisible(on) {
    playerShell?.classList.toggle("controls-visible", on);
    playerStage?.classList.toggle("controls-visible", on);
    if (on) playerStage?.classList.remove("hide-cursor");
    else playerStage?.classList.add("hide-cursor");
  }
  function controlsShouldStay() {
    const el = activeElement();
    // Keyboard focus keeps the controls up; a mouse-clicked button (which is
    // not :focus-visible) must not pin them forever.
    const keyboardFocus = !!el?.closest?.(".player-overlay") &&
      !!el.matches?.(":focus-visible");
    return !!query(".overlay-popover.open") || keyboardFocus;
  }
  function showOverlay() {
    if (!playerShell) return;
    setControlsVisible(true);
    clearTimeout(overlayTimer);
    if (isPlaying && !controlsShouldStay()) {
      overlayTimer = setTimeout(() => {
        if (!controlsShouldStay()) setControlsVisible(false);
      }, 5000);
    }
  }
  function hideOverlaySoon() {
    playerStage?.classList.remove("hide-cursor");
    if (!isPlaying) return;
    clearTimeout(overlayTimer);
    overlayTimer = setTimeout(() => {
      if (!controlsShouldStay()) setControlsVisible(false);
    }, 500);
  }
  let lastPointerType = "mouse";
  playerStage?.addEventListener("pointermove", showOverlay);
  playerStage?.addEventListener("pointerdown", (event) => {
    lastPointerType = event.pointerType || "mouse";
    showOverlay();
  });
  playerStage?.addEventListener("pointerleave", (event) => {
    // A touch tap also emits pointerleave on some mobile browsers; it must
    // not hide the controls after 500 ms. Keep the normal 5 s idle timer.
    if (event.pointerType === "touch" || event.pointerType === "pen") return;
    hideOverlaySoon();
  });
  document.addEventListener("keydown", showOverlay);
  centerPlayButton?.addEventListener("click", () => playStopButton.click());
  tracksButton?.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePanel(tracksPanel, tracksButton);
  });
  settingsButton?.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePanel(settingsPanel, settingsButton);
    updateReportUi();
  });
  statsButton?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleStats();
  });
  function currentVideoIsLandscape() {
    const streams = availableStreams?.video ?? lastInitStreams?.video ?? [];
    const selected = streams.find((s) => s.selected) ?? streams[0];
    const canvas = byId("videoCanvas");
    const w = Number(selected?.width) || Number(canvas?.width) || 0;
    const h = Number(selected?.height) || Number(canvas?.height) || 0;
    return w > 0 && h > 0 && w > h;
  }
  async function syncFullscreenOrientation() {
    if (!document.fullscreenElement) {
      try { screen.orientation?.unlock?.(); } catch {}
      return;
    }
    if (!touchUi || !currentVideoIsLandscape()) {
      try { screen.orientation?.unlock?.(); } catch {}
      return;
    }
    try {
      await screen.orientation?.lock?.("landscape");
    } catch (e) {
      // Safari/iOS and some embedded browsers do not support orientation
      // locking; fullscreen still works in the current orientation.
      console.debug("[ui] orientation lock unavailable:", e?.message ?? e);
    }
  }
  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await playerShell?.requestFullscreen?.();
    } catch (e) {
      console.warn("[ui] fullscreen unavailable:", e?.message ?? e);
    }
  }
  fullscreenButton?.addEventListener("click", toggleFullscreen);
  document.addEventListener("fullscreenchange", () => {
    if (!fullscreenButton) return;
    fullscreenButton.classList.toggle("is-fullscreen", !!document.fullscreenElement);
    fullscreenButton.setAttribute("aria-label", document.fullscreenElement ? "Exit fullscreen" : "Enter fullscreen");
    void syncFullscreenOrientation();
  });
  // --- Document Picture-in-Picture ----------------------------------------
  // The stage (video canvas + subtitle canvas + controls + panels) is moved
  // into a real PiP window. Volume/track controls and ASS/PGS subtitles keep
  // working, there is no captureStream(30) copy, and the PiP window runs at
  // its own refresh rate. Browsers without the API simply hide the button.
  let pipStageParent = null;
  let pipStageNext = null;
  let pipMenuParent = null;
  let pipMenuNext = null;
  // The stats panel has its own, independent Document PiP window. The
  // browser allows only one Document PiP window per page, so the player and
  // stats windows are mutually exclusive.
  let statsPipWindow = null;
  let statsPipParent = null;
  let statsPipNext = null;
  const pipPlaceholder = byId("pipPlaceholder");

  function pipSupported() {
    return typeof window.documentPictureInPicture?.requestWindow === "function";
  }

  function copyStylesToPip(win) {
    const head = win.document.head;
    const meta = win.document.createElement("meta");
    meta.charset = "utf-8";
    head.appendChild(meta);
    const base = win.document.createElement("base");
    base.href = location.href;
    head.appendChild(base);
    const extra = win.document.createElement("style");
    extra.textContent = `
      html, body { margin:0; padding:0; width:100%; height:100%; overflow:hidden; background:#000; }
      .player-stage.pip-standalone { width:100vw; height:100vh; aspect-ratio:auto; border:0; border-radius:0; }
    `;
    head.appendChild(extra);
    for (const sheet of document.styleSheets) {
      try {
        const rules = sheet.cssRules;
        if (!rules) continue;
        const style = win.document.createElement("style");
        style.textContent = Array.from(rules, (r) => r.cssText).join("\n");
        head.appendChild(style);
      } catch {}
    }
  }

  function moveStageToPip(win) {
    pipStageParent = playerStage.parentNode;
    pipStageNext = playerStage.nextSibling;
    playerStage.classList.add("pip-standalone");
    playerStage.classList.toggle("is-playing", isPlaying);
    playerStage.classList.toggle(
      "controls-visible",
      !!playerShell?.classList.contains("controls-visible"),
    );
    playerStage.classList.toggle(
      "show-track-tech",
      !!playerShell?.classList.contains("show-track-tech"),
    );
    win.document.body.appendChild(playerStage);
    if (contextMenu) {
      pipMenuParent = contextMenu.parentNode;
      pipMenuNext = contextMenu.nextSibling;
      win.document.body.appendChild(contextMenu);
    }
    pipPlaceholder?.classList.add("show");
  }

  function moveStageFromPip() {
    playerStage.classList.remove("pip-standalone");
    if (pipStageParent) {
      if (pipStageNext && pipStageNext.parentNode === pipStageParent) {
        pipStageParent.insertBefore(playerStage, pipStageNext);
      } else {
        pipStageParent.appendChild(playerStage);
      }
    }
    if (contextMenu && pipMenuParent) {
      if (pipMenuNext && pipMenuNext.parentNode === pipMenuParent) {
        pipMenuParent.insertBefore(contextMenu, pipMenuNext);
      } else {
        pipMenuParent.appendChild(contextMenu);
      }
    }
    pipPlaceholder?.classList.remove("show");
    pipStageParent = null;
    pipStageNext = null;
    pipMenuParent = null;
    pipMenuNext = null;
  }

  function restoreStatsFromPip() {
    statsPanel?.classList.remove("stats-pip");
    if (statsPanel && statsPipParent) {
      if (statsPipNext && statsPipNext.parentNode === statsPipParent) {
        statsPipParent.insertBefore(statsPanel, statsPipNext);
      } else {
        statsPipParent.appendChild(statsPanel);
      }
    }
    statsPipParent = null;
    statsPipNext = null;
    // The panel lives inside .player-overlay: if it returns while the
    // controls are hidden, reveal them so the pinned panel is visible.
    if (statsPanel?.classList.contains("open")) showOverlay();
  }

  function updateStatsPipUi(active) {
    statsPip?.classList.toggle("is-pip", active);
    statsPip?.setAttribute(
      "aria-label",
      active ? "Exit stats picture in picture" : "Stats picture in picture",
    );
  }

  async function toggleStatsPiP() {
    if (!pipSupported() || !statsPanel) return;
    try {
      const existing = documentPictureInPicture.window;
      if (existing) {
        // Only the stats window belongs here; a player PiP means the stats
        // panel is already in the player window.
        if (existing === statsPipWindow) existing.close();
        return;
      }
      toggleStats(true);
      const rect = statsPanel.getBoundingClientRect();
      const width = Math.max(320, Math.round(rect.width || 420));
      const height = Math.max(240, Math.round(rect.height || 480));
      const win = await documentPictureInPicture.requestWindow({
        width,
        height,
        disallowReturnToOpener: false,
      });
      statsPipWindow = win;
      copyStylesToPip(win);
      const extra = win.document.createElement("style");
      extra.textContent = `
        html, body { background:#0f1117; }
        .stats-panel.stats-pip {
          position: fixed; inset: 0;
          width: 100%; height: 100%; max-height: none;
          border: 0; border-radius: 0; display: flex;
        }
      `;
      win.document.head.appendChild(extra);
      statsPipParent = statsPanel.parentNode;
      statsPipNext = statsPanel.nextSibling;
      statsPanel.classList.add("stats-pip");
      win.document.body.appendChild(statsPanel);
      updateStatsPipUi(true);
      win.addEventListener("pagehide", () => {
        restoreStatsFromPip();
        statsPipWindow = null;
        updateStatsPipUi(false);
      });
    } catch (e) {
      console.warn("[ui] stats picture-in-picture unavailable:", e?.message ?? e);
    }
  }

  function updatePipUi(active) {
    pipButton?.classList.toggle("is-pip", active);
    pipButton?.setAttribute("aria-label", active ? "Exit picture in picture" : "Picture in picture");
    // A player PiP already contains the stats panel, and only one Document
    // PiP window is allowed: hide the stats-only button while it is active.
    if (statsPip) statsPip.hidden = active || !pipSupported();
  }

  async function togglePiP() {
    if (!pipSupported()) return;
    try {
      const existing = documentPictureInPicture.window;
      if (existing && existing === pipWindow) { existing.close(); return; }
      if (existing) {
        // Close a stats-only window before claiming the single PiP slot.
        existing.close();
        await new Promise((r) => setTimeout(r, 60));
      }
      const rect = playerStage.getBoundingClientRect();
      const width = Math.max(320, Math.round(rect.width || 960));
      const height = Math.max(180, Math.round(rect.height || (width * 9) / 16));
      const win = await documentPictureInPicture.requestWindow({
        width,
        height,
        disallowReturnToOpener: false,
      });
      pipWindow = win;
      copyStylesToPip(win);
      moveStageToPip(win);
      // The PiP document is a separate event target: mirror the shortcuts.
      win.document.addEventListener("keydown", showOverlay);
      win.document.addEventListener("keydown", onGlobalKeydown);
      win.document.addEventListener("click", onDocumentClick);
      win.document.addEventListener("keydown", (e) => {
        if (e.key === "Shift") setTrackTech(true);
      });
      win.document.addEventListener("keyup", (e) => {
        if (e.key === "Shift") setTrackTech(false);
      });
      win.addEventListener("pagehide", () => {
        moveStageFromPip();
        pipWindow = null;
        updatePipUi(false);
      });
      updatePipUi(true);
    } catch (e) {
      console.warn("[ui] document picture-in-picture unavailable:", e?.message ?? e);
    }
  }
  if (pipButton && pipSupported()) pipButton.hidden = false;
  if (statsPip && pipSupported()) statsPip.hidden = false;
  pipButton?.addEventListener("click", togglePiP);

  // Single click toggles playback, double-click fullscreen. Do nothing when
  // the click is on player chrome or while a menu is open.
  let videoClickTimer = null;
  const isPlayerChrome = (target) =>
    !!target?.closest?.(".overlay-controls, .overlay-popover, .center-play, .notice");
  playerStage?.addEventListener("click", (e) => {
    if (isPlayerChrome(e.target)) return;
    if (query(".overlay-popover.open")) return;
    // Touch/pen: a tap only reveals the controls. Play/pause stays on the
    // explicit button so a tap on the video never surprises the user.
    if (lastPointerType === "touch" || lastPointerType === "pen") return;
    if (videoClickTimer) {
      clearTimeout(videoClickTimer);
      videoClickTimer = null;
      return;
    }
    videoClickTimer = setTimeout(() => {
      videoClickTimer = null;
      playStopButton.click();
    }, 220);
  });
  playerStage?.addEventListener("dblclick", (e) => {
    if (isPlayerChrome(e.target)) return;
    if (query(".overlay-popover.open")) return;
    // Double-tap is reserved for now (no seek/fullscreen surprise).
    if (lastPointerType === "touch" || lastPointerType === "pen") return;
    clearTimeout(videoClickTimer);
    videoClickTimer = null;
    toggleFullscreen();
  });
  byId("volumeControl")?.addEventListener("wheel", (e) => {
    e.preventDefault();
    const input = e.currentTarget;
    const delta = e.deltaY > 0 ? -0.05 : 0.05;
    input.value = String(Math.min(1, Math.max(0, Number(input.value) + delta)));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    showOverlay();
  }, { passive: false });

  // --- track metadata / labels --------------------------------------------
  const LANG_1 = {
    eng: "en", en: "en", fra: "fr", fre: "fr", fr: "fr",
    jpn: "ja", ja: "ja", spa: "es", es: "es", deu: "de", ger: "de", de: "de",
    ita: "it", it: "it", por: "pt", pt: "pt", rus: "ru", ru: "ru",
    zho: "zh", chi: "zh", zh: "zh", kor: "ko", ko: "ko", ara: "ar", ar: "ar",
    nld: "nl", dut: "nl", nl: "nl", pol: "pl", pl: "pl", swe: "sv", sv: "sv",
    tur: "tr", tr: "tr", hin: "hi", hi: "hi", und: "und",
  };
  const LANG_FLAG = {
    en: "gb", fr: "fr", ja: "jp", es: "es", de: "de", it: "it",
    pt: "pt", ru: "ru", zh: "cn", ko: "kr", ar: "sa", nl: "nl",
    pl: "pl", sv: "se", tr: "tr", hi: "in",
  };
  const CODEC_LABEL = {
    ac3: "Dolby Digital", eac3: "Dolby Digital Plus", truehd: "Dolby TrueHD",
    dts: "DTS", aac: "AAC", opus: "Opus", flac: "FLAC", mp3: "MP3",
    pcm_s16le: "PCM", pcm_s24le: "PCM", pcm_s32le: "PCM", pcm_f32le: "PCM",
    h264: "H.264", hevc: "HEVC", av1: "AV1", vp9: "VP9", vp8: "VP8",
    subrip: "SubRip", ass: "ASS", ssa: "SSA", webvtt: "WebVTT",
    hdmv_pgs_subtitle: "PGS", dvd_subtitle: "VobSub",
  };
  function langOne(lang) { return LANG_1[String(lang ?? "").toLowerCase()] ?? null; }
  function langName(lang) {
    const one = langOne(lang);
    if (!one) return "";
    try {
      return new Intl.DisplayNames(["en"], { type: "language" }).of(one) || one;
    } catch { return one; }
  }
  function codecLabel(codec) {
    const c = String(codec ?? "").toLowerCase();
    return CODEC_LABEL[c] ?? (c ? c.toUpperCase() : "");
  }
  function channelLayout(ch) {
    const n = Number(ch || 0);
    return n === 1 ? "Mono" : n === 2 ? "Stereo" : n === 6 ? "5.1 surround" : n === 8 ? "7.1 surround" : `${n}ch`;
  }
  function qualityLabel(w, h) {
    const width = Number(w || 0), height = Number(h || 0);
    if (!width || !height) return "Video";
    const base =
      width >= 3800 || height >= 2160 ? "4K" :
      width >= 2500 || height >= 1440 ? "1440p" :
      width >= 1900 || height >= 1080 ? "1080p" :
      width >= 1200 || height >= 720 ? "720p" :
      width >= 850 || height >= 480 ? "480p" :
      width >= 640 || height >= 360 ? "360p" :
      `${width}×${height}`;
    const ratio = width / height;
    if (ratio > 2.05) return `${base} ultrawide`;
    if (Math.abs(ratio - 16 / 10) < 0.03) return `${base} 16/10`;
    if (ratio < 1.45) return `${base} 4/3`;
    return base;
  }
  function subtitleType(title) {
    const t = String(title ?? "").toLowerCase();
    if (/sign|song/.test(t)) return "Signs & Songs";
    if (/forced/.test(t)) return "Forced";
    if (/sdh|hearing/.test(t)) return "SDH";
    if (/full/.test(t)) return "Full";
    if (/comment/.test(t)) return "Commentary";
    return "";
  }
  function fmtBitrate(b) {
    const n = Number(b || 0);
    if (!n) return "";
    return n >= 1e6 ? `${(n / 1e6).toFixed(1)} Mb/s` : `${Math.round(n / 1e3)} kb/s`;
  }
  function flagEl(lang) {
    const one = langOne(lang);
    const code = one && LANG_FLAG[one];
    if (!code) {
      const fallback = document.createElement("span");
      fallback.className = "track-flag-fallback";
      fallback.textContent = (one || "?").slice(0, 2).toUpperCase();
      return fallback;
    }
    const img = document.createElement("img");
    img.className = "track-flag";
    img.src = `./flags/${code}.svg`;
    img.alt = "";
    img.loading = "lazy";
    return img;
  }
  function makeTrackRow({ index, title, sub, tech, lang, checked, onPick }) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `track-row${checked ? " selected" : ""}`;
    row.setAttribute("role", "radio");
    row.setAttribute("aria-checked", checked ? "true" : "false");
    if (lang) row.appendChild(flagEl(lang));
    const main = document.createElement("span");
    main.className = "track-main";
    const name = document.createElement("span");
    name.className = "track-name";
    name.textContent = title;
    main.appendChild(name);
    if (sub) {
      const subEl = document.createElement("span");
      subEl.className = "track-sub";
      subEl.textContent = sub;
      main.appendChild(subEl);
    }
    if (tech) {
      const techEl = document.createElement("span");
      techEl.className = "track-tech";
      techEl.textContent = tech;
      main.appendChild(techEl);
      row.title = tech;
    }
    row.appendChild(main);
    const check = document.createElement("span");
    check.className = "track-check";
    row.appendChild(check);
    row.addEventListener("click", onPick);
    return row;
  }
  function renderTrackList(containerId, selectId, streams, kind) {
    const container = byId(containerId);
    const select = byId(selectId);
    if (!container || !select || !availableStreams) return;
    if (!select._avRowSync) {
      select.addEventListener("change", renderAllTracks);
      select._avRowSync = true;
    }
    container.innerHTML = "";
    const current = select.value;
    if (kind === "subtitle") {
      container.appendChild(makeTrackRow({
        index: -1,
        title: "Off",
        sub: "Hide subtitles",
        checked: current === "-1",
        onPick: () => {
          select.value = "-1";
          select.dispatchEvent(new Event("change", { bubbles: true }));
        },
      }));
    }
    for (const stream of streams) {
      let title = "";
      let sub = "";
      let tech = "";
      let lang = stream.language ?? stream.metadata?.language ?? null;
      const titleMeta = stream.title ?? stream.metadata?.title ?? "";
      if (kind === "video") {
        title = qualityLabel(stream.width, stream.height);
        sub = titleMeta || codecLabel(stream.codec);
        tech = `${stream.width}×${stream.height} · ${codecLabel(stream.codec)}${stream.bitRate ? ` · ${fmtBitrate(stream.bitRate)}` : ""}`;
        lang = null;
      } else if (kind === "audio") {
        const layout = channelLayout(stream.channelCount);
        const codec = codecLabel(stream.codec);
        title = `${codec}${layout ? ` · ${layout}` : ""}`;
        sub = [langName(lang), titleMeta].filter(Boolean).join(" · ");
        tech = `${codec} · ${stream.channelCount || "?"}ch · ${stream.sampleRate ? `${(stream.sampleRate / 1000).toFixed(1)} kHz` : "?"}${stream.bitRate ? ` · ${fmtBitrate(stream.bitRate)}` : ""}`;
      } else if (kind === "subtitle") {
        const type = subtitleType(titleMeta);
        const langLabel = langName(lang);
        title = titleMeta || langLabel || `Subtitle ${stream.index}`;
        sub = [langLabel, type].filter(Boolean).join(" · ");
        tech = `${codecLabel(stream.codec)}${type ? ` · ${type}` : ""}`;
      }
      container.appendChild(makeTrackRow({
        index: stream.index,
        title,
        sub,
        tech,
        lang,
        checked: current === String(stream.index),
        onPick: () => {
          select.value = String(stream.index);
          select.dispatchEvent(new Event("change", { bubbles: true }));
        },
      }));
    }
  }
  const preloadedFlags = new Set();
  function preloadFlag(lang) {
    const one = langOne(lang);
    const code = one && LANG_FLAG[one];
    if (!code || preloadedFlags.has(code)) return;
    preloadedFlags.add(code);
    const img = new Image();
    img.decoding = "async";
    img.src = `./flags/${code}.svg`;
  }
  function preloadTrackFlags() {
    if (!availableStreams) return;
    for (const group of ["video", "audio", "subtitle"]) {
      for (const stream of availableStreams[group] ?? []) {
        preloadFlag(stream.language ?? stream.metadata?.language);
      }
    }
  }
  function renderAllTracks() {
    if (!availableStreams) return;
    preloadTrackFlags();
    renderTrackList("videoTracks", "videoStream", availableStreams.video, "video");
    renderTrackList("audioTracks", "audioStream", availableStreams.audio, "audio");
    renderTrackList("subtitleTracks", "subtitleStream", availableStreams.subtitle, "subtitle");
  }
  function chapterAt(time) {
    let found = null;
    for (const c of chapters) {
      if (c.start <= time && (!found || c.start > found.start)) found = c;
    }
    return found;
  }
  function renderChapters() {
    const markers = byId("chapterMarkers");
    if (!markers) return;
    markers.innerHTML = "";
    if (!totalTime) return;
    for (const c of chapters) {
      if (!(c.start > 0.5) || c.start >= totalTime - 0.5) continue;
      const mark = document.createElement("div");
      mark.className = "chapter-marker";
      mark.style.left = `${(c.start / totalTime) * 100}%`;
      if (c.title) mark.title = c.title;
      markers.appendChild(mark);
    }
  }
  const progressBarEl = byId("progressBar");
  const timeTooltip = byId("timeTooltip");
  progressBarEl?.addEventListener("pointermove", (e) => {
    if (!totalTime || !timeTooltip) return;
    const rect = progressBarEl.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const t = ratio * totalTime;
    timeTooltip.textContent = formatTime(t);
    const ch = chapterAt(t);
    if (ch?.title) {
      const span = document.createElement("span");
      span.className = "chapter";
      span.textContent = ` · ${ch.title}`;
      timeTooltip.appendChild(span);
    }
    timeTooltip.style.left = `${ratio * 100}%`;
    timeTooltip.classList.add("show");
    updateStoryboardPreview(t, ratio);
  });
  progressBarEl?.addEventListener("pointerleave", () => {
    timeTooltip?.classList.remove("show");
    byId("storyboardThumb")?.classList.remove("show");
  });

  playerStage?.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    showOverlay();
    if (!contextMenu) return;
    const view = e.target?.ownerDocument?.defaultView ?? window;
    const x = Math.min(e.clientX, view.innerWidth - 220);
    const y = Math.min(e.clientY, view.innerHeight - 180);
    contextMenu.style.left = `${Math.max(8, x)}px`;
    contextMenu.style.top = `${Math.max(8, y)}px`;
    contextMenu.classList.add("open");
  });
  function onDocumentClick(e) {
    if (!e.target.closest?.(".overlay-popover") &&
        !e.target.closest?.("#tracksButton") &&
        !e.target.closest?.("#settingsButton") &&
        !e.target.closest?.("#contextMenu")) {
      closePanels();
    }
    if (!e.target.closest?.("#contextMenu")) contextMenu?.classList.remove("open");
  }
  document.addEventListener("click", onDocumentClick);
  function onGlobalKeydown(e) {
    if (e.key === "Escape") {
      closePanels();
      toggleStats(false);
      contextMenu?.classList.remove("open");
    }
    if (
      e.key.toLowerCase() === "s" && !e.ctrlKey && !e.metaKey && !e.altKey &&
      !/^(INPUT|SELECT|TEXTAREA)$/.test(activeElement()?.tagName ?? "")
    ) {
      e.preventDefault();
      toggleStats();
    }
  }
  document.addEventListener("keydown", onGlobalKeydown);
  const setTrackTech = (on) => {
    playerShell?.classList.toggle("show-track-tech", !!on);
    playerStage?.classList.toggle("show-track-tech", !!on);
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Shift") setTrackTech(true);
  });
  document.addEventListener("keyup", (e) => {
    if (e.key === "Shift") setTrackTech(false);
  });
  window.addEventListener("blur", () => setTrackTech(false));
  // Firefox maps Shift+wheel to horizontal scrolling, which leaves the
  // vertically scrollable tracks panel stuck while Shift reveals details.
  // Translate the gesture to scrollTop ourselves.
  tracksPanel?.addEventListener("wheel", (e) => {
    if (!e.shiftKey) return;
    const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (!delta) return;
    e.preventDefault();
    tracksPanel.scrollTop += delta;
  }, { passive: false });

  contextMenu?.addEventListener("click", (e) => {
    const action = e.target.closest?.("[data-action]")?.dataset.action;
    if (action === "tracks") togglePanel(tracksPanel, tracksButton);
    if (action === "settings") togglePanel(settingsPanel, settingsButton);
    if (action === "stats") toggleStats();
    contextMenu.classList.remove("open");
    // Otherwise the document click handler closes the panel we just opened.
    e.stopPropagation();
  });

  /////////////////////////
  // Video configuration //
  /////////////////////////
  const offscreenCanvas = document
    .getElementById("videoCanvas")
    .transferControlToOffscreen();

  // Transfer: the canvas goes to the RENDER worker (pixels); the decode worker
  // receives the port to it (transferable frames + clear).
  const wantWasm = new URLSearchParams(location.search).get("nowasm") !== "1";
  // Renderer choice (diagnostic/workaround): ?render=webgl|canvas2d|webgpu
  const renderPref = new URLSearchParams(location.search).get("render") ?? "";
  // Decoder controls (settings panel). Changing a mode reloads the player:
  // the worker opens the decoders during init, so a live switch would leave
  // half-decoded state behind.
  const videoDecoderSelect = byId("videoDecoder");
  const audioDecoderSelect = byId("audioDecoder");
  const hevcThreadsSelect = byId("hevcThreads");
  if (videoDecoderSelect) videoDecoderSelect.value = VIDEO_DECODER_MODE;
  if (audioDecoderSelect) audioDecoderSelect.value = AUDIO_DECODER_MODE;
  if (hevcThreadsSelect) hevcThreadsSelect.value = String(HEVC_THREADS);
  if (nowasm) {
    for (const select of [videoDecoderSelect, audioDecoderSelect]) {
      select?.querySelector('option[value="wasm"]')?.setAttribute("disabled", "");
    }
  }
  const syncHevcThreadsControl = () => {
    if (hevcThreadsSelect) {
      hevcThreadsSelect.disabled = !videoDecoderSelect || videoDecoderSelect.value !== "wasm";
    }
  };
  syncHevcThreadsControl();
  const applyDecoderControls = () => {
    if (nowasm && (videoDecoderSelect?.value === "wasm" || audioDecoderSelect?.value === "wasm")) {
      return;
    }
    try {
      localStorage.setItem("avera.videoDecoder", videoDecoderSelect?.value ?? VIDEO_DECODER_MODE);
      localStorage.setItem("avera.audioDecoder", audioDecoderSelect?.value ?? AUDIO_DECODER_MODE);
      localStorage.setItem("avera.hevcThreads", hevcThreadsSelect?.value ?? String(HEVC_THREADS));
      // Keep the old workaround key in sync for older links/settings.
      localStorage.setItem("forceSW", videoDecoderSelect?.value === "sw" ? "1" : "0");
    } catch {}
    const url = new URL(location.href);
    if (videoDecoderSelect) url.searchParams.set("vdec", videoDecoderSelect.value);
    if (audioDecoderSelect) url.searchParams.set("adec", audioDecoderSelect.value);
    if (hevcThreadsSelect) url.searchParams.set("hevcThreads", hevcThreadsSelect.value);
    url.searchParams.delete("sw");
    url.searchParams.delete("fallback");
    location.href = url.href;
  };
  videoDecoderSelect?.addEventListener("change", () => {
    syncHevcThreadsControl();
    applyDecoderControls();
  });
  audioDecoderSelect?.addEventListener("change", applyDecoderControls);
  hevcThreadsSelect?.addEventListener("change", applyDecoderControls);
  if (forceSW) {
    console.log("[decode] video decoder = WebCodecs SW (manual or Firefox<157 workaround)");
  }
  if (HEVC_THREADS > 0) {
    console.log(`[decode] HEVC WASM threads requested: ${HEVC_THREADS}`);
  }
  renderWorker.postMessage(
    {
      type: "init",
      canvas: offscreenCanvas,
      port: avChannel.port2,
      render: renderPref,
    },
    [offscreenCanvas, avChannel.port2],
  );
  // Render surface = displayed size (CSS × DPR), not the source resolution:
  // a 4K source in a 1080p window must not paint 9 Mpx per frame.
  function sendDisplaySize() {
    // The container is a column flex item (shrink-to-fit): its width
    // follows the canvas, so bounding it by itself is circular. We bound
    // by the usable viewport width.
    const canvasEl = byId("videoCanvas");
    const cssW =
      canvasEl?.clientWidth || document.documentElement.clientWidth || window.innerWidth || 0;
    const dpr = window.devicePixelRatio || 1;
    if (cssW > 0) {
      renderWorker.postMessage({
        type: "displaySize",
        width: Math.round(cssW * dpr),
      });
    }
  }
  sendDisplaySize();
  let resizeTimer = null;
  const onDisplayResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(sendDisplaySize, 150);
  };
  window.addEventListener("resize", onDisplayResize);
  try {
    new ResizeObserver(onDisplayResize).observe(
      byId("videoCanvas"),
    );
  } catch {}
  void loadStoryboardFor(byId("video").value);
  worker.postMessage(
    {
      type: "init",
      video: byId("video").value || null,
      wasm: wantWasm,
      forceSW,
      forceFallback: new URLSearchParams(location.search).get("fallback") === "1",
      hevcThreads: HEVC_THREADS,
      videoDecoderMode: VIDEO_DECODER_MODE,
      audioDecoderMode: AUDIO_DECODER_MODE,
      avOffset: Number(avOffset?.value) || 0,
      sabAvailable: HAS_SAB,
      rawFrames: new URLSearchParams(location.search).get("raw") === "1",
      renderPort: avChannel.port1,
      demuxPort: demuxChannel.port1,
    },
    [avChannel.port1, demuxChannel.port1],
  );

  // Listen for messages from the worker
  worker.onmessage = async function (e) {
    if (e.data.type === "statsReport") {
      window.__avStats = e.data;
      rememberStats(e.data);
      recordStatsSample(e.data);
      if (statsPanel?.classList.contains("open")) renderStatsPanel();
      if (window.__statsResolve) {
        const resolve = window.__statsResolve;
        window.__statsResolve = null;
        resolve(e.data);
      }
      if (DEBUG_STATS) logStatsLine(e.data);
      else console.debug("[av-stats]", JSON.stringify(e.data));
    } else if (e.data.type === "videoDecoderMode") {
      const notice = byId("codecNotice");
      const text = byId("codecNoticeText");
      if (notice && text) {
        const fixButton = byId("codecFixButton");
        if (fixButton) {
          fixButton.style.display = /^(hvc1|hev1)/i.test(e.data.codec || "")
            ? "" : "none";
        }
        if (e.data.mode === "wasm") {
          const rawCodec = e.data.codec || "video";
          const codec = /^(hvc1|hev1)/i.test(rawCodec)
            ? "HEVC"
            : /^avc[13]/i.test(rawCodec)
              ? "H.264"
              : rawCodec.toUpperCase();
          const res = e.data.width && e.data.height
            ? ` (${e.data.width}x${e.data.height})` : "";
          text.textContent =
            `${codec}${res} is decoded in software (WASM) in this browser: ` +
            "playback may be slow, especially above 1080p. " +
            "A browser with hardware decoding support for this codec, or a lower-resolution source, will play smoother.";
          notice.style.display = "flex";
        } else {
          notice.style.display = "none";
        }
      }
    } else if (e.data.type === "videoStallNotice") {
      const notice = byId("codecNotice");
      const text = byId("codecNoticeText");
      if (notice && text) {
        const res = e.data.width && e.data.height
          ? ` (${e.data.width}x${e.data.height})` : "";
        text.textContent =
          `Hardware decoding stalled${res}. Automatic software fallback is ` +
          "disabled for this resolution because it would be slower. Reload, " +
          "update the GPU driver, or force software decoding from the Decoder " +
          "menu if you want to try it.";
        const fixButton = byId("codecFixButton");
        if (fixButton) fixButton.style.display = "none";
        notice.style.display = "flex";
      }
    } else if (e.data.type === "videoStatus") {
      // Update animation state
      isPlaying = e.data.isPlaying;
      mediaClockStartSeconds = getMediaTime();
      mediaClockStartTime = performance.now() + performance.timeOrigin;
      updatePlayStopButton();
      if (isPlaying) {
        if (audioContext) await startAudio();
        sendMediaTimeUpdates(true);
      } else {
        if (audioContext) await stopAudio();
        sendMediaTimeUpdates(false);
      }
    } else if (e.data.type === "audioConfig") {
      await initializeAudio(
        e.data.channelCount,
        e.data.sampleRate,
        e.data.sharedArrayBuffer,
      );
      // New source (context potentially recreated above): restart
      // from 0 on THIS context. Track switch while paused: do not touch
      // (no pendingSourceReset, the worker's offsetMediaTime re-anchors).
      if (pendingSourceReset && !isPlaying) {
        rebaseAudioClockToZero();
        pendingSourceReset = false;
      }
      // Track change during playback: the new node must be
      // connected/started (the normal path goes through videoStatus, absent here).
      if (isPlaying) await startAudio();
    } else if (e.data.type === "initFinished") {
      byId("buffering").style.display = "none";
      byId("playStopButton").disabled = false;
      startStatsTimer();
      lastInitStreams = e.data.availableStreams ?? null;
      lastMediaInfo = e.data.mediaInfo ?? null;
      lastContainerMetadata = e.data.metadata ?? null;
      lastChapters = e.data.chapters ?? [];
      resetPlaybackReport();
      totalTime = e.data.duration;
      updateMediaSessionMetadata();
      updateMediaSessionPosition();
      byId("progressBar")?.setAttribute("aria-valuemax", totalTime.toFixed(1));
      chapters = e.data.chapters ?? [];
      mediaClockStartSeconds = 0;
      mediaClockStartTime = performance.now() + performance.timeOrigin;
      // Source without an audio track: no audioConfig will come, rebase here.
      // With audio: rebase waits for audioConfig (final context).
      if (pendingSourceReset && !isPlaying && e.data.availableStreams.audio.length === 0) {
        rebaseAudioClockToZero();
        pendingSourceReset = false;
      }
      byId("duration").textContent = formatTime(
        e.data.duration,
      );
      var videoStream = byId("videoStream");
      videoStream.innerHTML = "";
      videoStream.onchange = function () {
        changeStream("video", this.value);
      };
      var hasVideo = e.data.availableStreams.video.length > 0;
      e.data.availableStreams.video.forEach((stream) => {
        var option = document.createElement("option");
        option.value = stream.index;
        option.text = `Video Stream ${stream.index} - ${stream.codec} - ${stream.width}x${stream.height}`;
        option.selected = stream.selected;
        videoStream.appendChild(option);
      });
      byId("noVideoOverlay").style.display = hasVideo ? "none" : "flex";
      availableStreams = e.data.availableStreams;
      var audioStream = byId("audioStream");
      audioStream.innerHTML = "";
      audioStream.onchange = (event) => {
        changeStream("audio", event.target.value);
      };
      if (e.data.audioDisabled || !HAS_SAB) {
        audioStream.disabled = true;
        const opt = document.createElement("option");
        opt.value = -1;
        opt.text = "Audio disabled (audio unavailable)";
        opt.selected = true;
        audioStream.appendChild(opt);
        const audioNotice = byId("audioNotice");
        const audioText = byId("audioNoticeText");
        if (audioNotice && audioText) {
          audioText.textContent = HAS_SAB
            ? "Audio unavailable — video only (codec/decoder unsupported in this browser)."
            : "Audio unavailable — video only: SharedArrayBuffer is not available in this browser.";
          audioNotice.style.display = "flex";
        }
      } else {
        audioStream.disabled = false;
        e.data.availableStreams.audio.forEach((stream) => {
          var option = document.createElement("option");
          option.value = stream.index;
          option.text = `Audio Stream ${stream.index} - ${stream.codec} - ${stream.channelCount}ch ${stream.sampleRate}Hz`;
          option.selected = stream.selected;
          audioStream.appendChild(option);
        });
      }
      var subtitleStream = byId("subtitleStream");
      subtitleStream.innerHTML = "";
      subtitleStream.onchange = (event) => {
        const idx = parseInt(event.target.value);
        const stream = availableStreams?.subtitle?.find((s) => s.index === idx);
        const codec = String(stream?.codec ?? "").toLowerCase();
        const bitmap = /pgs|vobsub|dvd_subtitle|dvdsub/.test(codec);
        const notice = byId("subtitleNotice");
        const text = byId("subtitleNoticeText");
        if (notice && text) {
          if (bitmap) {
            text.textContent =
              `Bitmap subtitles (${codec || "PGS/VobSub"}) are detected but not rendered yet. ` +
              "Text tracks (SRT/ASS/WebVTT) work today; bitmap rendering is tracked separately.";
            notice.style.display = "flex";
          } else {
            notice.style.display = "none";
          }
        }
        subtitleCues = [];
        updateSubtitleOverlay(getMediaTime());
        worker.postMessage({
          type: "subtitle",
          index: idx,
        });
      };
      var offOption = document.createElement("option");
      offOption.value = -1;
      offOption.text = "Subtitles: Off";
      offOption.selected = true;
      subtitleStream.appendChild(offOption);
      e.data.availableStreams.subtitle.forEach((stream) => {
        var option = document.createElement("option");
        option.value = stream.index;
        option.text = `Subtitle Stream ${stream.index} - ${stream.codec}`;
        subtitleStream.appendChild(option);
      });
      subtitleCues = [];
      updateSubtitleOverlay(getMediaTime());
      renderAllTracks();
      renderChapters();
      void syncFullscreenOrientation();
    } else if (e.data.type === "subtitleMode") {
      setAdvancedSubtitle(e.data.mode, e.data);
      updateSubtitleOverlay(getMediaTime());
    } else if (e.data.type === "subtitleSeek") {
      resetSubtitleForSeek(
        Number.isFinite(e.data.time) ? e.data.time : null,
      );
    } else if (e.data.type === "subtitleChunks") {
      forwardSubtitleChunks(e.data.chunks);
    } else if (e.data.type === "subtitleCues") {
      if (advancedSubtitleMode !== "text") return;
      subtitleCues = e.data.cues ?? [];
      subtitleCues.sort((a, b) => a.startNs - b.startNs);
      updateSubtitleOverlay(getMediaTime());
    } else if (e.data.type === "subtitleCuesProgress") {
      mergeSubtitleCues(e.data.cues ?? []);
      updateSubtitleOverlay(getMediaTime());
    } else if (e.data.type == "buffering") {
      byId("buffering").style.display = e.data.buffering
        ? "block"
        : "none";
      if (e.data.buffering) {
        if (audioContext) await stopAudio();
        sendMediaTimeUpdates(false);
      } else if (isPlaying) {
        if (audioContext) await startAudio();
        sendMediaTimeUpdates(true);
      }
    } else if (e.data.type == "offsetMediaTime") {
      // to offset the time from webaudio after a seek
        if (audioContext) {
        lastOffsetMediaTime = e.data.mediaTime - audioContext.currentTime;
      }
      mediaClockStartSeconds = e.data.mediaTime;
      mediaClockStartTime = performance.now() + performance.timeOrigin;
      timelinePreviewUntil = 0;
      if (isPlaying) await startAudio();
    } else if (e.data.type === "avDrift") {
      // Diagnostic only: we NO LONGER re-anchor the clock on drift (the
      // "+" loop ran time hot: video lag → jump forward → more lag).
      // Lag is purged by drops (presentation), never by a clock jump.
      if (Math.abs(e.data.driftMs) > 500) {
        console.warn(`[av] sustained drift ${Math.round(e.data.driftMs)}ms (recovered by dropping frames)`);
      }
    } else if (e.data.type === "audioUnavailable") {
      const notice = byId("audioNotice");
      const text = byId("audioNoticeText");
      if (notice && text) {
        text.textContent = "Audio unavailable — video only: " + String(e.data.message ?? "audio decoder unavailable");
        notice.style.display = "flex";
      }
      const audioStream = byId("audioStream");
      if (audioStream) {
        audioStream.disabled = true;
        audioStream.innerHTML = '<option value="-1" selected>Audio disabled (audio unavailable)</option>';
      }
    } else if (e.data.type === "error") {
      const msg = String(e.data.message ?? "unknown error");
      window.__averaErrors = window.__averaErrors || [];
      window.__averaErrors.push("worker: " + msg);
      console.error("[worker] fatal:", msg);
      const notice = byId("codecNotice");
      const text = byId("codecNoticeText");
      if (notice && text) {
        text.textContent = "Playback failed: " + msg;
        notice.style.display = "flex";
      }
      byId("buffering").style.display = "none";
      const playBtn = byId("playStopButton");
      if (playBtn) playBtn.disabled = true;
    } else if (e.data.type === "workerLagReport") {
      // Merge the decoder-loop frame stats into the render stats snapshot so
      // the stats panel and the playback report see FPS/frame time.
      window.__renderStats = { ...(window.__renderStats ?? {}), ...e.data };
      const fpsCounter = byId("fpsCounter");
      const frameTimeCounter = byId("frameTimeCounter");
      const lagCounter = byId("lagCounter");
      const lagStatus = byId("lagStatus");
      if (fpsCounter) fpsCounter.textContent = e.data.fps;
      if (frameTimeCounter) frameTimeCounter.textContent = e.data.avgFrameTime;
      if (lagCounter) lagCounter.textContent = e.data.totalLagEvents;
      if (lagStatus) {
        const isLagging = e.data.lastFrameTime > 50;
        lagStatus.textContent = isLagging
          ? `Lag detected: ${Math.round(e.data.lastFrameTime)}ms`
          : "Running...";
        lagStatus.className = isLagging ? "lag-high" : "lag-normal";
      }
      if (fpsCounter) {
        fpsCounter.className = e.data.fps < 30
          ? "lag-high" : e.data.fps < 50
            ? "lag-medium" : "lag-normal";
      }
    }
  };

  function changeStream(type, index) {
    if (type === "audio") {
      const idx = parseInt(index);
      const targetStream = availableStreams?.audio?.find(s => s.index === idx);
      if (targetStream) {
        if (audioContext && audioContext.sampleRate !== targetStream.sampleRate) {
          console.log(`[audio] closing ${audioContext.sampleRate}Hz → pre-create ${targetStream.sampleRate}Hz`);
          audioContext.close();
          audioContext = tryCreateAudioContext(targetStream.sampleRate);
        } else if (!audioContext) {
          audioContext = tryCreateAudioContext(targetStream.sampleRate);
        }
      }
    }
    worker.postMessage({
      type: "changeStream",
      streamType: type,
      index: parseInt(index),
    });
  }

  function tryCreateAudioContext(sampleRate) {
    try {
      console.log(`[audio] new AudioContext(${sampleRate}Hz) — from changeStream`);
      const ctx = new AudioContext({ sampleRate, latencyHint: "playback" });
      if (!isPlaying) {
        console.log(`[audio] suspend (initial state: ${ctx.state})`);
        ctx.suspend();
      }
      return ctx;
    } catch (e) {
      console.warn(`[audio] Failed to create AudioContext at ${sampleRate} Hz: ${e}. Using default.`);
      const ctx = new AudioContext({ latencyHint: "playback" });
      if (!isPlaying) {
        console.log(`[audio] suspend fallback (initial state: ${ctx.state})`);
        ctx.suspend();
      }
      return ctx;
    }
  }
  /////////////////////////
  // Audio configuration //
  /////////////////////////
  document
    .getElementById("volumeControl")
    .addEventListener("input", (event) => {
      setVolumeLevel(parseFloat(event.target.value));
    });
  document
    .getElementById("muteButton")
    ?.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleMute();
      showOverlay();
    });

  function subtitleClock() {
    const us = window.__lastFramePtsUs;
    return Number.isFinite(us) ? us / 1e6 : getMediaTime();
  }

  function getMediaTime() {
    // Audio clock only if the context is REALLY running: without audio
    // output (headless), autoplay blocked or context suspended, currentTime
    // stays frozen at 0 and would freeze the whole player. Fallback: wall clock.
    if (!audioContext || audioContext.state !== "running") {
      if (!isPlaying) return mediaClockStartSeconds;
      return mediaClockStartSeconds +
        (performance.now() + performance.timeOrigin - mediaClockStartTime) / 1000;
    }
    let outputLatency = audioContext.outputLatency
      ? audioContext.outputLatency
      : 0;
    let totalOutputLatency = outputLatency + audioContext.baseLatency;

    let mediaTimeSecs = audioContext.currentTime - totalOutputLatency;
    mediaTimeSecs += lastOffsetMediaTime;
    if (mediaTimeSecs < 0) {
      mediaTimeSecs = 0;
    }
    return mediaTimeSecs;
  }

  // --- Media Session + Screen Wake Lock -----------------------------------
  // Media Session exposes the player to OS media keys, lock screens,
  // notifications and hardware buttons. Everything is feature-detected and
  // never changes playback timing.
  function sourceTitleFromUrl(url) {
    try {
      const u = new URL(url, location.href);
      const base = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
      return base.replace(/\.[a-z0-9]{2,5}$/i, "") || "";
    } catch {
      return "";
    }
  }
  function updateMediaSessionMetadata() {
    if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
    const meta = lastContainerMetadata && typeof lastContainerMetadata === "object"
      ? lastContainerMetadata : {};
    const title = String(
      meta.title || currentSourceLabel || sourceTitleFromUrl(lastMediaInfo?.url) || "AVera Player",
    );
    const artist = String(meta.artist || "AVera Player");
    const album = String(meta.album || "AVera Player");
    const artwork = [{
      src: new URL("./media-session-artwork.png", location.href).href,
      sizes: "512x512",
      type: "image/png",
    }];
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title, artist, album, artwork });
    } catch (e) {
      console.debug("[media-session] metadata unavailable:", e?.message ?? e);
    }
  }
  function updateMediaSessionPlaybackState() {
    if (!navigator.mediaSession) return;
    try {
      navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";
    } catch {}
  }
  function updateMediaSessionPosition(positionOverride = null) {
    if (!navigator.mediaSession?.setPositionState) return;
    const duration = Number(totalTime);
    if (!(duration > 0) || !Number.isFinite(duration)) return;
    let position = positionOverride == null ? Number(getMediaTime()) : Number(positionOverride);
    if (!Number.isFinite(position)) return;
    position = Math.min(duration, Math.max(0, position));
    try {
      navigator.mediaSession.setPositionState({ duration, playbackRate: 1, position });
    } catch {}
  }
  function seekByMediaSession(deltaSeconds) {
    if (!(totalTime > 0)) return;
    const target = Math.min(totalTime, Math.max(0, getMediaTime() + deltaSeconds));
    seekTimeline(target, target / totalTime);
    updateMediaSessionPosition(target);
  }
  function setupMediaSession() {
    if (!("mediaSession" in navigator)) return;
    const handlers = {
      play: () => {
        if (!isPlaying && !playStopButton.disabled) void toggleVideo();
      },
      pause: () => {
        if (isPlaying) void toggleVideo();
      },
      stop: () => {
        if (isPlaying) void toggleVideo();
      },
      seekbackward: (details) => {
        seekByMediaSession(-(Number(details?.seekOffset) || 10));
      },
      seekforward: (details) => {
        seekByMediaSession(Number(details?.seekOffset) || 10);
      },
    };
    // seekto is absolute, not relative.
    handlers.seekto = (details) => {
      if (!Number.isFinite(details?.seekTime) || !(totalTime > 0)) return;
      const target = Math.min(totalTime, Math.max(0, details.seekTime));
      seekTimeline(target, target / totalTime);
      updateMediaSessionPosition(target);
    };
    for (const [action, handler] of Object.entries(handlers)) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {}
    }
    updateMediaSessionMetadata();
    updateMediaSessionPlaybackState();
    updateMediaSessionPosition();
    setInterval(() => {
      if (isPlaying) updateMediaSessionPosition();
    }, 1000);
  }

  async function acquireWakeLock() {
    if (!("wakeLock" in navigator) || !isPlaying || document.visibilityState !== "visible") return;
    if (wakeLockSentinel) return;
    if (wakeLockPending) return wakeLockPending;
    wakeLockPending = (async () => {
      try {
        const sentinel = await navigator.wakeLock.request("screen");
        if (!isPlaying) {
          try { await sentinel.release(); } catch {}
          return;
        }
        wakeLockSentinel = sentinel;
        sentinel.addEventListener?.("release", () => {
          if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
        });
      } catch (e) {
        if (!wakeLockWarned) {
          wakeLockWarned = true;
          console.info("[wake-lock] unavailable:", e?.message ?? e);
        }
      } finally {
        wakeLockPending = null;
      }
    })();
    return wakeLockPending;
  }
  async function releaseWakeLock() {
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    if (!sentinel) return;
    try { await sentinel.release(); } catch {}
  }
  function setupWakeLock() {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        if (isPlaying) void acquireWakeLock();
      } else {
        void releaseWakeLock();
      }
    });
    window.addEventListener("pagehide", () => { void releaseWakeLock(); });
  }

  setupMediaSession();
  setupWakeLock();

  let mediaTimeUpdateInterval = null;
  let uiRafId = null;
  function sendMediaTimeUpdates(enabled) {
    clearInterval(mediaTimeUpdateInterval);
    mediaTimeUpdateInterval = null;
    if (uiRafId !== null) {
      self.cancelAnimationFrame(uiRafId);
      uiRafId = null;
    }

    if (enabled) {
      const UPDATE_INTERVAL = 200;
      function renderUi() {
        if (isPlaying && totalTime > 0 && performance.now() >= timelinePreviewUntil) {
          var currentTime = getMediaTime();
          byId("progress").style.width =
            `${(currentTime / totalTime) * 100}%`;
          byId("currentTime").textContent =
            formatTime(currentTime);
          updateSubtitleOverlay(subtitleClock());
          if (currentTime >= totalTime) {
            worker.postMessage({
              type: "stop",
              pausedVideoTime: getMediaTime(),
              videoTimeStart: performance.now() + performance.timeOrigin,
            });
            renderWorker.postMessage({ type: "pause" });
          }
        }
      }

      mediaTimeUpdateInterval = setInterval(() => {
        worker.postMessage({
          type: "updateMediaTime",
          pausedVideoTime: getMediaTime(),
          // Date.now(): same epoch clock in the page and the worker
          // (performance.now() is NOT comparable between the two globals).
          videoTimeStart: Date.now(),
        });
        // Also update the UI from the interval: rAF is
        // throttled/suspended when the window is in the background, and
        // the displayed time stayed frozen while playback continued.
        renderUi();
      }, UPDATE_INTERVAL);

      function updateUi() {
        renderUi();
        uiRafId = self.requestAnimationFrame(updateUi);
      }
      updateUi();
    }
  }

});

// Function to wait for samples to be loaded
function waitForSamplesToLoad() {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const checkSamples = () => {
      const videoSelect = byId("video");
      const options = videoSelect.querySelectorAll("option");

      // Check if samples are loaded (more than just the loading option).
      // Safety timeout: the page must never stay stuck (?src=…).
      if (
        options.length > 1 ||
        (options.length === 1 && !options[0].disabled) ||
        Date.now() - t0 > 10000
      ) {
        resolve();
      } else {
        setTimeout(checkSamples, 100);
      }
    };
    checkSamples();
  });
}
