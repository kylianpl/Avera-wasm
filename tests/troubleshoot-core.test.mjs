import test from "node:test";
import assert from "node:assert/strict";
import {
  detectBrowser, detectOs, compareVersions, normalizeFeatures, diagnose,
  detectGpu, hevcGuide,
} from "../app/troubleshoot-core.mjs";

const FEATURES = (over = {}) => ({
  videoDecoder: true,
  audioDecoder: true,
  videoFrame: true,
  h264: true,
  hevc: false,
  av1: true,
  sab: true,
  coi: true,
  webgl2: true,
  ...over,
});

const run = (browser, over = {}, extra = {}) =>
  diagnose({ browser, distro: "arch", version: "153", features: FEATURES(over), ...extra });

test("detectBrowser: Firefox, Epiphany, Safari, Ladybird, Chromium forks", () => {
  assert.equal(detectBrowser("Mozilla/5.0 (X11; Linux x86_64; rv:153.0) Gecko/20100101 Firefox/153.0").browser, "firefox");
  assert.equal(
    detectBrowser("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15 Epiphany/51.3").browser,
    "epiphany",
  );
  assert.equal(
    detectBrowser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15").browser,
    "safari",
  );
  assert.equal(detectBrowser("Mozilla/5.0 (X11; Linux x86_64) Ladybird/2026.50.1 AppleWebKit/537.36").browser, "ladybird");
  assert.equal(detectBrowser("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36 OPR/142.0.0.0").browser, "opera");
  assert.equal(detectBrowser("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36 Vivaldi/8.3").browser, "vivaldi");
});

test("detectOs and compareVersions", () => {
  assert.equal(detectOs("Mozilla/5.0 (X11; Linux x86_64)"), "linux");
  assert.equal(detectOs("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), "windows");
  assert.equal(detectOs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"), "macos");
  assert.ok(compareVersions("153.0", "130") > 0);
  assert.ok(compareVersions("128.14", "130") < 0);
  assert.ok(compareVersions("130.0.1", "130") > 0);
});

test("normalizeFeatures accepts booleans and probe strings", () => {
  const f = normalizeFeatures({ videoDecoder: "function", h264: true, hevc: "no VideoDecoder", sab: "function" });
  assert.equal(f.videoDecoder, true);
  assert.equal(f.h264, true);
  assert.equal(f.hevc, false);
  assert.equal(f.sab, true);
});

test("Ladybird: HEVC through software fallback, H.264 unsupported", () => {
  const r = run("ladybird", { videoDecoder: false, audioDecoder: false, videoFrame: false, h264: false, hevc: false });
  assert.equal(r.severity, "warn");
  assert.match(r.title, /Ladybird/i);
  assert.match(r.summary, /WebCodecs/i);
  assert.match(r.summary, /HEVC/i);
});

test("old Firefox and ESR 128 ask to update", () => {
  for (const v of ["115", "128.14"]) {
    const r = run("firefox", { videoDecoder: false, videoFrame: false, h264: false }, { version: v });
    assert.equal(r.severity, "blocked");
    assert.match(r.summary, /predates WebCodecs|too old/i);
  }
  const esr = run("esr", { videoDecoder: false, videoFrame: false, h264: false }, { version: "128" });
  assert.equal(esr.severity, "blocked");
});

test("Firefox HEVC missing: warning with the hidden pref", () => {
  const r = run("firefox", {}, { version: "153" });
  assert.equal(r.severity, "warn");
  assert.ok(r.steps.some((s) => s.kind === "prefs" && s.value.includes("dom.media.webcodecs.h265.enabled = true")));
});

test("Firefox HEVC available: OK", () => {
  const r = run("firefox", { hevc: true }, { version: "153" });
  assert.equal(r.severity, "ok");
});

test("LibreWolf/RFP: WebCodecs hidden, per-site exemption documented", () => {
  const r = run("librewolf", { videoDecoder: false, audioDecoder: false, videoFrame: false, h264: false, hevc: false }, { version: "161" });
  assert.equal(r.severity, "blocked");
  assert.match(r.title, /Fingerprinting/i);
  assert.ok(r.steps.some((s) => s.kind === "prefs" && s.value.includes("privacy.resistFingerprinting.exemptedDomains")));
  assert.ok(r.steps.some((s) => s.kind === "prefs" && s.value.includes("-WebCodecs")));
});

test("Floorp/Zen default: HEVC pref needed", () => {
  for (const b of ["floorp", "zen"]) {
    const r = run(b, {}, { version: "162" });
    assert.equal(r.severity, "warn");
    assert.ok(r.steps.some((s) => s.kind === "prefs" && s.value.includes("h265")));
  }
});

test("Waterfox default: HEVC OK", () => {
  const r = run("waterfox", { hevc: true }, { version: "153" });
  assert.equal(r.severity, "ok");
});

test("Chromium/Opera/Vivaldi: HEVC missing -> WASM warning", () => {
  for (const b of ["chromium", "opera", "vivaldi", "angelfish"]) {
    const r = run(b, {}, { version: "159" });
    assert.equal(r.severity, "warn");
    assert.match(r.title, /HEVC/i);
  }
});

test("old Chromium asks to update", () => {
  const r = run("chromium", { hevc: false }, { version: "90" });
  assert.equal(r.severity, "blocked");
  assert.match(r.summary, /Chromium 90/);
});

test("Fedora codec guidance includes RPM Fusion and the Chromium caveat", () => {
  const ff = run("firefox", { h264: false }, { version: "153", distro: "fedora" });
  assert.equal(ff.severity, "warn");
  assert.ok(ff.steps.some((s) => s.kind === "command" && s.value.includes("rpmfusion-free-release")));
  assert.ok(ff.steps.some((s) => s.kind === "command" && s.value.includes("ffmpeg-free ffmpeg")));

  const cr = run("chromium", { h264: false }, { version: "159", distro: "fedora" });
  assert.ok(cr.steps.some((s) => s.kind === "command" && /dnf upgrade chromium|Flathub|Google Chrome/i.test(s.value)));
  assert.ok(cr.steps.some((s) => s.text && /chromium-freeworld was retired/i.test(s.text)));

});

test("Windows HEVC guidance distinguishes Chrome (D3D11VA) from Edge/Firefox (MFT)", () => {
  const chrome = run("chrome", { hevc: false }, { version: "158", distro: "windows" });
  assert.ok(chrome.steps.some((s) => /D3D11VA|hardware HEVC/i.test(s.text || "")));
  const edge = run("edge", { hevc: false }, { version: "158", distro: "windows" });
  assert.ok(edge.steps.some((s) => /HEVC Video Extensions|Media Foundation/i.test(s.text || "")));
  const ff = run("firefox", { hevc: false }, { version: "161", distro: "windows" });
  assert.ok(ff.steps.some((s) => /dom\.media\.webcodecs\.h265\.enabled/.test(s.value || "")));
  assert.ok(ff.steps.some((s) => /Media Foundation|HEVC Video Extensions/i.test(s.text || "")));
});

test("WebKitGTK without SAB degrades to video-only with the JSC workaround", () => {
  const r = run("webkitgtk", { sab: false }, { version: "2.54" });
  assert.equal(r.severity, "warn");
  assert.match(r.title, /video-only/i);
  assert.ok(r.steps.some((s) => s.kind === "command" && s.value.includes("JSC_useSharedArrayBuffer=true")));
});

test("WebKitGTK with SAB and codecs is OK", () => {
  const r = run("webkitgtk", { hevc: true }, { version: "2.54" });
  assert.equal(r.severity, "ok");
});

test("Safari thresholds and AudioDecoder fallback", () => {
  const old = run("safari", {}, { version: "16.3", distro: "macos" });
  assert.equal(old.severity, "blocked");
  const audio = run("safari", { audioDecoder: false, hevc: true }, { version: "17.3", distro: "macos" });
  assert.equal(audio.severity, "warn");
  assert.match(audio.title, /audio/i);
  const ok = run("safari", { hevc: true }, { version: "18.0", distro: "macos" });
  assert.equal(ok.severity, "ok");
});

test("unknown browser without WebCodecs is blocked", () => {
  const r = run("other", { videoDecoder: false, videoFrame: false, h264: false }, { version: "1" });
  assert.equal(r.severity, "blocked");
  assert.match(r.title, /WebCodecs/i);
});

test("detectGpu: vendor strings", () => {
  assert.equal(detectGpu("ANGLE (Intel, Mesa Intel(R) UHD Graphics 620, OpenGL 4.6)"), "intel");
  assert.equal(detectGpu("AMD Radeon RX 6800 (radeonsi, navi21)"), "amd");
  assert.equal(detectGpu("NVIDIA GeForce RTX 4070/PCIe/SSE2"), "nvidia");
  assert.equal(detectGpu("llvmpipe (LLVM 18.1, 256 bits)"), "software");
  assert.equal(detectGpu(""), "other");
});

test("hevcGuide: Chromium Linux gets packages, verification and flags", () => {
  const g = hevcGuide({ browser: "chromium", distro: "arch", gpu: "amd", session: "wayland" });
  assert.match(g.title, /Chromium HEVC/i);
  assert.ok(g.steps.some((s) => s.kind === "command" && /libva-mesa-driver/.test(s.value)));
  assert.ok(g.steps.some((s) => s.kind === "command" && /VAProfileHEVCMain/.test(s.value)));
  assert.ok(g.steps.some((s) => s.kind === "command" && /VaapiVideoDecodeLinuxGL/.test(s.value)));
  assert.ok(g.steps.some((s) => /chrome:\/\/gpu/.test(s.value || "")));
});

test("hevcGuide: Firefox Linux gets the pref and animation", () => {
  const g = hevcGuide({ browser: "firefox", distro: "fedora", gpu: "intel" });
  assert.match(g.title, /Firefox HEVC/i);
  assert.ok(g.steps.some((s) => s.kind === "prefs" && /media\.hevc\.enabled/.test(s.value)));
  assert.ok(g.steps.some((s) => s.kind === "prefs" && /dom\.media\.webcodecs\.h265\.enabled/.test(s.value)));
  assert.equal(g.animation, "./hevc-about-config.webp");
});

test("hevcGuide: outside Linux/browser scope returns null", () => {
  assert.equal(hevcGuide({ browser: "chromium", distro: "windows", gpu: "intel" }), null);
  assert.equal(hevcGuide({ browser: "safari", distro: "macos", gpu: "other" }), null);
});
