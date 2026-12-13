// tests/e2e/run.mjs — end-to-end tests on real browsers (Chromium + Firefox).
//
// What this verifies (beyond unit tests):
//  1. The media plays (frames actually drawn, no black screen).
//  2. The rate (fps) and drops (player stats + uniqueness of recorded
//     frames).
//  3. Audio: present, non-silent, paced like the media (beeps at
//     1 s / 4 s / 7 s on the sync fixture).
//  4. A/V sync: video flashes vs audio onsets IN the same
//     recording (MediaRecorder canvas+audio) + internal drift (avDrift).
//  5. Seek: playback resumes and frames continue.
//  6. HDR: tone mapping verified numerically (PQ fixture at known levels).
//  7. Subtitles: cue displayed at the expected instant.
//  8. Software decoding (HEVC/WASM): visible frames (past regression: black).
//
// Usage:
//   node tests/e2e/run.mjs [--browser=chromium,firefox] [--outdir=/tmp/e2e]
//                          [--scenario=all|sync|playback|hdr|subs|sw|fallback]
//   (the server must be running: node server.mjs --port 8899)
// Playwright is an optional test tool: path overridable via
// PLAYWRIGHT_CORE (index.mjs file), otherwise standard npm resolution.
const pw = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const { chromium, firefox } = pw;
import { mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const BASE = process.env.E2E_BASE ?? "http://127.0.0.1:8899";
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, "").split("=");
  return [k, v ?? true];
}));
const BROWSERS = String(args.browser ?? "chromium,firefox").split(",");
const SCENARIO = String(args.scenario ?? "all");
const OUT = String(args.outdir ?? "/tmp/opencode/e2e");
const FIX = (n) => `../tests/fixtures/${n}`;
const MEDIA = (n) => `../media/${n}`;

const results = [];
let failures = 0;

function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures++;
  const mark = ok ? "ok  " : "FAIL";
  console.log(`  [${mark}] ${name}${detail ? ` — ${detail}` : ""}`);
}

// Environment without audio output (headless): the sound cannot be validated.
function skip(name, why) {
  results.push({ name, skipped: true, detail: why });
  console.log(`  [skip] ${name} — ${why}`);
}

async function audioAvailable(page) {
  const st = await page.evaluate(() => window.__e2e?.audioState?.() ?? null);
  return !!st && st.state === "running";
}

// ---------------------------------------------------------------- init script
// Injection BEFORE the page scripts: audio tap + capture of worker
// messages (player stats) + neutralization of automatic gestures.
const INIT = `
(() => {
  window.__messages = [];
  const OW = window.Worker;
  window.Worker = function (url, opts) {
    const w = new OW(url, opts);
    try {
      w.addEventListener("message", (e) => {
        const d = e.data;
        if (d && typeof d.type === "string") window.__messages.push(d);
      });
    } catch {}
    return w;
  };
  window.Worker.prototype = OW.prototype;

  // Audio tap: duplicates everything going to destination into a
  // MediaStreamDestination (for E2E recording).
  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest, ...rest) {
    const r = origConnect.call(this, dest, ...rest);
    try {
      const ctx = dest && dest.context;
      if (ctx && dest === ctx.destination) {
        if (!ctx.__tap) {
          ctx.__tap = ctx.createMediaStreamDestination();
          window.__tapDest = ctx.__tap;
        }
        origConnect.call(this, ctx.__tap);
      }
    } catch {}
    return r;
  };
})();
`;

// ---------------------------------------------------------------- helpers
async function launch(name) {
  const common = { headless: true };
  if (name === "chromium") {
    return chromium.launch({
      ...common,
      executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
      args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
    });
  }
  return firefox.launch({ ...common });
}

async function openPlayer(page, src, extra = "") {
  await page.goto(`${BASE}/app/index.html?src=${src}${extra}`, { waitUntil: "load", timeout: 30000 });
  await page.waitForFunction(() => !document.getElementById("playStopButton").disabled, null, { timeout: 30000 });
}

async function play(page) {
  // Default UI volume = 1 %: raise it so the audio tap is audible
  // (otherwise every audio measurement looks silent).
  await page.evaluate(() => {
    const v = document.getElementById("volumeControl");
    v.value = "1";
    v.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.click("#playStopButton");
  await page.waitForFunction(() => document.getElementById("currentTime").textContent !== "Loading...", null, { timeout: 10000 });
  // The audio tap only exists after the gainNode→destination connection.
  await page.waitForFunction(() => !!window.__tapDest?.stream, null, { timeout: 8000 }).catch(() => {});
}

async function startRecording(page, seconds, opts = {}) {
  return page.evaluate(async ({ seconds, switchAt }) => {
    const cap = window.__capture;
    if (!cap) throw new Error("capture mode missing (?capture=1)");
    const v = cap.canvas.captureStream(25);
    const tracks = [...v.getVideoTracks()];
    if (window.__tapDest?.stream) tracks.push(...window.__tapDest.stream.getAudioTracks());
    const stream = new MediaStream(tracks);
    const mimes = ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm"];
    const mimeType = mimes.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
    const rec = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 4_000_000 } : undefined);
    window.__rec = { rec, chunks: [], started: performance.now() };
    rec.ondataavailable = (e) => { if (e.data.size) window.__rec.chunks.push(e.data); };
    rec.start(250);
    if (switchAt != null) {
      setTimeout(() => {
        const sel = document.getElementById("audioStream");
        if (!sel) return;
        const opt = [...sel.options].find((o) => /ac3|eac3/i.test(o.textContent));
        if (!opt) return;
        sel.value = opt.value;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      }, switchAt * 1000);
    }
    await new Promise((r) => setTimeout(r, seconds * 1000));
    await new Promise((resolve) => {
      rec.onstop = resolve;
      rec.stop();
      setTimeout(resolve, 3000);
    });
    const blob = new Blob(window.__rec.chunks, { type: "video/webm" });
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    }
    return { b64: btoa(bin), mime: blob.type, frames: cap.frames ?? 0 };
  }, { seconds, switchAt: opts.switchAt ?? null });
}

function saveRecording(b64, path) {
  return writeFile(path, Buffer.from(b64, "base64"));
}

// Video analysis: 32x18 gray frames → means + hash (uniqueness/drops).
function analyzeVideo(webm) {
  // Canvas recording is VFR: timestamps come from ffprobe
  // (no index/25, which would skew all time measurements).
  let pts = [];
  try {
    const j = JSON.parse(execFileSync("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "frame=pts_time", "-of", "json", webm,
    ], { maxBuffer: 1 << 26 }).toString());
    pts = (j.frames ?? []).map((f) => Number(f.pts_time)).filter((t) => Number.isFinite(t));
  } catch {}
  const raw = execFileSync("ffmpeg", [
    "-v", "error", "-i", webm, "-an", "-fps_mode", "passthrough",
    "-vf", "scale=32:18,format=gray", "-f", "rawvideo", "-",
  ], { maxBuffer: 1 << 28 });
  const N = 32 * 18;
  const n = Math.floor(raw.length / N);
  const frames = [];
  for (let i = 0; i < n; i++) {
    let sum = 0, sum2 = 0;
    for (let k = 0; k < N; k++) {
      const v = raw[i * N + k];
      sum += v; sum2 += v * v;
    }
    frames.push({ mean: sum / N, hash: `${Math.round(sum)}:${Math.round(sum2)}`, t: pts[i] ?? i / 25 });
  }
  return frames;
}

// Audio analysis: f32 mono 48 kHz → onsets (20 ms windows > threshold).
function analyzeAudio(webm) {
  let raw;
  try {
    raw = execFileSync("ffmpeg", [
      "-v", "error", "-i", webm, "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-",
    ], { maxBuffer: 1 << 28 });
  } catch {
    return null;
  }
  const n = Math.floor(raw.length / 4);
  if (!n) return null;
  const s = new Float32Array(raw.buffer, raw.byteOffset, n);
  const win = 960; // 20 ms
  const rms = [];
  for (let i = 0; i + win <= n; i += win) {
    let e = 0;
    for (let k = 0; k < win; k++) e += s[i + k] * s[i + k];
    rms.push(Math.sqrt(e / win));
  }
  const peak = Math.max(...rms);
  const onsets = [];
  let active = false;
  for (let i = 0; i < rms.length; i++) {
    const on = rms[i] > Math.max(0.02, peak * 0.2);
    if (on && !active) onsets.push((i * win) / 48000);
    active = on;
  }
  return { onsets, peak, duration: n / 48000 };
}

function firstFlashes(frames, threshold = 200) {
  const out = [];
  let on = false;
  for (const fr of frames) {
    const f = fr.mean > threshold;
    if (f && !on) out.push(fr.t);
    on = f;
  }
  return out;
}

async function statsFrom(page) {
  await page.evaluate(() => window.__e2e?.requestStats?.()).catch(() => {});
  await page.waitForTimeout(400);
  return page.evaluate(() => {
    const m = window.__messages ?? [];
    const drift = m.filter((x) => x.type === "avDrift").map((x) => x.driftMs ?? 0);
    const stats = m.filter((x) => x.type === "statsReport");
    const render = m.filter((x) => x.type === "renderStats");
    const lag = m.filter((x) => x.type === "workerLagReport");
    const last = stats[stats.length - 1] ?? {};
    const lastRender = render[render.length - 1] ?? {};
    return {
      driftMax: drift.length ? Math.max(...drift.map(Math.abs)) : 0,
      driftSamples: drift.length,
      vFed: last.vFed ?? 0, vOut: last.vOut ?? 0,
      aFed: last.aFed ?? 0, aOut: last.aOut ?? 0,
      posted: last.posted ?? 0, staleDropped: last.staleDropped ?? 0,
      drawn: lastRender.drawn ?? 0, replaced: lastRender.replaced ?? 0,
      fps: lag.length ? lag[lag.length - 1].fps : null,
      captureFrames: window.__capture?.frames ?? 0,
      vDec: last.vDec ?? null,
      vDecMode: last.vDecMode ?? null,
      vDecAccel: last.vDecAccel ?? null,
      aDec: last.aDec ?? null,
      aDecMode: last.aDecMode ?? null,
    };
  });
}

async function seekTo(page, ratio) {
  await page.evaluate(({ ratio }) => {
    const bar = document.getElementById("progressBar");
    const r = bar.getBoundingClientRect();
    bar.dispatchEvent(new MouseEvent("click", {
      bubbles: true, clientX: r.left + r.width * ratio, clientY: r.top + r.height / 2,
    }));
  }, { ratio });
}

// ---------------------------------------------------------------- scenarios
async function scenarioSync(browser, name) {
  console.log(`\n== [${name}] A/V sync + audio (av-sync-10s.mkv)`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.addInitScript(INIT);
  await openPlayer(page, FIX("av-sync-10s.mkv"), "&capture=1");
  await play(page);
  const hasAudio = await audioAvailable(page);
  if (!hasAudio) skip("audio (headless without device)", "AudioContext suspended — sound not testable here");
  const rec = await startRecording(page, 9);
  const out = join(OUT, `${name}-sync.webm`);
  await saveRecording(rec.b64, out);
  const frames = analyzeVideo(out);
  const audio = analyzeAudio(out);
  const flashes = firstFlashes(frames).filter((t) => t > 0.2);
  check("video recording non-empty", frames.length > 100, `${frames.length} frames`);
  check("frames non-black", frames.some((f) => f.mean > 100), `max mean=${Math.round(Math.max(...frames.map((f) => f.mean)))}`);
  check("flashes detected (1 s / 4 s / 7 s)", flashes.length >= 3, `t=${flashes.map((t) => t.toFixed(2)).join(", ")}`);
  const gaps = flashes.slice(1).map((t, i) => t - flashes[i]);
  check("flash period ≈ 3 s", gaps.every((g) => Math.abs(g - 3) < 0.2), `gaps=${gaps.map((g) => g.toFixed(2)).join(", ")}`);
  if (hasAudio) {
    check("audio present and non-silent", !!audio && audio.peak > 0.05, audio ? `peak=${audio.peak.toFixed(3)} duration=${audio.duration.toFixed(1)}s` : "no audio track");
  }
  if (hasAudio && audio) {
    const onsets = audio.onsets.filter((_, i) => i < 4);
    const og = onsets.slice(1).map((t, i) => t - onsets[i]);
    check("beeps detected (spacing ≈ 3 s)", onsets.length >= 3 && og.every((g) => Math.abs(g - 3) < 0.2),
      `onsets=${onsets.map((t) => t.toFixed(2)).join(", ")}`);
    if (flashes.length && onsets.length) {
      // The audio tap (MediaStreamDestination) is taken at the graph output,
      // WITHOUT output latency; the player, however, syncs video to the HEARD
      // sound (getMediaTime subtracts outputLatency). So we compensate the
      // output latency before judging sync.
      const latMs = await page.evaluate(() => {
        const a = window.__e2e?.audioState?.();
        return a ? ((a.outputLatency ?? 0) + (a.baseLatency ?? 0)) * 1000 : 0;
      });
      const offsets = [];
      for (const f of flashes) {
        const near = onsets.reduce((b, o) => (Math.abs(o - f) < Math.abs(b - f) ? o : b), onsets[0]);
        offsets.push(near - f + latMs / 1000);
      }
      const max = Math.max(...offsets.map(Math.abs));
      check("A/V sync in the recording (< 120 ms)", max < 0.12,
        `offsets=${offsets.map((o) => (o * 1000).toFixed(0) + "ms").join(", ")}` +
        ` (output latency ${latMs.toFixed(0)} ms compensated)`);
    }
  }
  const st = await statsFrom(page);
  if (hasAudio) {
    check("no A/V drift > 100 ms reported", st.driftMax < 100,
      st.driftSamples ? `${st.driftMax.toFixed(0)} ms over ${st.driftSamples} measurements` : "no alert (100 ms threshold)");
  }
  check("no console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return { st, frames: frames.length };
}

async function scenarioSwitch(browser, name) {
  console.log(`\n== [${name}] audio track switch (av-sync-2audio.mkv)`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  const errors = [];
  const logs = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    logs.push(m.text());
    if (m.type() === "error") errors.push(m.text());
  });
  await page.addInitScript(INIT);
  await openPlayer(page, FIX("av-sync-2audio.mkv"), "&capture=1");
  await play(page);
  const hasAudio = await audioAvailable(page);
  if (!hasAudio) skip("audio (headless without device)", "AudioContext suspended — audio sync not testable here");
  const before = await statsFrom(page);
  const rec = await startRecording(page, 10, { switchAt: 2 });
  const out = join(OUT, `${name}-switch.webm`);
  await saveRecording(rec.b64, out);
  const selected = await page.evaluate(() => {
    const s = document.getElementById("audioStream");
    return {
      value: s.value,
      text: s.selectedOptions[0]?.textContent ?? "",
      options: [...s.options].map((o) => o.textContent),
    };
  });
  check("switch to AC-3 performed", /ac3/i.test(selected.text), `${selected.value}: ${selected.text}`);
  check("log [stream] audio → 2", logs.some((l) => /\[stream\] audio → 2/.test(l)), "");
  const frames = analyzeVideo(out);
  const audio = analyzeAudio(out);
  const flashes = firstFlashes(frames).filter((t) => t > 0.2);
  check("video recording non-empty", frames.length > 100, `${frames.length} frames`);
  check("frames non-black", frames.some((f) => f.mean > 100), `max mean=${Math.round(Math.max(...frames.map((f) => f.mean)))}`);
  check("flashes 1/4/7 s present after switch", flashes.length >= 3, `t=${flashes.map((t) => t.toFixed(2)).join(", ")}`);
  const afterSwitch = flashes.filter((t) => t > 2.5);
  check("flashes after the switch", afterSwitch.length >= 2, `t=${afterSwitch.map((t) => t.toFixed(2)).join(", ")}`);
  if (hasAudio && audio) {
    const onsets = audio.onsets.filter((_, i) => i < 5);
    check("audio present and non-silent after switch", audio.peak > 0.05, `peak=${audio.peak.toFixed(3)} duration=${audio.duration.toFixed(1)}s`);
    const postOnsets = onsets.filter((t) => t > 2.5);
    check("beeps after the switch", postOnsets.length >= 2, `onsets=${onsets.map((t) => t.toFixed(2)).join(", ")}`);
    if (afterSwitch.length && postOnsets.length) {
      const latMs = await page.evaluate(() => {
        const a = window.__e2e?.audioState?.();
        return a ? ((a.outputLatency ?? 0) + (a.baseLatency ?? 0)) * 1000 : 0;
      });
      const offsets = afterSwitch.map((f) => {
        const near = postOnsets.reduce((b, o) => (Math.abs(o - f) < Math.abs(b - f) ? o : b), postOnsets[0]);
        return near - f + latMs / 1000;
      });
      check("A/V sync after switch (< 150 ms)", Math.max(...offsets.map(Math.abs)) < 0.15,
        `offsets=${offsets.map((o) => (o * 1000).toFixed(0) + "ms").join(", ")}` +
        ` (output latency ${latMs.toFixed(0)} ms compensated)`);
    }
  }
  await page.waitForTimeout(1500);
  const advanced = await page.evaluate(() => document.getElementById("currentTime").textContent);
  check("playback still active after the switch", advanced !== "Loading..." && advanced !== "00:00", advanced);
  const after = await statsFrom(page);
  check("frames posted after the switch", after.posted > before.posted, `${before.posted} → ${after.posted}`);
  if (hasAudio) {
    check("no A/V drift > 100 ms reported after switch", after.driftMax < 100,
      after.driftSamples ? `${after.driftMax.toFixed(0)} ms over ${after.driftSamples} measurements` : "no alert (100 ms threshold)");
  }
  check("no console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return { selected, flashes, audio: hasAudio ? { onsets: audio?.onsets ?? [] } : null, advanced };
}

async function scenarioNoSab(browser, name) {
  console.log(`\n== [${name}] no SharedArrayBuffer → video only`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.addInitScript(() => {
    try {
      Object.defineProperty(window, "SharedArrayBuffer", { value: undefined, configurable: true });
    } catch {}
  });
  await openPlayer(page, MEDIA("beta-60s-video.mkv"), "&capture=1");
  await play(page);
  await page.waitForTimeout(2500);
  const r = await page.evaluate(async () => {
    const stats = await window.__averaDebug.stats();
    const n = document.getElementById("audioNotice");
    const sel = document.getElementById("audioStream");
    return {
      notice: n ? getComputedStyle(n).display : null,
      text: document.getElementById("audioNoticeText")?.textContent ?? "",
      selDisabled: sel?.disabled ?? null,
      time: document.getElementById("currentTime")?.textContent,
      vOut: stats?.vOut ?? 0,
    };
  });
  check("SAB absent: audio notice displayed", r.notice === "flex", r.notice);
  check("SAB absent: audio selector disabled", r.selDisabled === true, String(r.selDisabled));
  check("SAB absent: video still decoded", r.vOut > 0, `${r.vOut} frames, t=${r.time}`);
  check("SAB absent: no console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return r;
}

async function scenarioUi(browser, name) {
  console.log(`\n== [${name}] UI overlay / settings`);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    // The deliberate CORS probe below is expected to fail in the browser.
    if (/Cross-Origin Request Blocked|CORS request did not succeed|CORS policy|ERR_CONNECTION_REFUSED|net::ERR_FAILED/i.test(m.text())) return;
    // Optional storyboard sidecars are probed for every source; 404 is normal.

    errors.push(m.text());
  });
  await openPlayer(page, MEDIA("beta-60s.mkv"), "&capture=1");
  const initial = await page.evaluate(() => ({
    volume: document.getElementById("volumeControl").value,
    current: document.getElementById("currentTime").textContent,
    duration: document.getElementById("duration").textContent,
    sourceOutside: !document.getElementById("video").closest(".player-shell"),
    tracksInside: !!document.getElementById("tracksPanel")?.closest(".player-stage"),
    statsButton: (() => {
      const b = document.getElementById("statsButton");
      return !!b && !b.disabled && /Stats for nerds/i.test(b.textContent);
    })(),
  }));
  check("UI: default volume at 100 %", initial.volume === "1", initial.volume);
  check("UI: no Loading text", !/Loading/i.test(initial.current + initial.duration),
    `${initial.current}/${initial.duration}`);
  check("UI: source outside the player", initial.sourceOutside === true, "");
  check("UI: tracks in the overlay", initial.tracksInside === true, "");
  check("UI: stats for nerds in the menu", initial.statsButton === true, "");

  const os = await page.evaluate(() => window.__averaDebug.osIntegration());
  if (os.mediaSession) {
    check("UI: Media Session metadata", !!os.metadata?.title && os.metadata.artwork > 0,
      `${os.metadata?.title ?? "—"} / artwork ${os.metadata?.artwork ?? 0}`);
  } else {
    skip("UI: Media Session metadata", "Media Session unsupported");
  }

  const stageBox = await page.locator("#playerStage").boundingBox();
  const centerX = stageBox.x + stageBox.width / 2;
  const centerY = stageBox.y + stageBox.height / 2;
  await page.mouse.click(centerX, centerY);
  await page.waitForTimeout(500);
  const playingAfterClick = await page.evaluate(() =>
    document.querySelector(".player-shell").classList.contains("is-playing"));
  check("UI: single click play/pause", playingAfterClick === true, String(playingAfterClick));
  if (os.mediaSession) {
    const osPlaying = await page.evaluate(() => window.__averaDebug.osIntegration());
    check("UI: Media Session playback state", osPlaying.playbackState === "playing",
      String(osPlaying.playbackState));
  }

  await page.mouse.move(centerX, centerY);
  await page.waitForTimeout(200);
  await page.click("#tracksButton");
  await page.waitForTimeout(200);
  await page.mouse.click(centerX, centerY);
  await page.waitForTimeout(400);
  const stillPlaying = await page.evaluate(() =>
    document.querySelector(".player-shell").classList.contains("is-playing"));
  check("UI: open menu blocks play/pause click", stillPlaying === true, String(stillPlaying));
  await page.keyboard.press("Escape");

  await page.evaluate(() => {
    const v = document.getElementById("volumeControl");
    v.value = "0.5";
    v.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.locator("#volumeControl").hover();
  await page.mouse.wheel(0, -120);
  await page.waitForTimeout(150);
  const wheelVolume = await page.evaluate(() => ({
    value: document.getElementById("volumeControl").value,
    level: document.getElementById("muteButton").dataset.level,
  }));
  check("UI: wheel on the volume", wheelVolume.value === "0.55", wheelVolume.value);
  check("UI: volume icon has two waves above 50%", wheelVolume.level === "high", wheelVolume.level);

  await page.mouse.move(5, 5);
  await page.waitForTimeout(3000);
  const hidden = await page.evaluate(() => {
    const o = document.getElementById("playerOverlay");
    return { op: getComputedStyle(o).opacity, vis: getComputedStyle(o).visibility };
  });
  check("UI: controls hidden after inactivity", hidden.op === "0" && hidden.vis === "hidden",
    `${hidden.op}/${hidden.vis}`);

  // 5 s without mouse movement while still over the stage: controls and
  // cursor disappear; the next movement brings both back.
  await page.mouse.move(centerX, centerY);
  await page.waitForTimeout(300);
  await page.mouse.move(centerX + 1, centerY + 1);
  await page.waitForTimeout(5600);
  const idle = await page.evaluate(() => ({
    controls: document.querySelector(".player-shell").classList.contains("controls-visible"),
    cursor: document.getElementById("playerStage").classList.contains("hide-cursor"),
  }));
  check("UI: controls + cursor hidden after 5 s", !idle.controls && idle.cursor,
    `controls=${idle.controls} cursor=${idle.cursor}`);
  await page.mouse.move(centerX + 2, centerY + 2);
  await page.waitForTimeout(200);
  const wake = await page.evaluate(() => ({
    controls: document.querySelector(".player-shell").classList.contains("controls-visible"),
    cursor: document.getElementById("playerStage").classList.contains("hide-cursor"),
  }));
  check("UI: movement redisplays controls + cursor", wake.controls && !wake.cursor,
    `controls=${wake.controls} cursor=${wake.cursor}`);

  // Stats for nerds is a pinned HUD: top-left, survives outside clicks, has
  // its own close and PiP buttons.
  await page.keyboard.press("s");
  await page.waitForTimeout(300);
  const statsPinned = await page.evaluate(() => {
    const panel = document.getElementById("statsPanel");
    const stage = document.getElementById("playerStage");
    const r = panel.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    return {
      open: panel.classList.contains("open"),
      topLeft: r.left - s.left < 24 && r.top - s.top < 24,
      close: !!document.getElementById("statsClose"),
      pip: !!document.getElementById("statsPip"),
    };
  });
  check("UI: stats pinned top-left", statsPinned.open && statsPinned.topLeft,
    JSON.stringify(statsPinned));
  check("UI: stats has close + PiP", statsPinned.close && statsPinned.pip,
    `close=${statsPinned.close} pip=${statsPinned.pip}`);
  await page.waitForTimeout(1200);
  const graphUi = await page.evaluate(() => ({
    graphs: document.querySelectorAll("#statsPanel .stats-graph").length,
    text: document.getElementById("statsPanel").innerText,
    hist: Object.fromEntries(
      Object.entries(window.__statsHistory ?? {}).map(([k, v]) => [k, v.length]),
    ),
    lines: document.querySelectorAll("#statsPanel .stats-graph svg polyline").length,
  }));
  check("UI: stats has 4 graphs (A/V, RAM, queues, DL)",
    graphUi.graphs === 4 &&
      /A\/V drift/i.test(graphUi.text) &&
      /JS heap/i.test(graphUi.text) &&
      /Packet queues/i.test(graphUi.text) &&
      /Download/i.test(graphUi.text),
    `graphs=${graphUi.graphs}`);
  check("UI: graph history fed",
    (graphUi.hist.av ?? 0) > 1 && (graphUi.hist.bw ?? 0) > 1,
    JSON.stringify(graphUi.hist));
  check("UI: curves drawn", graphUi.lines >= 2, `${graphUi.lines} polylines`);
  await page.mouse.click(5, 5);
  await page.waitForTimeout(300);
  const statsStill = await page.evaluate(() =>
    document.getElementById("statsPanel").classList.contains("open"));
  check("UI: stats stays after outside click", statsStill === true, String(statsStill));
  await page.keyboard.press("Escape");
  const statsAfterEsc = await page.evaluate(() =>
    document.getElementById("statsPanel").classList.contains("open"));
  check("UI: Escape closes the stats", statsAfterEsc === false, String(statsAfterEsc));

  // Stats-only Document PiP: the HUD moves to its own window while the
  // player stage stays in the page.
  const statsPipSupported = await page.evaluate(() =>
    typeof window.documentPictureInPicture?.requestWindow === "function");
  if (statsPipSupported) {
    await page.keyboard.press("s");
    await page.waitForTimeout(200);
    await page.click("#statsPip");
    await page.waitForFunction(
      () => !!window.documentPictureInPicture.window, null, { timeout: 5000 },
    ).catch(() => {});
    const statsPipUi = await page.evaluate(() => {
      const w = window.documentPictureInPicture.window;
      return {
        statsInPip: !!w?.document.getElementById("statsPanel"),
        stageInMain: !!document.getElementById("playerStage"),
        open: !!w?.document.getElementById("statsPanel")?.classList.contains("open"),
      };
    });
    check("UI: stats PiP = stats only",
      statsPipUi.statsInPip && statsPipUi.stageInMain && statsPipUi.open,
      JSON.stringify(statsPipUi));
    await page.evaluate(() => window.documentPictureInPicture.window?.close());
    await page.waitForFunction(
      () => !window.documentPictureInPicture.window && !!document.getElementById("statsPanel"),
      null, { timeout: 5000 },
    ).catch(() => {});
    const statsBack = await page.evaluate(() => ({
      inMain: !!document.getElementById("statsPanel"),
      open: document.getElementById("statsPanel").classList.contains("open"),
    }));
    check("UI: stats returns after closing the PiP",
      statsBack.inMain && statsBack.open, JSON.stringify(statsBack));
    await page.keyboard.press("Escape");
  }

  await openPlayer(page, MEDIA("iceage-sample.mkv"), "&capture=1");
  await page.click("#tracksButton");
  const tracks = await page.evaluate(() => ({
    video: document.getElementById("videoTracks")?.innerText ?? "",
    audio: document.getElementById("audioTracks")?.innerText ?? "",
    subs: document.getElementById("subtitleTracks")?.innerText ?? "",
    flags: [...document.querySelectorAll("#audioTracks img.track-flag")].map((i) => i.getAttribute("src")),
    flagWidths: [...document.querySelectorAll("#audioTracks img.track-flag")].map((i) => i.naturalWidth),
    techDisplay: (() => {
      const t = document.querySelector("#videoTracks .track-tech");
      return t ? getComputedStyle(t).display : null;
    })(),
    markers: document.querySelectorAll(".chapter-marker").length,
  }));
  check("UI: simplified video quality", /720p/.test(tracks.video) && !/Video Stream/i.test(tracks.video), tracks.video.slice(0, 80));
  check("UI: simplified audio + languages", /5\.1 surround/.test(tracks.audio) && /English/.test(tracks.audio) && /French/.test(tracks.audio), tracks.audio.slice(0, 120));
  check("UI: audio flags as images", tracks.flags.includes("./flags/gb.svg") && tracks.flags.includes("./flags/fr.svg") && tracks.flagWidths.every((w) => w > 0), `${tracks.flags.join(", ")} (${tracks.flagWidths.join(",")})`);
  check("UI: forced subtitle typed", /Forced/.test(tracks.subs), tracks.subs.slice(0, 120));
  check("UI: technical info hidden", tracks.techDisplay === "none", String(tracks.techDisplay));
  await page.keyboard.down("Shift");
  const techShift = await page.evaluate(() => getComputedStyle(document.querySelector("#videoTracks .track-tech")).display);
  await page.keyboard.up("Shift");
  check("UI: Shift shows the details", techShift === "block", String(techShift));

  await openPlayer(page, FIX("av-sync-chapters.mkv"), "&capture=1");
  const barBox = await page.locator("#progressBar").boundingBox();
  await page.mouse.move(barBox.x + barBox.width * 0.55, barBox.y + 3);
  await page.waitForTimeout(200);
  const chapterUi = await page.evaluate(() => ({
    markers: document.querySelectorAll(".chapter-marker").length,
    tip: document.getElementById("timeTooltip")?.textContent ?? "",
    show: document.getElementById("timeTooltip")?.classList.contains("show"),
  }));
  check("UI: chapters on the timeline", chapterUi.markers === 3, `${chapterUi.markers} markers`);
  check("UI: timestamp tooltip + chapter", chapterUi.show && /Middle/.test(chapterUi.tip), chapterUi.tip);

  // MP4 (Nero chpl): same markers, and the `chap` text track must not
  // appear as a subtitle.
  await openPlayer(page, FIX("mp4-avc-aac-chapters.mp4"), "&capture=1");
  const mp4bar = await page.locator("#progressBar").boundingBox();
  await page.mouse.move(mp4bar.x + mp4bar.width * 0.55, mp4bar.y + 3);
  await page.waitForTimeout(200);
  const mp4Ui = await page.evaluate(() => ({
    markers: document.querySelectorAll(".chapter-marker").length,
    tip: document.getElementById("timeTooltip")?.textContent ?? "",
    subs: document.querySelectorAll("#subtitleTracks .track-row").length,
    tracks: document.querySelectorAll("#audioTracks .track-row").length,
  }));
  check("UI: MP4 chapters (chpl)", mp4Ui.markers === 3 && /Middle/.test(mp4Ui.tip),
    `${mp4Ui.markers} markers · ${mp4Ui.tip}`);
  check("UI: MP4 chap track hidden", mp4Ui.subs === 1 && mp4Ui.tracks === 1,
    `subs=${mp4Ui.subs} audio=${mp4Ui.tracks}`);

  // Firefox translates Shift+wheel into horizontal scroll; the panel must
  // still scroll vertically while Shift reveals the details.
  await page.setViewportSize({ width: 1000, height: 650 });
  await openPlayer(page, MEDIA("iceage-sample.mkv"), "&capture=1");
  await page.click("#tracksButton");
  await page.waitForTimeout(300);
  await page.keyboard.down("Shift");
  const panelBox = await page.locator("#tracksPanel").boundingBox();
  await page.mouse.move(panelBox.x + panelBox.width / 2, panelBox.y + panelBox.height / 2);
  await page.mouse.wheel(0, 400);
  await page.waitForTimeout(300);
  const shiftScroll = await page.evaluate(() => {
    const p = document.getElementById("tracksPanel");
    return { top: p.scrollTop, sh: p.scrollHeight, ch: p.clientHeight };
  });
  await page.keyboard.up("Shift");
  check("UI: Shift + wheel scrolls the tracks",
    shiftScroll.sh > shiftScroll.ch && shiftScroll.top > 0,
    `top=${Math.round(shiftScroll.top)} sh=${shiftScroll.sh} ch=${shiftScroll.ch}`);

  // Seek after EOF: the worker seeks fine, but the UI no longer runs when
  // playback is stopped; the click must reflect the position immediately.
  await openPlayer(page, FIX("mp4-avc-aac.mp4"), "&capture=1");
  await page.click("#playStopButton");
  await page.waitForTimeout(3800);
  const stage2 = await page.locator("#playerStage").boundingBox();
  await page.mouse.move(stage2.x + stage2.width / 2, stage2.y + stage2.height / 2);
  await page.waitForTimeout(200);
  const eofBar = await page.locator("#progressBar").boundingBox();
  await page.mouse.click(eofBar.x + eofBar.width * 0.5, eofBar.y + eofBar.height / 2);
  await page.waitForTimeout(500);
  const eofSeek = await page.evaluate(() => ({
    time: document.getElementById("currentTime")?.textContent ?? "",
    playing: document.querySelector(".player-shell").classList.contains("is-playing"),
  }));
  check("UI: seek after EOF shows the position", /^00:0[12]$/.test(eofSeek.time),
    `${eofSeek.time} playing=${eofSeek.playing}`);
  await page.click("#playStopButton");
  await page.waitForTimeout(700);
  const eofPlay = await page.evaluate(() => ({
    time: document.getElementById("currentTime")?.textContent ?? "",
    playing: document.querySelector(".player-shell").classList.contains("is-playing"),
  }));
  check("UI: playback resumes after EOF seek", eofPlay.playing && eofPlay.time !== "00:00",
    `${eofPlay.time} playing=${eofPlay.playing}`);

  await openPlayer(page, MEDIA("iceage-sample.mkv"), "&capture=1");
  await page.click("#playStopButton");
  await page.waitForTimeout(900);
  await page.click("#settingsButton");
  await page.waitForTimeout(150);
  await page.click("#statsButton");
  await page.waitForTimeout(900);
  const statsUi = await page.evaluate(() => ({
    open: document.getElementById("statsPanel").classList.contains("open"),
    text: document.getElementById("statsBody")?.innerText ?? "",
    rows: document.querySelectorAll("#statsBody .stats-row").length,
    aria: document.getElementById("statsButton")?.getAttribute("aria-expanded"),
  }));
  check("UI: stats for nerds opens the panel",
    statsUi.open && statsUi.rows >= 12 && statsUi.aria === "true",
    `${statsUi.rows} rows aria=${statsUi.aria}`);
  check("UI: stats for nerds contains the counters",
    /Decoder/.test(statsUi.text) && /webcodecs/i.test(statsUi.text) &&
      /pipeline/i.test(statsUi.text) && /retries/.test(statsUi.text),
    statsUi.text.slice(0, 100));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  const statsClosed = await page.evaluate(() =>
    document.getElementById("statsPanel").classList.contains("open"));
  await page.keyboard.press("s");
  await page.waitForTimeout(250);
  const statsShortcut = await page.evaluate(() =>
    document.getElementById("statsPanel").classList.contains("open"));
  check("UI: stats for nerds Esc/S", statsClosed === false && statsShortcut === true,
    `esc=${statsClosed} s=${statsShortcut}`);
  await page.keyboard.press("Escape");

  // Optional storyboard sidecar: av-sync-10s.storyboard.json/png.
  await openPlayer(page, FIX("av-sync-10s.mkv"), "&capture=1&storyboard=1");
  const sbBar = await page.locator("#progressBar").boundingBox();
  await page.mouse.move(sbBar.x + sbBar.width * 0.6, sbBar.y + sbBar.height / 2);
  await page.waitForTimeout(300);
  const sbUi = await page.evaluate(() => {
    const t = document.getElementById("storyboardThumb");
    return {
      show: t.classList.contains("show"),
      pos: t.style.backgroundPosition,
      img: t.style.backgroundImage,
      left: t.style.left,
    };
  });
  check("UI: storyboard sidecar on hover",
    sbUi.show && /-90px/.test(sbUi.pos) && /storyboard\.png/.test(sbUi.img) && sbUi.left === "60%",
    `${sbUi.pos} ${sbUi.left}`);

  // Timeline drag + subtitle size/position settings.
  await openPlayer(page, MEDIA("iceage-sample.mkv"), "&capture=1");
  await page.click("#playStopButton");
  await page.waitForTimeout(800);
  const dragBar = await page.locator("#progressBar").boundingBox();
  await page.mouse.move(dragBar.x + dragBar.width * 0.1, dragBar.y + dragBar.height / 2);
  await page.mouse.down();
  await page.mouse.move(dragBar.x + dragBar.width * 0.4, dragBar.y + dragBar.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(900);
  const dragUi = await page.evaluate(() => {
    const [m, s] = (document.getElementById("currentTime").textContent || "0:0").split(":").map(Number);
    return {
      seconds: m * 60 + s,
      aria: Number(document.getElementById("progressBar").getAttribute("aria-valuenow")),
      playing: document.querySelector(".player-shell").classList.contains("is-playing"),
    };
  });
  check("UI: timeline drag seek", dragUi.playing && dragUi.seconds >= 45 && dragUi.seconds <= 55,
    `${dragUi.seconds}s aria=${dragUi.aria}`);

  await page.mouse.move(500, 300);
  await page.waitForTimeout(150);
  await page.click("#settingsButton");
  await page.waitForTimeout(150);
  await page.selectOption("#subtitleSize", "1.5");
  await page.selectOption("#subtitlePosition", "top");
  const subPrefs = await page.evaluate(() => {
    const ov = document.getElementById("subtitleOverlay");
    return {
      scale: ov.style.getPropertyValue("--subtitle-scale"),
      bottom: ov.style.getPropertyValue("--subtitle-bottom"),
      stored: [localStorage.getItem("subtitleSize"), localStorage.getItem("subtitlePosition")],
    };
  });
  check("UI: subtitle size/position",
    subPrefs.scale === "1.5" && subPrefs.bottom === "72%" &&
      subPrefs.stored[0] === "1.5" && subPrefs.stored[1] === "top",
    `${subPrefs.scale} ${subPrefs.bottom} ${subPrefs.stored.join(",")}`);
  await page.evaluate(() => {
    const el = document.getElementById("avOffset");
    el.value = "-20";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const avOffsetUi = await page.evaluate(() => ({
    value: document.getElementById("avOffset").value,
    label: document.getElementById("avOffsetValue").textContent,
    stored: localStorage.getItem("avOffsetMs"),
  }));
  check("UI: A/V sync setting",
    avOffsetUi.value === "-20" && avOffsetUi.label === "-20 ms" && avOffsetUi.stored === "-20",
    JSON.stringify(avOffsetUi));
  await page.evaluate(() => {
    const el = document.getElementById("avOffset");
    el.value = "0";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.keyboard.press("Escape");

  const pipUi = await page.evaluate(() => ({
    supported: typeof window.documentPictureInPicture?.requestWindow === "function",
    hidden: document.getElementById("pipButton").hidden,
  }));
  check("UI: Picture-in-Picture button consistent",
    pipUi.supported ? pipUi.hidden === false : pipUi.hidden === true,
    `supported=${pipUi.supported} hidden=${pipUi.hidden}`);
  if (pipUi.supported) {
    await page.click("#pipButton");
    await page.waitForFunction(
      () => !!window.documentPictureInPicture.window, null, { timeout: 5000 },
    ).catch(() => {});
    const pipOn = await page.evaluate(() => {
      const w = window.documentPictureInPicture.window;
      return !!w && !!w.document.getElementById("playerStage");
    });
    check("UI: Picture-in-Picture active (Document PiP)", pipOn, String(pipOn));
    await page.evaluate(() => window.documentPictureInPicture.window?.close());
    await page.waitForFunction(
      () => !window.documentPictureInPicture.window &&
        !!document.getElementById("playerStage"), null, { timeout: 5000 },
    ).catch(() => {});
    await page.waitForTimeout(300);
  }

  // Demo input: file picker, manual URL CORS warning, drag & drop.
  const localFixture = join(ROOT, "tests/fixtures/av-sync-10s.mkv");
  await page.setInputFiles("#fileInput", localFixture);
  await page.waitForFunction(() =>
    document.getElementById("video").value.startsWith("blob:") &&
    !document.getElementById("playStopButton").disabled, null, { timeout: 30000 });
  const fileSource = await page.evaluate(() => ({
    value: document.getElementById("video").value,
    duration: document.getElementById("duration").textContent,
    meta: document.getElementById("sourceMeta").textContent,
  }));
  check("UI: local file via picker",
    fileSource.value.startsWith("blob:") && fileSource.duration === "00:10" &&
      /av-sync-10s\.mkv/.test(fileSource.meta),
    `${fileSource.duration} ${fileSource.meta}`);

  await page.fill("#urlInput", "http://127.0.0.1:8898/blocked.mkv");
  await page.click("#urlLoad");
  await page.waitForTimeout(1200);
  const corsUi = await page.evaluate(() => ({
    hidden: document.getElementById("sourceWarning").hidden,
    text: document.getElementById("sourceWarning").innerText,
  }));
  check("UI: CORS + NoCORS warning",
    !corsUi.hidden && /CORS/.test(corsUi.text) && /NoCORS/i.test(corsUi.text),
    corsUi.text.slice(0, 90));

  await page.click("#clearSource");
  await page.waitForTimeout(300);
  await page.evaluate(async () => {
    const res = await fetch("/tests/fixtures/av-sync-10s.mkv");
    const blob = await res.blob();
    const file = new File([blob], "drop-test.mkv", { type: "video/x-matroska" });
    const dt = new DataTransfer();
    dt.items.add(file);
    document.getElementById("dropZone").dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
    );
  });
  await page.waitForFunction(() =>
    document.getElementById("video").value.startsWith("blob:") &&
    /drop-test/.test(document.getElementById("sourceMeta").textContent), null, { timeout: 30000 });
  const dropUi = await page.evaluate(() => document.getElementById("sourceMeta").textContent);
  check("UI: drag & drop local file", /drop-test\.mkv/.test(dropUi), dropUi);

  await page.setViewportSize({ width: 390, height: 844 });
  await openPlayer(page, MEDIA("iceage-sample.mkv"), "&capture=1");
  const mobile = await page.evaluate(() => {
    const stage = document.getElementById("playerStage").getBoundingClientRect();
    const row = document.querySelector(".control-row").getBoundingClientRect();
    return {
      scroll: document.documentElement.scrollWidth,
      width: innerWidth,
      rowBottom: Math.round(row.bottom),
      stageBottom: Math.round(stage.bottom),
    };
  });
  check("UI: mobile without overflow",
    mobile.scroll <= mobile.width && mobile.rowBottom <= mobile.stageBottom + 1,
    `scroll=${mobile.scroll}/${mobile.width} controls=${mobile.rowBottom}/${mobile.stageBottom}`);

  check("UI: no console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return initial;
}

async function scenarioTroubleshoot(browser, name) {
  console.log(`\n== [${name}] browser troubleshooting page`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 720 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  const open = async (query) => {
    await page.goto(`${BASE}/app/troubleshoot.html?${query}`, { waitUntil: "load", timeout: 30000 });
    await page.waitForFunction(() => {
      const t = document.getElementById("detectedSummary")?.textContent ?? "";
      const b = document.getElementById("badge")?.textContent ?? "";
      return t && !/Detecting/.test(t) && b && b !== "…";
    }, null, { timeout: 30000 });
  };
  const verdict = () => page.evaluate(() => ({
    badge: document.getElementById("badge")?.textContent ?? "",
    title: document.getElementById("verdictTitle")?.textContent ?? "",
    text: document.getElementById("verdict")?.innerText ?? "",
    features: document.getElementById("features")?.innerText ?? "",
    links: [...document.querySelectorAll("#links a")].map((a) => a.href),
  }));

  await open("browser=chromium&distro=fedora&version=90");
  let v = await verdict();
  check("troubleshoot: Chromium 90 blocked", v.badge === "Blocked" && /too old/i.test(v.title), `${v.badge} ${v.title}`);
  check("troubleshoot: Fedora/RPM Fusion guide", /rpmfusion|chromium-freeworld/i.test(v.text), v.text.slice(0, 120));
  check("troubleshoot: H.264 detected", /H\.264/.test(v.features) && /supported/i.test(v.features), v.features.slice(0, 100));

  await open("browser=ladybird&distro=arch");
  v = await verdict();
  check("troubleshoot: Ladybird HEVC software only", v.badge === "Warning" && /Ladybird/i.test(v.title) && /HEVC/i.test(v.text), `${v.badge} ${v.title}`);
  check("troubleshoot: Ladybird upstream links", v.links.some((h) => /issues\/16/.test(h)), v.links.join(", "));

  await open("browser=firefox&distro=arch&version=153");
  v = await verdict();
  check("troubleshoot: Firefox HEVC -> pref", v.badge === "Warning" && /dom\.media\.webcodecs\.h265\.enabled/.test(v.text), `${v.badge} ${v.title}`);

  await open("browser=chromium&distro=arch&gpu=amd&session=wayland");
  const guide = await page.evaluate(() => ({
    hidden: document.getElementById("hevcGuideCard").classList.contains("hidden"),
    title: document.getElementById("guideTitle").textContent,
    steps: document.querySelectorAll("#guideSteps .step").length,
    text: document.getElementById("guideSteps").innerText,
    anim: document.getElementById("guideAnimation").classList.contains("hidden"),
  }));
  check("troubleshoot: interactive Chromium HEVC guide",
    !guide.hidden && /Chromium HEVC/i.test(guide.title) && guide.steps >= 6 &&
      /VaapiVideoDecodeLinuxGL/.test(guide.text) && guide.anim === true,
    `${guide.title} steps=${guide.steps}`);
  await open("browser=firefox&distro=arch&gpu=intel");
  const fguide = await page.evaluate(() => ({
    hidden: document.getElementById("hevcGuideCard").classList.contains("hidden"),
    anim: document.getElementById("guideAnimation").classList.contains("hidden"),
    img: document.getElementById("guideImage").naturalWidth,
    text: document.getElementById("guideSteps").innerText,
  }));
  check("troubleshoot: Firefox guide + animated WebP",
    !fguide.hidden && fguide.anim === false && fguide.img > 0 &&
      /dom\.media\.webcodecs\.h265\.enabled/.test(fguide.text),
    `anim=${fguide.anim} img=${fguide.img}`);

  await page.goto(`${BASE}/app/webkitgtk-sab.html`, { waitUntil: "load", timeout: 30000 });
  const tutorial = await page.evaluate(() => document.body.innerText);
  check("WebKitGTK SAB tutorial: JSC command", tutorial.includes("JSC_useSharedArrayBuffer=true") && /epiphany/i.test(tutorial), "");
  check("WebKitGTK SAB tutorial: upstream link", tutorial.includes("269208"), "");

  check("troubleshoot: no console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return { last: v };
}

async function scenarioMobile(browser, name) {
  console.log(`\n== [${name}] Mobile touch UI / OS integration`);
  const ctx = await browser.newContext({
    viewport: { width: 448, height: 998 },
    deviceScaleFactor: 2.25,
    isMobile: true,
    hasTouch: true,
    userAgent: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36",
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.addInitScript(INIT);
  await page.addInitScript(() => {
    window.__orientationLocks = [];
    try {
      const so = screen.orientation;
      if (so && so.lock) {
        const orig = so.lock.bind(so);
        so.lock = (o) => {
          window.__orientationLocks.push(o);
          return orig(o).catch(() => {});
        };
      }
    } catch {}
  });
  await openPlayer(page, MEDIA("beta-60s.mkv"), "&capture=1");
  const ui = await page.evaluate(() => ({
    touch: document.documentElement.classList.contains("touch-ui"),
    volume: getComputedStyle(document.querySelector(".volume-slider-popover")).display,
    mute: getComputedStyle(document.getElementById("muteButton")).display,
    level: document.getElementById("muteButton").dataset.level,
    tapHighlight: getComputedStyle(document.documentElement).webkitTapHighlightColor,
    os: window.__averaDebug.osIntegration(),
  }));
  check("mobile: touch UI active", ui.touch === true, String(ui.touch));
  check("mobile: volume slider hidden", ui.volume === "none", ui.volume);
  check("mobile: mute button visible", ui.mute !== "none", ui.mute);
  check("mobile: volume icon level (high)", ui.level === "high", String(ui.level));
  check("mobile: Android tap highlight disabled",
    /rgba\(0, 0, 0, 0\)|transparent/.test(ui.tapHighlight), ui.tapHighlight);
  const fit = await page.evaluate(() => {
    const s = document.getElementById("playerStage").getBoundingClientRect();
    const c = document.querySelector(".overlay-controls").getBoundingClientRect();
    return {
      left: c.left >= s.left - 1,
      right: c.right <= s.right + 1,
      top: c.top >= s.top - 1,
      bottom: c.bottom <= s.bottom + 1,
    };
  });
  check("mobile: controls fit the stage", fit.left && fit.right && fit.top && fit.bottom,
    JSON.stringify(fit));
  if (ui.os.mediaSession) {
    check("mobile: Media Session metadata", !!ui.os.metadata?.title && ui.os.metadata.artwork > 0,
      `${ui.os.metadata?.title ?? "—"} / artwork ${ui.os.metadata?.artwork ?? 0}`);
  } else {
    skip("mobile: Media Session metadata", "Media Session unsupported");
  }

  await page.tap("#playStopButton");
  await page.waitForFunction(() => document.querySelector(".player-shell").classList.contains("is-playing"),
    null, { timeout: 10000 });
  await page.waitForTimeout(600);
  const beforeTap = await page.evaluate(() => ({
    playing: document.querySelector(".player-shell").classList.contains("is-playing"),
    controls: document.querySelector(".player-shell").classList.contains("controls-visible"),
    os: window.__averaDebug.osIntegration(),
  }));
  if (beforeTap.os.wakeLockSupported) {
    check("mobile: wake lock acquired while playing", beforeTap.os.wakeLockActive === true,
      String(beforeTap.os.wakeLockActive));
  } else {
    skip("mobile: wake lock acquired while playing", "Wake Lock unsupported");
  }
  if (beforeTap.os.mediaSession) {
    check("mobile: Media Session playing", beforeTap.os.playbackState === "playing",
      String(beforeTap.os.playbackState));
  }

  const box = await page.locator("#playerStage").boundingBox();
  await page.touchscreen.tap(box.x + box.width * 0.2, box.y + box.height * 0.3);
  await page.waitForTimeout(450);
  const afterTap = await page.evaluate(() => ({
    playing: document.querySelector(".player-shell").classList.contains("is-playing"),
    controls: document.querySelector(".player-shell").classList.contains("controls-visible"),
  }));
  check("mobile: tap reveals controls without pausing", afterTap.playing && afterTap.controls,
    `playing=${afterTap.playing} controls=${afterTap.controls}`);

  const barBox = await page.locator("#progressBar").boundingBox();
  await page.touchscreen.tap(barBox.x + barBox.width * 0.5, barBox.y + barBox.height / 2);
  await page.waitForTimeout(400);
  const seek = await page.evaluate(() => ({
    playing: document.querySelector(".player-shell").classList.contains("is-playing"),
    now: Number(document.getElementById("progressBar").getAttribute("aria-valuenow")),
  }));
  check("mobile: timeline tap seeks without pausing",
    seek.playing && seek.now > 20 && seek.now < 40, JSON.stringify(seek));

  await page.evaluate(() => {
    const v = document.getElementById("volumeControl");
    v.value = "0.3";
    v.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const lowLevel = await page.evaluate(() => document.getElementById("muteButton").dataset.level);
  check("mobile: volume icon level (low)", lowLevel === "low", String(lowLevel));
  await page.evaluate(() => {
    const v = document.getElementById("volumeControl");
    v.value = "1";
    v.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await page.tap("#muteButton");
  await page.waitForTimeout(150);
  const muted = await page.evaluate(() => ({
    pressed: document.getElementById("muteButton").getAttribute("aria-pressed"),
    saved: localStorage.getItem("avera.muted"),
    cls: document.getElementById("muteButton").className,
  }));
  const mutedLevel = await page.evaluate(() => document.getElementById("muteButton").dataset.level);
  check("mobile: mute button + persisted state",
    muted.pressed === "true" && muted.saved === "1" && /is-muted/.test(muted.cls) && mutedLevel === "muted",
    `${muted.pressed}/${muted.saved}/${muted.cls}/${mutedLevel}`);
  await page.tap("#muteButton");
  const unmuted = await page.evaluate(() => ({
    pressed: document.getElementById("muteButton").getAttribute("aria-pressed"),
    saved: localStorage.getItem("avera.muted"),
  }));
  check("mobile: unmute restores state", unmuted.pressed === "false" && unmuted.saved === "0",
    `${unmuted.pressed}/${unmuted.saved}`);

  await page.tap("#fullscreenButton").catch(() => {});
  await page.waitForTimeout(700);
  const fs = await page.evaluate(() => ({
    fullscreen: !!document.fullscreenElement,
    locks: window.__orientationLocks ?? [],
  }));
  if (fs.fullscreen) {
    check("mobile: landscape orientation lock requested", fs.locks.includes("landscape"),
      JSON.stringify(fs.locks));
    await page.evaluate(() => document.exitFullscreen?.()).catch(() => {});
  } else {
    skip("mobile: landscape orientation lock requested", "Fullscreen unavailable in this browser");
  }

  await page.tap("#playStopButton");
  await page.waitForTimeout(300);
  const paused = await page.evaluate(() => window.__averaDebug.osIntegration());
  if (paused.wakeLockSupported) {
    check("mobile: wake lock released on pause", paused.wakeLockActive === false,
      String(paused.wakeLockActive));
  }
  check("mobile: no console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();

  // Small screen with a real pointer: the volume icon stays inline; a
  // vertical slider appears on hover and is absent without hover.
  const smallCtx = await browser.newContext({ viewport: { width: 448, height: 998 } });
  const smallPage = await smallCtx.newPage();
  await smallPage.addInitScript(INIT);
  await openPlayer(smallPage, MEDIA("beta-60s.mkv"), "&capture=1");
  const compactBefore = await smallPage.evaluate(() => ({
    touch: document.documentElement.classList.contains("touch-ui"),
    popover: getComputedStyle(document.querySelector(".volume-slider-popover")).display,
  }));
  await smallPage.hover("#muteButton");
  await smallPage.waitForTimeout(250);
  const compactHover = await smallPage.evaluate(() => {
    const pop = document.querySelector(".volume-slider-popover");
    const slider = document.getElementById("volumeControl");
    const r = slider.getBoundingClientRect();
    return {
      popover: getComputedStyle(pop).display,
      writingMode: getComputedStyle(slider).writingMode,
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  });
  await smallPage.mouse.move(5, 5);
  await smallPage.waitForTimeout(250);
  const compactAfter = await smallPage.evaluate(() =>
    getComputedStyle(document.querySelector(".volume-slider-popover")).display);
  check("compact + mouse: no touch UI", compactBefore.touch === false, String(compactBefore.touch));
  check("compact + mouse: volume slider hidden until hover", compactBefore.popover === "none", compactBefore.popover);
  check("compact + mouse: vertical slider on hover",
    compactHover.popover === "flex" && compactHover.height > compactHover.width && /vertical/.test(compactHover.writingMode),
    JSON.stringify(compactHover));
  check("compact + mouse: slider hides when leaving", compactAfter === "none", compactAfter);
  await smallCtx.close();
  return { ui, afterTap, fs };
}

async function scenarioDecoders(browser, name) {
  console.log(`\n== [${name}] Decoder selection controls`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  const logs = [];
  const errors = [];
  page.on("console", (m) => {
    logs.push(m.text());
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(INIT);

  await openPlayer(page, FIX("av-sync-10s.mkv"), "&capture=1&vdec=sw&adec=wasm");
  const ui1 = await page.evaluate(() => ({
    video: document.getElementById("videoDecoder").value,
    audio: document.getElementById("audioDecoder").value,
    threads: document.getElementById("hevcThreads").value,
    threadsDisabled: document.getElementById("hevcThreads").disabled,
  }));
  check("decoders: query selects WebCodecs SW video", ui1.video === "sw", ui1.video);
  check("decoders: query selects WASM audio", ui1.audio === "wasm", ui1.audio);
  check("decoders: HEVC threads disabled outside WASM video", ui1.threadsDisabled === true, String(ui1.threadsDisabled));
  await play(page);
  await page.waitForTimeout(1200);
  const st1 = await statsFrom(page);
  check("decoders: video uses WebCodecs SW", st1.vDecMode === "sw" && st1.vDecAccel === "prefer-software",
    `${st1.vDecMode}/${st1.vDecAccel}`);
  check("decoders: audio uses WASM", st1.aDecMode === "wasm", String(st1.aDecMode));
  check("decoders: frames decode", st1.vOut > 0 && st1.aOut > 0, `vOut=${st1.vOut} aOut=${st1.aOut}`);

  logs.length = 0;
  await openPlayer(page, FIX("hevc-sample.mkv"), "&capture=1&vdec=wasm&hevcThreads=2");
  const ui2 = await page.evaluate(() => ({
    video: document.getElementById("videoDecoder").value,
    threads: document.getElementById("hevcThreads").value,
    threadsDisabled: document.getElementById("hevcThreads").disabled,
  }));
  check("decoders: WASM video + 2 threads selected", ui2.video === "wasm" && ui2.threads === "2",
    `${ui2.video}/${ui2.threads}`);
  check("decoders: HEVC threads enabled for WASM video", ui2.threadsDisabled === false, String(ui2.threadsDisabled));
  await play(page);
  await page.waitForTimeout(1800);
  const st2 = await statsFrom(page);
  check("decoders: HEVC uses WASM", st2.vDecMode === "wasm", String(st2.vDecMode));
  check("decoders: threaded libde265 active", logs.some((l) => /libde265: 2 worker threads/.test(l)),
    logs.filter((l) => /libde265|thread/i.test(l)).slice(0, 2).join(" | "));
  check("decoders: HEVC frames decode", st2.vOut > 0, `vOut=${st2.vOut}`);
  check("decoders: no console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return { st1, st2 };
}

async function scenarioPlayback(browser, name) {
  console.log(`\n== [${name}] playback + seek + rate (beta-60s.mkv)`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.addInitScript(INIT);
  await openPlayer(page, MEDIA("beta-60s.mkv"), "&capture=1");
  await play(page);
  const rec = await startRecording(page, 7);
  await saveRecording(rec.b64, join(OUT, `${name}-playback.webm`));
  const before = await statsFrom(page);
  await seekTo(page, 0.7);
  // Seek can take > 1 s (preroll): wait for the clock to jump.
  await page.waitForFunction(() => {
    const t = document.getElementById("currentTime").textContent;
    const [m, s] = t.split(":").map(Number);
    return m * 60 + s > 20;
  }, null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(800);
  const after = await statsFrom(page);
  const noticeHidden = await page.evaluate(() =>
    getComputedStyle(document.getElementById("codecNotice")).display === "none");
  check("software notice hidden under WebCodecs", noticeHidden && after.vDec === "webcodecs",
    `vDec=${after.vDec}`);
  const fixHidden = await page.evaluate(() =>
    getComputedStyle(document.getElementById("codecFixButton")).display === "none");
  check("How to fix button hidden outside HEVC", fixHidden, "");
  const frames = analyzeVideo(join(OUT, `${name}-playback.webm`));
  const unique = new Set(frames.map((f) => f.hash)).size;
  const freezes = [];
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].hash === frames[i - 1].hash) {
      let j = i;
      while (j < frames.length && frames[j].hash === frames[i].hash) j++;
      const dur = frames[j] ? frames[j].t - frames[i].t : 0;
      if (dur > 0.5) freezes.push({ at: frames[i].t, dur });
      i = j;
    }
  }
  check("frames recorded", frames.length > 100, `${frames.length} frames`);
  check("real content (distinct frames)", unique / frames.length > 0.5, `${unique}/${frames.length} unique`);
  check("no freeze > 500 ms", freezes.length === 0, freezes.map((f) => `@${f.at.toFixed(1)}s ${f.dur.toFixed(1)}s`).join(", "));
  check("render not black", Math.max(...frames.map((f) => f.mean)) > 20, `max=${Math.max(...frames.map((f) => f.mean)).toFixed(0)}`);
  check("frames posted to render", before.posted > 50, `${before.posted} posted, ${before.drawn} drawn`);
  // What matters visually: do decoded frames reach
  // the screen? (staleDropped counts catch-up skips when the decoder
  // is slightly behind: this is not a frame loss.)
  check("decoded frames actually displayed (≥ 85 %)", before.vOut === 0 || before.posted / before.vOut >= 0.85,
    `${before.posted} displayed / ${before.vOut} decoded (${before.staleDropped} catch-ups)`);
  if (await audioAvailable(page)) {
    check("drift < 100 ms", before.driftMax < 100, `${before.driftMax.toFixed(0)} ms`);
  } else {
    skip("A/V drift", "audio unavailable (headless)");
  }
  const seeked = await page.evaluate(() => document.getElementById("currentTime").textContent);
  check("effective seek (~42 s)", /:4[0-9]|:3[5-9]/.test(seeked), `t=${seeked}`);
  check("resume after seek (new frames)", after.posted > before.posted, `${before.posted} → ${after.posted}`);
  check("no console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return { before, after };
}

async function scenarioHdr(browser, name) {
  console.log(`\n== [${name}] HDR10 → SDR (mkv-hevc-hdr10-pq.mkv)`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  const logs = [];
  page.on("console", (m) => logs.push(m.text()));
  await page.addInitScript(INIT);
  await openPlayer(page, FIX("mkv-hevc-hdr10-pq.mkv"), "&capture=1");
  await play(page);
  await page.waitForTimeout(900);
  const px = await page.evaluate(() => {
    const c = window.__capture.canvas;
    const t = document.createElement("canvas"); t.width = 64; t.height = 36;
    const g = t.getContext("2d"); g.drawImage(c, 0, 0, 64, 36);
    const d = g.getImageData(0, 0, 64, 36).data;
    const avg = (x0, x1) => {
      let s = 0, n = 0;
      for (let y = 4; y < 32; y++) for (let x = x0; x < x1; x++) {
        const i = (y * 64 + x) * 4;
        s += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]; n++;
      }
      return s / n;
    };
    return { left: avg(2, 26), right: avg(38, 62) };
  });
  check("tone mapping active (log [hdr])", logs.some((l) => l.includes("[hdr] stream pq")),
    logs.find((l) => l.includes("[hdr] stream pq")) ?? "absent");
  // 100 nits PQ → ~204 (sRGB), 1000 nits → ~253; without mapping: 130/192.
  check("100 nits mapped (~180-230)", px.left > 180 && px.left < 235, `left=${px.left.toFixed(0)}`);
  check("1000 nits mapped (~235-255)", px.right > 235, `right=${px.right.toFixed(0)}`);
  check("effective mapping (not raw 130/192)", px.left > 160 && px.right > 200, `${px.left.toFixed(0)}/${px.right.toFixed(0)}`);
  await ctx.close();
  return px;
}

async function scenarioSubs(browser, name) {
  console.log(`\n== [${name}] subtitles (mkv-sub-srt-ass.mkv)`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  await page.addInitScript(INIT);
  await openPlayer(page, FIX("mkv-sub-srt-ass.mkv"));
  const opts = await page.$$eval("#subtitleStream option", (os) => os.map((o) => o.textContent));
  check("subtitle tracks listed", opts.length >= 3, opts.join(" | "));
  await page.selectOption("#subtitleStream", "2").catch(async () => {
    await page.evaluate(() => {
      const s = document.getElementById("subtitleStream");
      s.value = "2"; s.dispatchEvent(new Event("change", { bubbles: true }));
    });
  });
  await play(page);
  await page.waitForTimeout(700);
  await seekTo(page, 0.25);
  await page.waitForTimeout(300);
  const txt = await page.evaluate(() => document.getElementById("subtitleOverlay").innerText);
  check("SRT cue displayed after seek", txt.includes("Hello world"), JSON.stringify(txt));
  await page.evaluate(() => {
    const s = document.getElementById("subtitleStream");
    s.value = "3"; s.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForTimeout(900);
  await seekTo(page, 0.5);
  await page.waitForTimeout(1500);
  const assUi = await page.evaluate(() => ({
    canvas: document.getElementById("subtitleCanvas").classList.contains("show"),
    text: getComputedStyle(document.getElementById("subtitleOverlay")).display,
    ink: window.__advancedSubtitleInk ?? 0,
    mode: window.__advancedSubtitleInkMode ?? null,
  }));
  check("ASS: libass renderer active", assUi.canvas && assUi.mode === "ass",
    `ink=${assUi.ink} mode=${assUi.mode}`);
  check("ASS: text overlay hidden", assUi.text === "none", assUi.text);
  await ctx.close();
  return { txt, assUi };
}

async function scenarioAdvancedSubs(browser, name) {
  console.log(`\n== [${name}] ASS subtitles (libass) + PGS bitmap`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.addInitScript(INIT);

  const pickSubtitle = async () => {
    const idx = await page.evaluate(() =>
      [...document.querySelectorAll("#subtitleStream option")]
        .map((o) => Number(o.value)).find((v) => v >= 0));
    await page.evaluate((i) => {
      const s = document.getElementById("subtitleStream");
      s.value = String(i);
      s.dispatchEvent(new Event("change", { bubbles: true }));
    }, idx);
    return idx;
  };

  await openPlayer(page, FIX("mkv-ass-vector.mkv"), "&capture=1");
  const assIdx = await pickSubtitle();
  await page.click("#playStopButton");
  await page.waitForTimeout(1500);
  await page.waitForFunction(() => window.__advancedSubtitleInk > 0, null, { timeout: 20000 });
  const assUi = await page.evaluate(() => ({
    canvas: document.getElementById("subtitleCanvas").classList.contains("show"),
    text: getComputedStyle(document.getElementById("subtitleOverlay")).display,
    ink: window.__advancedSubtitleInk,
    mode: window.__advancedSubtitleInkMode,
  }));
  check("ASS: libass renders a frame", assIdx >= 0 && assUi.canvas && assUi.ink > 0 && assUi.mode === "ass",
    `idx=${assIdx} ink=${assUi.ink} mode=${assUi.mode}`);
  const r0 = await page.evaluate(() => window.__advancedSubtitleRenders ?? 0);
  await page.waitForTimeout(1000);
  const r1 = await page.evaluate(() => window.__advancedSubtitleRenders ?? 0);
  check("ASS: ~60 fps rendering (rAF, not 10 fps)", r1 - r0 >= 40,
    `${r1 - r0} frames/s`);
  check("ASS: text overlay hidden", assUi.text === "none", assUi.text);

  await openPlayer(page, FIX("mkv-pgs.mkv"), "&capture=1");
  const pgsIdx = await pickSubtitle();
  await page.click("#playStopButton");
  await page.waitForTimeout(1500);
  await page.waitForFunction(() => window.__advancedSubtitleInk > 0, null, { timeout: 20000 });
  const pgsUi = await page.evaluate(() => ({
    canvas: document.getElementById("subtitleCanvas").classList.contains("show"),
    ink: window.__advancedSubtitleInk,
    mode: window.__advancedSubtitleInkMode,
  }));
  check("PGS: bitmap rendered", pgsIdx >= 0 && pgsUi.canvas && pgsUi.ink > 0 && pgsUi.mode === "bitmap",
    `idx=${pgsIdx} ink=${pgsUi.ink} mode=${pgsUi.mode}`);

  await openPlayer(page, FIX("mkv-vobsub.mkv"), "&capture=1");
  const vobIdx = await pickSubtitle();
  await page.click("#playStopButton");
  await page.waitForTimeout(5500);
  await page.waitForFunction(() => window.__advancedSubtitleInk > 0, null, { timeout: 20000 });
  const vobUi = await page.evaluate(() => ({
    ink: window.__advancedSubtitleInk,
    mode: window.__advancedSubtitleInkMode,
  }));
  check("VobSub: bitmap rendered", vobIdx >= 0 && vobUi.ink > 0 && vobUi.mode === "bitmap",
    `idx=${vobIdx} ink=${vobUi.ink}`);

  // Japanese ASS with a font embedded in Matroska attachments: libass must
  // receive the font before ass_set_fonts() or it renders tofu/no glyphs.
  await openPlayer(page, FIX("mkv-ass-jp.mkv"), "&capture=1");
  const jpIdx = await pickSubtitle();
  await page.click("#playStopButton");
  await page.waitForTimeout(400);
  await page.evaluate(() => {
    const bar = document.getElementById("progressBar");
    const r = bar.getBoundingClientRect();
    bar.dispatchEvent(new MouseEvent("click", {
      bubbles: true,
      clientX: r.left + r.width * 0.2,
      clientY: r.top + r.height / 2,
    }));
  });
  await page.waitForFunction(() => window.__advancedSubtitleInk > 0, null, { timeout: 20000 });
  const jpUi = await page.evaluate(() => ({
    ink: window.__advancedSubtitleInk,
    fonts: window.__assFontCount ?? 0,
  }));
  check("Japanese ASS: embedded font loaded", jpIdx >= 0 && jpUi.fonts >= 3 && jpUi.ink > 0,
    `idx=${jpIdx} fonts=${jpUi.fonts} ink=${jpUi.ink}`);

  check("advanced subtitles: no console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return { assUi, pgsUi };
}

async function scenarioFallback(browser, name) {
  console.log(`\n== [${name}] software fallbacks AAC/Opus + H.264`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.addInitScript(INIT);

  await openPlayer(page, FIX("mp4-avc-aac.mp4"), "&fallback=1&capture=1");
  await play(page);
  await page.waitForTimeout(1600);
  const h264 = await statsFrom(page);
  check("H.264 WASM fallback: frames", h264.vDec === "wasm" && h264.vOut >= 10,
    `vDec=${h264.vDec} out=${h264.vOut} fed=${h264.vFed}`);
  check("AAC WASM fallback: audio", h264.aOut >= 10,
    `aOut=${h264.aOut} aFed=${h264.aFed}`);

  await openPlayer(page, FIX("mkv-vp9-opus.mkv"), "&fallback=1&capture=1");
  await play(page);
  await page.waitForTimeout(1600);
  const opus = await statsFrom(page);
  check("Opus WASM fallback: audio", opus.aOut >= 10,
    `aOut=${opus.aOut} aFed=${opus.aFed}`);
  check("fallback: VP9 stays WebCodecs", opus.vDec === "webcodecs",
    `vDec=${opus.vDec}`);

  check("fallback: no console errors", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return { h264, opus };
}

async function scenarioSw(browser, name) {
  console.log(`\n== [${name}] software HEVC decoding (hevc-sample.mkv)`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  const logs = [];
  page.on("console", (m) => logs.push(m.text()));
  await page.addInitScript(INIT);
  await openPlayer(page, FIX("hevc-sample.mkv"), "&capture=1");
  await play(page);
  await page.waitForTimeout(900);
  const notice = await page.evaluate(() => {
    const el = document.getElementById("codecNotice");
    return {
      visible: !!el && getComputedStyle(el).display !== "none",
      text: document.getElementById("codecNoticeText")?.textContent ?? "",
    };
  });
  const px = await page.evaluate(() => {
    const c = window.__capture.canvas;
    const t = document.createElement("canvas"); t.width = 32; t.height = 18;
    const g = t.getContext("2d"); g.drawImage(c, 0, 0, 32, 18);
    const d = g.getImageData(0, 0, 32, 18).data;
    let s = 0, s2 = 0, n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) {
      const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      s += l; s2 += l * l;
    }
    return { mean: s / n, std: Math.sqrt(s2 / n - (s / n) ** 2) };
  });
  check("libde265 used", logs.some((l) => l.includes("libde265")), "");
  check("visible SW image (non-black, contrasted)", px.mean > 10 && px.std > 8,
    `mean=${px.mean.toFixed(0)} std=${px.std.toFixed(0)}`);
  check("software decoding notice displayed", notice.visible, notice.text.slice(0, 90));
  check("notice explains HEVC/WASM", /HEVC/i.test(notice.text) && /software/i.test(notice.text), notice.text.slice(0, 120));
  const st = await statsFrom(page);
  check("stats: WASM decoder announced", st.vDec === "wasm", String(st.vDec));
  await page.click("#codecFixButton");
  const dialog = await page.evaluate(() => {
    const d = document.getElementById("codecFixDialog");
    return {
      open: !!d && d.open,
      text: d?.innerText ?? "",
    };
  });
  check("How to fix button opens the help", dialog.open, "");
  check("Firefox help: h265 pref", dialog.text.includes("dom.media.webcodecs.h265.enabled"), "");
  check("LibreWolf help: RFP + WebCodecs", dialog.text.includes("privacy.resistFingerprinting.exemptedDomains") && dialog.text.includes("-WebCodecs"), "");
  await page.click("#codecFixClose");
  const dialogClosed = await page.evaluate(() => !document.getElementById("codecFixDialog").open);
  check("help closable", dialogClosed, "");
  await page.click("#codecNoticeClose");
  const dismissed = await page.evaluate(() => getComputedStyle(document.getElementById("codecNotice")).display === "none");
  check("notice closable", dismissed, "");

  // Raw RGBA path (?raw=1): the renderer fallback used when WebCodecs
  // VideoFrame is unavailable (Ladybird, raw buffers).
  await openPlayer(page, FIX("hevc-sample.mkv"), "&capture=1&raw=1&render=webgl");
  await play(page);
  await page.waitForTimeout(1200);
  const rawPx = await page.evaluate(() => {
    const c = window.__capture.canvas;
    const t = document.createElement("canvas"); t.width = 32; t.height = 18;
    const g = t.getContext("2d"); g.drawImage(c, 0, 0, 32, 18);
    const d = g.getImageData(0, 0, 32, 18).data;
    let s = 0, s2 = 0, n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) {
      const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      s += l; s2 += l * l;
    }
    return { mean: s / n, std: Math.sqrt(s2 / n - (s / n) ** 2) };
  });
  const rawStats = await statsFrom(page);
  check("raw RGBA: image visible", rawPx.mean > 10 && rawPx.std > 8,
    `mean=${rawPx.mean.toFixed(0)} std=${rawPx.std.toFixed(0)}`);
  check("raw RGBA: WASM decoder", rawStats.vDec === "wasm", String(rawStats.vDec));
  await ctx.close();
  return px;
}

// ---------------------------------------------------------------- main
await mkdir(OUT, { recursive: true });
const report = {};
for (const name of BROWSERS) {
  console.log(`\n######## ${name} ########`);
  let browser;
  try {
    browser = await launch(name);
  } catch (e) {
    check(`launch ${name}`, false, e.message.split("\n")[0]);
    continue;
  }
  const entry = {};
  try {
    if (SCENARIO === "all" || SCENARIO === "sync") entry.sync = await scenarioSync(browser, name);
    if (SCENARIO === "all" || SCENARIO === "switch") entry.switch = await scenarioSwitch(browser, name);
    if (SCENARIO === "all" || SCENARIO === "troubleshoot") entry.troubleshoot = await scenarioTroubleshoot(browser, name);
    if (SCENARIO === "all" || SCENARIO === "nosab") entry.nosab = await scenarioNoSab(browser, name);
    if (SCENARIO === "all" || SCENARIO === "ui") entry.ui = await scenarioUi(browser, name);
    if (name === "chromium" && (SCENARIO === "all" || SCENARIO === "mobile")) entry.mobile = await scenarioMobile(browser, name);
    if (name === "chromium" && (SCENARIO === "all" || SCENARIO === "decoders")) entry.decoders = await scenarioDecoders(browser, name);
    if (SCENARIO === "all" || SCENARIO === "playback") entry.playback = await scenarioPlayback(browser, name);
    if (SCENARIO === "all" || SCENARIO === "hdr") entry.hdr = await scenarioHdr(browser, name);
    if (SCENARIO === "all" || SCENARIO === "subs") entry.subs = await scenarioSubs(browser, name);
    if (SCENARIO === "all" || SCENARIO === "sw") entry.sw = await scenarioSw(browser, name);
    if (SCENARIO === "all" || SCENARIO === "fallback") entry.fallback = await scenarioFallback(browser, name);
    if (SCENARIO === "all" || SCENARIO === "advanced") entry.advanced = await scenarioAdvancedSubs(browser, name);
  } catch (e) {
    check(`scenario ${name}`, false, e.message.split("\n")[0]);
  } finally {
    await browser.close().catch(() => {});
  }
  report[name] = entry;
}

await writeFile(join(OUT, "report.json"), JSON.stringify({ results, report }, null, 2));
const total = results.length;
const skipped = results.filter((r) => r.skipped).length;
const ok = results.filter((r) => r.ok).length;
console.log(`\n===== ${ok}/${total - skipped} checks OK, ${skipped} skipped (${OUT}/report.json) =====`);
if (failures) {
  console.log("FAILURES :");
  for (const r of results.filter((x) => x.ok === false)) console.log(` - [${r.name}] ${r.detail ?? ""}`);
}
process.exit(failures ? 1 : 0);
