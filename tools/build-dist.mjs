#!/usr/bin/env node
// tools/build-dist.mjs — build a self-contained static demo artifact.
//
// Layout kept from the repo because app/*.js imports ../packages/*:
//   dist/
//     app/            player UI, workers, fonts, flags, public samples.json
//     packages/       JS demuxers + WASM vendors (libass, bitmap, FFmpeg, ...)
//     index.html      redirects / to /app/ (so the bare origin works)
//     server.mjs      tiny static + Range + COOP/COEP server (dev/demo)
//     version.json    {version, commit, builtAt}
//     README.md, BROWSERS.md, LICENSE, THIRD_PARTY_NOTICES.md, CHANGELOG.md
//     LICENSES/       third-party license texts
//
// Not included: tests/, media/ (large/private), crates/, target/, .git,
// server/certs (the reverse proxy owns TLS), app/samples/samples.local.json
// (an empty list is written unless samples.demo.json exists).
//
// Usage:
//   node tools/build-dist.mjs            # VERSION from `git describe`
//   VERSION=v1.2.3 node tools/build-dist.mjs
import { cp, mkdir, rm, writeFile, access } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");

function git(args, fallback = "unknown") {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return fallback;
  }
}
function has(cmd) {
  try {
    execFileSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

const version = process.env.VERSION || git(["describe", "--tags", "--always", "--dirty"]);
const commit = git(["rev-parse", "--short=12", "HEAD"]);
const builtAt = new Date().toISOString();

// Build the optional Rust demuxer WASM (the JS fallback is used when absent).
// A clean CI runner should install wasm-pack + the wasm32 target; a dev
// checkout can reuse an existing packages/demux-wasm/web build.
const wasmDir = join(ROOT, "packages", "demux-wasm", "web");
if (has("wasm-pack") && await exists(join(ROOT, "crates", "mkv-demux", "Cargo.toml"))) {
  console.log("[dist] building demux WASM (wasm-pack)");
  // --out-dir is relative to the crate root, not the process cwd.
  execFileSync("wasm-pack", [
    "build", "crates/mkv-demux", "--target", "web",
    "--out-dir", "../../packages/demux-wasm/web",
  ], { cwd: ROOT, stdio: "inherit" });
}
if (!(await exists(join(wasmDir, "mpv_web_demux.js")))) {
  const msg = "[dist] demux WASM missing (wasm-pack not found or build failed)";
  if (process.env.REQUIRE_WASM === "1") {
    console.error(`${msg} — REQUIRE_WASM=1`);
    process.exit(1);
  }
  console.warn(`${msg} — JS demux fallback only`);
}

await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });

await cp(join(ROOT, "app"), join(DIST, "app"), {
  recursive: true,
  filter: (src) => !/[\\/]samples[\\/]samples\.local\.json$/.test(src),
});
await cp(join(ROOT, "packages"), join(DIST, "packages"), {
  recursive: true,
  filter: (src) => !/[\\/]demux-wasm[\\/]nodejs(?:[\\/]|$)/.test(src),
});
// Benchmark fixtures: downloaded by the benchmark page only when the
// real-player pipeline test runs, so they do not affect page load or timing.
const BENCH_FIXTURES = [
  "av-sync-10s.mkv",
  "mkv-sub-srt-ass.mkv",
  "hevc-sample.mkv",
  "hevc-1080p-sample.mkv",
  "avi-h264-aac.avi",
  "ts-h264-aac.ts",
  "ogg-opus.ogg",
  "flac-stereo.flac",
];
const benchFixtures = join(DIST, "app", "benchmark", "fixtures");
await mkdir(benchFixtures, { recursive: true });
for (const file of BENCH_FIXTURES) {
  await cp(join(ROOT, "tests", "fixtures", file), join(benchFixtures, file));
}
for (const file of ["index.html", "server.mjs", "README.md", "BROWSERS.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "CHANGELOG.md"]) {
  await cp(join(ROOT, file), join(DIST, file));
}
await cp(join(ROOT, "LICENSES"), join(DIST, "LICENSES"), { recursive: true });
// Optional demo sample list (public URLs). Kept outside git; the repo's
// app/samples/samples.local.json points at gitignored media files.
const demoSamples = join(ROOT, "samples.demo.json");
if (await exists(demoSamples)) {
  await cp(demoSamples, join(DIST, "app", "samples", "samples.local.json"));
} else {
  // Keep the app's optional local-samples fetch quiet on the demo (no 404).
  await writeFile(join(DIST, "app", "samples", "samples.local.json"), "[]\n");
}
await writeFile(join(DIST, "version.json"), JSON.stringify({
  version,
  commit,
  builtAt,
  source: "git.kytech.fr/Kylian/avera-wasm",
}, null, 2) + "\n");

const size = execFileSync("du", ["-sh", DIST], { encoding: "utf8" }).trim();
console.log(`[dist] ${version} (${commit}) → ${DIST} (${size})`);
console.log("[dist] deploy: tools/deploy-demo.sh dist <tag>");
