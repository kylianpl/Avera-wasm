// tests/e2e/run.mjs — tests de bout en bout navigateurs réels (Chromium + Firefox).
//
// Ce que ça vérifie (au-delà des tests unitaires) :
//  1. Le média se lit (frames réellement dessinées, pas d'écran noir).
//  2. Le rythme (fps) et les drops (stats du player + unicité des frames
//     enregistrées).
//  3. L'audio : présent, non silencieux, cadencé comme le média (beeps à
//     1 s / 4 s / 7 s sur la fixture de sync).
//  4. La synchro A/V : flashs vidéo vs onsets audio DANS le même
//     enregistrement (MediaRecorder canvas+audio) + dérive interne (avDrift).
//  5. Le seek : la lecture reprend et les frames continuent.
//  6. HDR : tone mapping vérifié numériquement (fixture PQ à niveaux connus).
//  7. Sous-titres : cue affichée à l'instant attendu.
//  8. Décodage logiciel (HEVC/WASM) : frames visibles (régression passée : noir).
//
// Usage :
//   node tests/e2e/run.mjs [--browser=chromium,firefox] [--outdir=/tmp/e2e]
//                          [--scenario=all|sync|playback|hdr|subs|sw|fallback]
//   (le serveur doit tourner : node server.mjs --port 8899)
// Playwright est un outil de test optionnel : chemin surchargeable via
// PLAYWRIGHT_CORE (fichier index.mjs), sinon résolution npm classique.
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

// Environnement sans sortie audio (headless) : on ne peut pas valider le son.
function skip(name, why) {
  results.push({ name, skipped: true, detail: why });
  console.log(`  [skip] ${name} — ${why}`);
}

async function audioAvailable(page) {
  const st = await page.evaluate(() => window.__e2e?.audioState?.() ?? null);
  return !!st && st.state === "running";
}

// ---------------------------------------------------------------- init script
// Injection AVANT les scripts de la page : tap audio + capture des messages
// des workers (stats du player) + neutralisation des gestes automatiques.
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

  // Tap audio : duplique tout ce qui va vers destination dans un
  // MediaStreamDestination (pour l'enregistrement E2E).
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
  // Volume UI par défaut = 1 % : le monter pour que le tap audio soit audible
  // (sinon toute mesure audio paraît silencieuse).
  await page.evaluate(() => {
    const v = document.getElementById("volumeControl");
    v.value = "1";
    v.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.click("#playStopButton");
  await page.waitForFunction(() => document.getElementById("currentTime").textContent !== "Loading...", null, { timeout: 10000 });
  // Le tap audio n'existe qu'après la connexion gainNode→destination.
  await page.waitForFunction(() => !!window.__tapDest?.stream, null, { timeout: 8000 }).catch(() => {});
}

async function startRecording(page, seconds, opts = {}) {
  return page.evaluate(async ({ seconds, switchAt }) => {
    const cap = window.__capture;
    if (!cap) throw new Error("mode capture absent (?capture=1)");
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

// Analyse vidéo : frames grises 32x18 → moyennes + hash (unicité/drops).
function analyzeVideo(webm) {
  // L'enregistrement canvas est VFR : les timestamps viennent de ffprobe
  // (pas d'index/25, qui fausserait toutes les mesures de temps).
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

// Analyse audio : f32 mono 48 kHz → onsets (fenêtres 20 ms > seuil).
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

// ---------------------------------------------------------------- scénarios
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
  if (!hasAudio) skip("audio (headless sans périphérique)", "AudioContext suspendu — son non testable ici");
  const rec = await startRecording(page, 9);
  const out = join(OUT, `${name}-sync.webm`);
  await saveRecording(rec.b64, out);
  const frames = analyzeVideo(out);
  const audio = analyzeAudio(out);
  const flashes = firstFlashes(frames).filter((t) => t > 0.2);
  check("enregistrement vidéo non vide", frames.length > 100, `${frames.length} frames`);
  check("frames non noires", frames.some((f) => f.mean > 100), `max mean=${Math.round(Math.max(...frames.map((f) => f.mean)))}`);
  check("flashs détectés (1 s / 4 s / 7 s)", flashes.length >= 3, `t=${flashes.map((t) => t.toFixed(2)).join(", ")}`);
  const gaps = flashes.slice(1).map((t, i) => t - flashes[i]);
  check("période des flashs ≈ 3 s", gaps.every((g) => Math.abs(g - 3) < 0.2), `écarts=${gaps.map((g) => g.toFixed(2)).join(", ")}`);
  if (hasAudio) {
    check("audio présent et non silencieux", !!audio && audio.peak > 0.05, audio ? `pic=${audio.peak.toFixed(3)} durée=${audio.duration.toFixed(1)}s` : "pas de piste audio");
  }
  if (hasAudio && audio) {
    const onsets = audio.onsets.filter((_, i) => i < 4);
    const og = onsets.slice(1).map((t, i) => t - onsets[i]);
    check("beeps détectés (espacement ≈ 3 s)", onsets.length >= 3 && og.every((g) => Math.abs(g - 3) < 0.2),
      `onsets=${onsets.map((t) => t.toFixed(2)).join(", ")}`);
    if (flashes.length && onsets.length) {
      // Le tap audio (MediaStreamDestination) est pris à la sortie du graphe,
      // SANS la latence de sortie ; le lecteur, lui, cale la vidéo sur le son
      // ENTENDU (getMediaTime soustrait outputLatency). On compense donc la
      // latence de sortie avant de juger la synchro.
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
      check("synchro A/V dans l'enregistrement (< 120 ms)", max < 0.12,
        `décalages=${offsets.map((o) => (o * 1000).toFixed(0) + "ms").join(", ")}` +
        ` (latence sortie ${latMs.toFixed(0)} ms compensée)`);
    }
  }
  const st = await statsFrom(page);
  if (hasAudio) {
    check("aucune dérive A/V > 100 ms signalée", st.driftMax < 100,
      st.driftSamples ? `${st.driftMax.toFixed(0)} ms sur ${st.driftSamples} mesures` : "aucune alerte (seuil 100 ms)");
  }
  check("aucune erreur console", errors.length === 0, errors.slice(0, 2).join(" | "));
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
  if (!hasAudio) skip("audio (headless sans périphérique)", "AudioContext suspendu — sync audio non testable ici");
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
  check("switch vers AC-3 effectué", /ac3/i.test(selected.text), `${selected.value}: ${selected.text}`);
  check("log [stream] audio → 2", logs.some((l) => /\[stream\] audio → 2/.test(l)), "");
  const frames = analyzeVideo(out);
  const audio = analyzeAudio(out);
  const flashes = firstFlashes(frames).filter((t) => t > 0.2);
  check("enregistrement vidéo non vide", frames.length > 100, `${frames.length} frames`);
  check("frames non noires", frames.some((f) => f.mean > 100), `max mean=${Math.round(Math.max(...frames.map((f) => f.mean)))}`);
  check("flashs 1/4/7 s présents après switch", flashes.length >= 3, `t=${flashes.map((t) => t.toFixed(2)).join(", ")}`);
  const afterSwitch = flashes.filter((t) => t > 2.5);
  check("flashs après le switch", afterSwitch.length >= 2, `t=${afterSwitch.map((t) => t.toFixed(2)).join(", ")}`);
  if (hasAudio && audio) {
    const onsets = audio.onsets.filter((_, i) => i < 5);
    check("audio présent et non silencieux après switch", audio.peak > 0.05, `pic=${audio.peak.toFixed(3)} durée=${audio.duration.toFixed(1)}s`);
    const postOnsets = onsets.filter((t) => t > 2.5);
    check("beeps après le switch", postOnsets.length >= 2, `onsets=${onsets.map((t) => t.toFixed(2)).join(", ")}`);
    if (afterSwitch.length && postOnsets.length) {
      const latMs = await page.evaluate(() => {
        const a = window.__e2e?.audioState?.();
        return a ? ((a.outputLatency ?? 0) + (a.baseLatency ?? 0)) * 1000 : 0;
      });
      const offsets = afterSwitch.map((f) => {
        const near = postOnsets.reduce((b, o) => (Math.abs(o - f) < Math.abs(b - f) ? o : b), postOnsets[0]);
        return near - f + latMs / 1000;
      });
      check("synchro A/V après switch (< 150 ms)", Math.max(...offsets.map(Math.abs)) < 0.15,
        `décalages=${offsets.map((o) => (o * 1000).toFixed(0) + "ms").join(", ")}` +
        ` (latence sortie ${latMs.toFixed(0)} ms compensée)`);
    }
  }
  await page.waitForTimeout(1500);
  const advanced = await page.evaluate(() => document.getElementById("currentTime").textContent);
  check("lecture toujours active après le switch", advanced !== "Loading..." && advanced !== "00:00", advanced);
  const after = await statsFrom(page);
  check("frames postées après le switch", after.posted > before.posted, `${before.posted} → ${after.posted}`);
  if (hasAudio) {
    check("aucune dérive A/V > 100 ms signalée après switch", after.driftMax < 100,
      after.driftSamples ? `${after.driftMax.toFixed(0)} ms sur ${after.driftSamples} mesures` : "aucune alerte (seuil 100 ms)");
  }
  check("aucune erreur console", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return { selected, flashes, audio: hasAudio ? { onsets: audio?.onsets ?? [] } : null, advanced };
}

async function scenarioNoSab(browser, name) {
  console.log(`\n== [${name}] absence de SharedArrayBuffer → video seul`);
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
  check("SAB absent: notice audio affichée", r.notice === "flex", r.notice);
  check("SAB absent: sélecteur audio désactivé", r.selDisabled === true, String(r.selDisabled));
  check("SAB absent: vidéo toujours décodée", r.vOut > 0, `${r.vOut} frames, t=${r.time}`);
  check("SAB absent: aucune erreur console", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return r;
}

async function scenarioUi(browser, name) {
  console.log(`\n== [${name}] UI overlay / réglages`);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    // The deliberate CORS probe below is expected to fail in the browser.
    if (/Cross-Origin Request Blocked|CORS request did not succeed|ERR_CONNECTION_REFUSED/i.test(m.text())) return;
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
  check("UI: volume par défaut à 100 %", initial.volume === "1", initial.volume);
  check("UI: pas de texte Loading", !/Loading/i.test(initial.current + initial.duration),
    `${initial.current}/${initial.duration}`);
  check("UI: source hors du lecteur", initial.sourceOutside === true, "");
  check("UI: pistes dans l'overlay", initial.tracksInside === true, "");
  check("UI: stats for nerds dans le menu", initial.statsButton === true, "");

  const stageBox = await page.locator("#playerStage").boundingBox();
  const centerX = stageBox.x + stageBox.width / 2;
  const centerY = stageBox.y + stageBox.height / 2;
  await page.mouse.click(centerX, centerY);
  await page.waitForTimeout(500);
  const playingAfterClick = await page.evaluate(() =>
    document.querySelector(".player-shell").classList.contains("is-playing"));
  check("UI: clic simple lecture/pause", playingAfterClick === true, String(playingAfterClick));

  await page.mouse.move(centerX, centerY);
  await page.waitForTimeout(200);
  await page.click("#tracksButton");
  await page.waitForTimeout(200);
  await page.mouse.click(centerX, centerY);
  await page.waitForTimeout(400);
  const stillPlaying = await page.evaluate(() =>
    document.querySelector(".player-shell").classList.contains("is-playing"));
  check("UI: menu ouvert bloque le clic play/pause", stillPlaying === true, String(stillPlaying));
  await page.keyboard.press("Escape");

  await page.evaluate(() => {
    const v = document.getElementById("volumeControl");
    v.value = "0.5";
    v.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.locator("#volumeControl").hover();
  await page.mouse.wheel(0, -120);
  await page.waitForTimeout(150);
  const wheelVolume = await page.evaluate(() => document.getElementById("volumeControl").value);
  check("UI: molette sur le volume", wheelVolume === "0.55", wheelVolume);

  await page.mouse.move(5, 5);
  await page.waitForTimeout(3000);
  const hidden = await page.evaluate(() => {
    const o = document.getElementById("playerOverlay");
    return { op: getComputedStyle(o).opacity, vis: getComputedStyle(o).visibility };
  });
  check("UI: contrôles masqués après inactivité", hidden.op === "0" && hidden.vis === "hidden",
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
  check("UI: contrôles + curseur masqués après 5 s", !idle.controls && idle.cursor,
    `controls=${idle.controls} cursor=${idle.cursor}`);
  await page.mouse.move(centerX + 2, centerY + 2);
  await page.waitForTimeout(200);
  const wake = await page.evaluate(() => ({
    controls: document.querySelector(".player-shell").classList.contains("controls-visible"),
    cursor: document.getElementById("playerStage").classList.contains("hide-cursor"),
  }));
  check("UI: mouvement réaffiche contrôles + curseur", wake.controls && !wake.cursor,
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
  check("UI: stats épinglée en haut à gauche", statsPinned.open && statsPinned.topLeft,
    JSON.stringify(statsPinned));
  check("UI: stats a fermer + PiP", statsPinned.close && statsPinned.pip,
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
  check("UI: stats a 4 graphiques (A/V, RAM, queues, DL)",
    graphUi.graphs === 4 &&
      /A\/V drift/i.test(graphUi.text) &&
      /JS heap/i.test(graphUi.text) &&
      /Packet queues/i.test(graphUi.text) &&
      /Download/i.test(graphUi.text),
    `graphs=${graphUi.graphs}`);
  check("UI: historique des graphiques alimenté",
    (graphUi.hist.av ?? 0) > 1 && (graphUi.hist.bw ?? 0) > 1,
    JSON.stringify(graphUi.hist));
  check("UI: courbes dessinées", graphUi.lines >= 2, `${graphUi.lines} polylines`);
  await page.mouse.click(5, 5);
  await page.waitForTimeout(300);
  const statsStill = await page.evaluate(() =>
    document.getElementById("statsPanel").classList.contains("open"));
  check("UI: stats reste après clic extérieur", statsStill === true, String(statsStill));
  await page.keyboard.press("Escape");
  const statsAfterEsc = await page.evaluate(() =>
    document.getElementById("statsPanel").classList.contains("open"));
  check("UI: Échap ferme les stats", statsAfterEsc === false, String(statsAfterEsc));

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
    check("UI: stats PiP = stats uniquement",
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
    check("UI: stats revient après fermeture du PiP",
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
  check("UI: qualité vidéo simplifiée", /720p/.test(tracks.video) && !/Video Stream/i.test(tracks.video), tracks.video.slice(0, 80));
  check("UI: audio simplifié + langues", /5\.1 surround/.test(tracks.audio) && /English/.test(tracks.audio) && /French/.test(tracks.audio), tracks.audio.slice(0, 120));
  check("UI: drapeaux audio en image", tracks.flags.includes("./flags/gb.svg") && tracks.flags.includes("./flags/fr.svg") && tracks.flagWidths.every((w) => w > 0), `${tracks.flags.join(", ")} (${tracks.flagWidths.join(",")})`);
  check("UI: sous-titre forcé typé", /Forced/.test(tracks.subs), tracks.subs.slice(0, 120));
  check("UI: infos techniques cachées", tracks.techDisplay === "none", String(tracks.techDisplay));
  await page.keyboard.down("Shift");
  const techShift = await page.evaluate(() => getComputedStyle(document.querySelector("#videoTracks .track-tech")).display);
  await page.keyboard.up("Shift");
  check("UI: Shift affiche les détails", techShift === "block", String(techShift));

  await openPlayer(page, FIX("av-sync-chapters.mkv"), "&capture=1");
  const barBox = await page.locator("#progressBar").boundingBox();
  await page.mouse.move(barBox.x + barBox.width * 0.55, barBox.y + 3);
  await page.waitForTimeout(200);
  const chapterUi = await page.evaluate(() => ({
    markers: document.querySelectorAll(".chapter-marker").length,
    tip: document.getElementById("timeTooltip")?.textContent ?? "",
    show: document.getElementById("timeTooltip")?.classList.contains("show"),
  }));
  check("UI: chapitres sur la timeline", chapterUi.markers === 3, `${chapterUi.markers} marqueurs`);
  check("UI: bulle timestamp + chapitre", chapterUi.show && /Middle/.test(chapterUi.tip), chapterUi.tip);

  // MP4 (chpl Nero) : mêmes marqueurs, et la piste texte `chap` ne doit pas
  // apparaître comme un sous-titre.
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
  check("UI: chapitres MP4 (chpl)", mp4Ui.markers === 3 && /Middle/.test(mp4Ui.tip),
    `${mp4Ui.markers} marqueurs · ${mp4Ui.tip}`);
  check("UI: piste chap MP4 masquée", mp4Ui.subs === 1 && mp4Ui.tracks === 1,
    `subs=${mp4Ui.subs} audio=${mp4Ui.tracks}`);

  // Firefox traduit Shift+molette en scroll horizontal ; le panneau doit
  // quand même défiler verticalement pendant que Shift révèle les détails.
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
  check("UI: Shift + molette scrolle les pistes",
    shiftScroll.sh > shiftScroll.ch && shiftScroll.top > 0,
    `top=${Math.round(shiftScroll.top)} sh=${shiftScroll.sh} ch=${shiftScroll.ch}`);

  // Seek après EOF : le worker seek bien, mais l'UI ne tourne plus quand la
  // lecture est arrêtée ; le clic doit refléter la position immédiatement.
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
  check("UI: seek après EOF affiche la position", /^00:0[12]$/.test(eofSeek.time),
    `${eofSeek.time} playing=${eofSeek.playing}`);
  await page.click("#playStopButton");
  await page.waitForTimeout(700);
  const eofPlay = await page.evaluate(() => ({
    time: document.getElementById("currentTime")?.textContent ?? "",
    playing: document.querySelector(".player-shell").classList.contains("is-playing"),
  }));
  check("UI: lecture reprend après seek EOF", eofPlay.playing && eofPlay.time !== "00:00",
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
  check("UI: stats for nerds ouvre le panneau",
    statsUi.open && statsUi.rows >= 12 && statsUi.aria === "true",
    `${statsUi.rows} lignes aria=${statsUi.aria}`);
  check("UI: stats for nerds contient les compteurs",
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
  check("UI: storyboard sidecar au survol",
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
  check("UI: drag timeline seek", dragUi.playing && dragUi.seconds >= 45 && dragUi.seconds <= 55,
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
  check("UI: taille/position des sous-titres",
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
  check("UI: réglage A/V sync",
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
  check("UI: bouton Picture-in-Picture cohérent",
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
    check("UI: Picture-in-Picture actif (Document PiP)", pipOn, String(pipOn));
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
  check("UI: fichier local via picker",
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
  check("UI: warning CORS + NoCORS",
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
  check("UI: drag & drop fichier local", /drop-test\.mkv/.test(dropUi), dropUi);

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
  check("UI: mobile sans débordement",
    mobile.scroll <= mobile.width && mobile.rowBottom <= mobile.stageBottom + 1,
    `scroll=${mobile.scroll}/${mobile.width} controls=${mobile.rowBottom}/${mobile.stageBottom}`);

  check("UI: aucune erreur console", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return initial;
}

async function scenarioTroubleshoot(browser, name) {
  console.log(`\n== [${name}] page de dépannage navigateur`);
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
  check("dépannage: Chromium 90 bloqué", v.badge === "Blocked" && /too old/i.test(v.title), `${v.badge} ${v.title}`);
  check("dépannage: guide Fedora/RPM Fusion", /rpmfusion|chromium-freeworld/i.test(v.text), v.text.slice(0, 120));
  check("dépannage: H.264 détecté", /H\.264/.test(v.features) && /supported/i.test(v.features), v.features.slice(0, 100));

  await open("browser=ladybird&distro=arch");
  v = await verdict();
  check("dépannage: Ladybird HEVC software only", v.badge === "Warning" && /Ladybird/i.test(v.title) && /HEVC/i.test(v.text), `${v.badge} ${v.title}`);
  check("dépannage: liens upstream Ladybird", v.links.some((h) => /issues\/16/.test(h)), v.links.join(", "));

  await open("browser=firefox&distro=arch&version=153");
  v = await verdict();
  check("dépannage: Firefox HEVC -> préf", v.badge === "Warning" && /dom\.media\.webcodecs\.h265\.enabled/.test(v.text), `${v.badge} ${v.title}`);

  await open("browser=chromium&distro=arch&gpu=amd&session=wayland");
  const guide = await page.evaluate(() => ({
    hidden: document.getElementById("hevcGuideCard").classList.contains("hidden"),
    title: document.getElementById("guideTitle").textContent,
    steps: document.querySelectorAll("#guideSteps .step").length,
    text: document.getElementById("guideSteps").innerText,
    anim: document.getElementById("guideAnimation").classList.contains("hidden"),
  }));
  check("dépannage: guide Chromium HEVC interactif",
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
  check("dépannage: guide Firefox + WebP animé",
    !fguide.hidden && fguide.anim === false && fguide.img > 0 &&
      /dom\.media\.webcodecs\.h265\.enabled/.test(fguide.text),
    `anim=${fguide.anim} img=${fguide.img}`);

  await page.goto(`${BASE}/app/webkitgtk-sab.html`, { waitUntil: "load", timeout: 30000 });
  const tutorial = await page.evaluate(() => document.body.innerText);
  check("tuto WebKitGTK SAB: commande JSC", tutorial.includes("JSC_useSharedArrayBuffer=true") && /epiphany/i.test(tutorial), "");
  check("tuto WebKitGTK SAB: lien upstream", tutorial.includes("269208"), "");

  check("dépannage: aucune erreur console", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return { last: v };
}

async function scenarioPlayback(browser, name) {
  console.log(`\n== [${name}] lecture + seek + rythme (beta-60s.mkv)`);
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
  // Le seek peut prendre > 1 s (préroll) : attendre que l'horloge saute.
  await page.waitForFunction(() => {
    const t = document.getElementById("currentTime").textContent;
    const [m, s] = t.split(":").map(Number);
    return m * 60 + s > 20;
  }, null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(800);
  const after = await statsFrom(page);
  const noticeHidden = await page.evaluate(() =>
    getComputedStyle(document.getElementById("codecNotice")).display === "none");
  check("notice logicielle masquée en WebCodecs", noticeHidden && after.vDec === "webcodecs",
    `vDec=${after.vDec}`);
  const fixHidden = await page.evaluate(() =>
    getComputedStyle(document.getElementById("codecFixButton")).display === "none");
  check("bouton How to fix masqué hors HEVC", fixHidden, "");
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
  check("frames enregistrées", frames.length > 100, `${frames.length} frames`);
  check("contenu réel (frames distinctes)", unique / frames.length > 0.5, `${unique}/${frames.length} uniques`);
  check("pas de freeze > 500 ms", freezes.length === 0, freezes.map((f) => `@${f.at.toFixed(1)}s ${f.dur.toFixed(1)}s`).join(", "));
  check("rendu non noir", Math.max(...frames.map((f) => f.mean)) > 20, `max=${Math.max(...frames.map((f) => f.mean)).toFixed(0)}`);
  check("frames postées au render", before.posted > 50, `${before.posted} postées, ${before.drawn} dessinées`);
  // Ce qui compte visuellement : les frames décodées finissent-elles à
  // l'écran ? (staleDropped compte les sauts de rattrapage quand le décode
  // est légèrement en retard : ce n'est pas une perte de frame.)
  check("frames décodées réellement affichées (≥ 85 %)", before.vOut === 0 || before.posted / before.vOut >= 0.85,
    `${before.posted} affichées / ${before.vOut} décodées (${before.staleDropped} rattrapages)`);
  if (await audioAvailable(page)) {
    check("dérive < 100 ms", before.driftMax < 100, `${before.driftMax.toFixed(0)} ms`);
  } else {
    skip("dérive A/V", "audio indisponible (headless)");
  }
  const seeked = await page.evaluate(() => document.getElementById("currentTime").textContent);
  check("seek effectif (~42 s)", /:4[0-9]|:3[5-9]/.test(seeked), `t=${seeked}`);
  check("reprise après seek (nouvelles frames)", after.posted > before.posted, `${before.posted} → ${after.posted}`);
  check("aucune erreur console", errors.length === 0, errors.slice(0, 2).join(" | "));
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
  check("tone mapping actif (log [hdr])", logs.some((l) => l.includes("[hdr] stream pq")),
    logs.find((l) => l.includes("[hdr] stream pq")) ?? "absent");
  // 100 nits PQ → ~204 (sRGB), 1000 nits → ~253 ; sans mapping : 130/192.
  check("100 nits mappés (~180-230)", px.left > 180 && px.left < 235, `gauche=${px.left.toFixed(0)}`);
  check("1000 nits mappés (~235-255)", px.right > 235, `droite=${px.right.toFixed(0)}`);
  check("mapping effectif (pas 130/192 bruts)", px.left > 160 && px.right > 200, `${px.left.toFixed(0)}/${px.right.toFixed(0)}`);
  await ctx.close();
  return px;
}

async function scenarioSubs(browser, name) {
  console.log(`\n== [${name}] sous-titres (mkv-sub-srt-ass.mkv)`);
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await ctx.newPage();
  await page.addInitScript(INIT);
  await openPlayer(page, FIX("mkv-sub-srt-ass.mkv"));
  const opts = await page.$$eval("#subtitleStream option", (os) => os.map((o) => o.textContent));
  check("pistes sous-titres listées", opts.length >= 3, opts.join(" | "));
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
  check("cue SRT affichée après seek", txt.includes("Hello world"), JSON.stringify(txt));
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
  check("ASS: renderer libass actif", assUi.canvas && assUi.mode === "ass",
    `ink=${assUi.ink} mode=${assUi.mode}`);
  check("ASS: overlay texte masqué", assUi.text === "none", assUi.text);
  await ctx.close();
  return { txt, assUi };
}

async function scenarioAdvancedSubs(browser, name) {
  console.log(`\n== [${name}] sous-titres ASS (libass) + PGS bitmap`);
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
  check("ASS: libass rend une frame", assIdx >= 0 && assUi.canvas && assUi.ink > 0 && assUi.mode === "ass",
    `idx=${assIdx} ink=${assUi.ink} mode=${assUi.mode}`);
  const r0 = await page.evaluate(() => window.__advancedSubtitleRenders ?? 0);
  await page.waitForTimeout(1000);
  const r1 = await page.evaluate(() => window.__advancedSubtitleRenders ?? 0);
  check("ASS: rendu ~60 fps (rAF, pas 10 fps)", r1 - r0 >= 40,
    `${r1 - r0} frames/s`);
  check("ASS: overlay texte masqué", assUi.text === "none", assUi.text);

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
  check("PGS: bitmap rendu", pgsIdx >= 0 && pgsUi.canvas && pgsUi.ink > 0 && pgsUi.mode === "bitmap",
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
  check("VobSub: bitmap rendu", vobIdx >= 0 && vobUi.ink > 0 && vobUi.mode === "bitmap",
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
  check("ASS japonais: police embarquée chargée", jpIdx >= 0 && jpUi.fonts >= 3 && jpUi.ink > 0,
    `idx=${jpIdx} fonts=${jpUi.fonts} ink=${jpUi.ink}`);

  check("sous-titres avancés: aucune erreur console", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return { assUi, pgsUi };
}

async function scenarioFallback(browser, name) {
  console.log(`\n== [${name}] fallbacks logiciels AAC/Opus + H.264`);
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
  check("fallback H.264 WASM: frames", h264.vDec === "wasm" && h264.vOut >= 10,
    `vDec=${h264.vDec} out=${h264.vOut} fed=${h264.vFed}`);
  check("fallback AAC WASM: audio", h264.aOut >= 10,
    `aOut=${h264.aOut} aFed=${h264.aFed}`);

  await openPlayer(page, FIX("mkv-vp9-opus.mkv"), "&fallback=1&capture=1");
  await play(page);
  await page.waitForTimeout(1600);
  const opus = await statsFrom(page);
  check("fallback Opus WASM: audio", opus.aOut >= 10,
    `aOut=${opus.aOut} aFed=${opus.aFed}`);
  check("fallback: VP9 reste WebCodecs", opus.vDec === "webcodecs",
    `vDec=${opus.vDec}`);

  check("fallback: aucune erreur console", errors.length === 0, errors.slice(0, 2).join(" | "));
  await ctx.close();
  return { h264, opus };
}

async function scenarioSw(browser, name) {
  console.log(`\n== [${name}] décodage logiciel HEVC (hevc-sample.mkv)`);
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
  check("libde265 utilisé", logs.some((l) => l.includes("libde265")), "");
  check("image SW visible (non noire, contrastée)", px.mean > 10 && px.std > 8,
    `moyenne=${px.mean.toFixed(0)} écart-type=${px.std.toFixed(0)}`);
  check("notice décodage logiciel affichée", notice.visible, notice.text.slice(0, 90));
  check("notice explique HEVC/WASM", /HEVC/i.test(notice.text) && /software/i.test(notice.text), notice.text.slice(0, 120));
  const st = await statsFrom(page);
  check("stats: décodeur WASM annoncé", st.vDec === "wasm", String(st.vDec));
  await page.click("#codecFixButton");
  const dialog = await page.evaluate(() => {
    const d = document.getElementById("codecFixDialog");
    return {
      open: !!d && d.open,
      text: d?.innerText ?? "",
    };
  });
  check("bouton How to fix ouvre l'aide", dialog.open, "");
  check("aide Firefox: pref h265", dialog.text.includes("dom.media.webcodecs.h265.enabled"), "");
  check("aide LibreWolf: RFP + WebCodecs", dialog.text.includes("privacy.resistFingerprinting.exemptedDomains") && dialog.text.includes("-WebCodecs"), "");
  await page.click("#codecFixClose");
  const dialogClosed = await page.evaluate(() => !document.getElementById("codecFixDialog").open);
  check("aide refermable", dialogClosed, "");
  await page.click("#codecNoticeClose");
  const dismissed = await page.evaluate(() => getComputedStyle(document.getElementById("codecNotice")).display === "none");
  check("notice refermable", dismissed, "");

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
    `moyenne=${rawPx.mean.toFixed(0)} écart-type=${rawPx.std.toFixed(0)}`);
  check("raw RGBA: décodeur WASM", rawStats.vDec === "wasm", String(rawStats.vDec));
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
    check(`lancement ${name}`, false, e.message.split("\n")[0]);
    continue;
  }
  const entry = {};
  try {
    if (SCENARIO === "all" || SCENARIO === "sync") entry.sync = await scenarioSync(browser, name);
    if (SCENARIO === "all" || SCENARIO === "switch") entry.switch = await scenarioSwitch(browser, name);
    if (SCENARIO === "all" || SCENARIO === "troubleshoot") entry.troubleshoot = await scenarioTroubleshoot(browser, name);
    if (SCENARIO === "all" || SCENARIO === "nosab") entry.nosab = await scenarioNoSab(browser, name);
    if (SCENARIO === "all" || SCENARIO === "ui") entry.ui = await scenarioUi(browser, name);
    if (SCENARIO === "all" || SCENARIO === "playback") entry.playback = await scenarioPlayback(browser, name);
    if (SCENARIO === "all" || SCENARIO === "hdr") entry.hdr = await scenarioHdr(browser, name);
    if (SCENARIO === "all" || SCENARIO === "subs") entry.subs = await scenarioSubs(browser, name);
    if (SCENARIO === "all" || SCENARIO === "sw") entry.sw = await scenarioSw(browser, name);
    if (SCENARIO === "all" || SCENARIO === "fallback") entry.fallback = await scenarioFallback(browser, name);
    if (SCENARIO === "all" || SCENARIO === "advanced") entry.advanced = await scenarioAdvancedSubs(browser, name);
  } catch (e) {
    check(`scénario ${name}`, false, e.message.split("\n")[0]);
  } finally {
    await browser.close().catch(() => {});
  }
  report[name] = entry;
}

await writeFile(join(OUT, "report.json"), JSON.stringify({ results, report }, null, 2));
const total = results.length;
const skipped = results.filter((r) => r.skipped).length;
const ok = results.filter((r) => r.ok).length;
console.log(`\n===== ${ok}/${total - skipped} vérifications OK, ${skipped} ignorées (${OUT}/report.json) =====`);
if (failures) {
  console.log("ÉCHECS :");
  for (const r of results.filter((x) => x.ok === false)) console.log(` - [${r.name}] ${r.detail ?? ""}`);
}
process.exit(failures ? 1 : 0);
