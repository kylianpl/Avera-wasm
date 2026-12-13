# Changelog

All notable changes to AVera Player. This project follows semantic
versioning once it reaches 1.0; while it is 0.x, minor releases may contain
breaking changes.

## [0.2.9] — 2026-12-13

### Added

- **Opt-in threaded software HEVC decoder (#45).** A pthread-enabled
  libde265 build (`packages/sw-decode/vendor/libde265-threaded/`, Emscripten
  `-pthread`, bounded 4-worker pool) is selected by the new decoder controls
  or `?hevcThreads=1..4` when the page is cross-origin isolated and
  `SharedArrayBuffer` is available. The single-thread build remains the
  default and the automatic fallback. Decoder microbenchmarks: 1080p 8-bit
  36.5→98.8 fps (2.71×), 4K 10-bit 8.5→20.7 fps (2.44×) at 4 threads in
  Chromium, pixel-identical output; 4K is still not real-time. See
  `vendor/libde265-threaded/BUILD.md` for the recipe and browser requirements.
- **Decoder controls in the player.** Video and audio can independently use
  **WebCodecs HW**, **WebCodecs SW** or **WASM**. HEVC WASM exposes a
  **0–4 thread** selector. Choices persist in localStorage and are also
  available as `?vdec=hw|sw|wasm`, `?adec=hw|sw|wasm` and
  `?hevcThreads=0..4`; changing a select reloads the player. The old
  `?sw`/`?fallback` flags still work.
- **Benchmark page: WASM HEVC threads.** A decoder-only microbenchmark
  decodes the same 1080p HEVC access units with the single-thread module and
  the 4-worker pthread build, excluding module load and warmup, and reports
  decode fps + speedup. On the reference machine: 62→133–141 fps
  (≈2.1–2.3×).

### Tests

- 160/160 unit tests, 286/286 E2E checks (+3 skipped).
- New E2E decoder scenario: WebCodecs SW video + WASM audio, WASM HEVC with
  2 worker threads, thread selector enabled/disabled states.
- Benchmark run verified in Chromium: 1080p HEVC single-thread 62.2 fps,
  4 threads 133–141 fps (≈2.1–2.3×).

## [0.2.8] — 2026-12-13

### Changed

- **Play/pause button styling.** It now uses the same square, bordered,
  translucent style as the other control icons instead of the accent
  pill/circle. Focus/hover states match the rest of the overlay.
- **Volume control.** The single volume icon now has three states: crossed
  at 0 %/mute, one wave at ≤ 50 %, two waves above 50 %. On compact screens
  the icon stays inline next to play (no second full-width volume row). On
  devices with a fine pointer, hovering/focusing the icon reveals a vertical
  slider above it; touch-only devices never show a slider and only toggle
  mute. Volume/mute persistence is unchanged.
- **Android tap highlight.** Disabled the default blue/grey
  `-webkit-tap-highlight-color` on the player surface, which Brave/Chrome
  Android painted when tapping the video canvas.

### Tests

- 159/159 unit tests, 274/274 E2E checks (+3 skipped).
- New checks: compact + mouse vertical slider on hover, touch-only no slider,
  volume icon levels (high/low/muted), disabled tap highlight.

## [0.2.7] — 2026-12-13

### Added

- **Media Session API.** The player now publishes title/artist/album and
  artwork to the OS, handles play/pause/stop/seekbackward/seekforward/seekto
  from media keys, lock screens, notifications and headsets, and updates
  `playbackState`/position state. Feature-detected; no-op where unsupported.
- **Screen Wake Lock.** A screen wake lock is held while playback is active,
  released on pause/stop/page hide, and re-acquired on `visibilitychange`
  when playback is still active. Unsupported or denied requests are ignored.
- **Mobile touch UI (#46).** A tap on the video now only reveals the overlay;
  play/pause stays on the explicit button. Double-tap is reserved. Touches on
  the controls, timeline, menus and notices never toggle playback. On touch
  devices the volume slider is hidden and replaced by a persistent mute
  button (OS volume); desktop/keyboard keeps the slider. Entering fullscreen
  on a touch device with a landscape video requests a landscape orientation
  lock and releases it on exit, with a clean fallback when unsupported.

### Tests

- 159/159 unit tests, 265/265 E2E checks (+3 skipped).
- Mobile Chromium emulation (448×998, DPR 2.25, touch): volume slider hidden,
  mute visible/persisted, tap/timeline seek without pausing, landscape lock
  requested in fullscreen, wake lock acquired/released.
- Desktop Chromium + Firefox: Media Session metadata/playback state, overlay,
  volume wheel, PiP and existing playback paths unchanged.

## [0.2.6] — 2026-12-13

### Fixed

- **Mobile 4K still dropped thousands of frames.** The decoder was fed from
  `decodeQueueSize`, but Chromium's Android decoder reports a chunk as done
  as soon as MediaCodec accepts it (`GetMaxDecodeRequests() == 2`; see
  `media_codec_video_decoder.cc`), while MediaCodec keeps a deeper internal
  input/output pipeline. The app therefore queued far ahead, the 6-frame
  mobile buffer filled with future frames, and every new frame was dropped
  from the tail (`lateDropped` ~40/s on Android). Feeding is now bounded by
  `videoFrameBuffer.length + _videoDecodeInFlight`, i.e. chunks submitted but
  not yet output, so the decoder cannot run ahead of the display. The 80 MiB
  (6-frame) mobile cap is kept and now only acts as a safety valve: 5 frames
  target + one render slot. The same backpressure also lowers the desktop
  buffer from ~10 to ~2 frames (lower latency).
- Add `decInFlight`, early-lead (`leadAvgMs`/`leadMaxMs`) and `frozen` to the
  diagnostics so a future report shows whether the decoder or the clock is
  ahead.

### Tests

- 159/159 unit tests, 247/247 E2E checks (+3 skipped).
- Wayland/Chromium 4K (RX 6800): `vOut 1163`, `posted 1142`,
  `lateDropped 0`, buffer 2/24.
- Android-UA 4K emulation (448×998, DPR 2.25, 4× CPU throttle):
  `vOut 1164`, `posted 1144`, `lateDropped 0`, buffer 2/6 (before:
  `posted 343`, `lateDropped 817`, buffer 6/6, lead 88 ms avg / 658 ms max).
  The same result holds for WebGL2, WebGPU and Canvas2D.

## [0.2.5] — 2026-12-13

### Fixed

- **Chrome/Wayland 4K micro-lag.** The 12-frame frame-buffer cap was too
  small for the hardware decoder's bursts: the renderer presented ~51 fps
  while the decoder produced 60 fps, so the cap dropped ~9–15 frames/s
  (`lateDropped` 1073/120 s in the v0.2.4 report). Desktop 4K now uses a
  **320 MiB** budget (~24 frames) and the presentation lead is **16 ms**
  (one frame) instead of 2 ms, which was narrower than the 6.9 ms rAF
  interval at 144 Hz. The buffer absorbs bursts and `posted` tracks `vOut`;
  the Wayland test (Chromium 159, RX 6800) went to **0 late drops**.
- Mobile keeps the 80 MiB budget (6 frames) to avoid 4K tab crashes;
  1080p desktop is unchanged (already 24 frames).

### Tests

- 159 unit tests, 247/247 E2E checks (+3 skipped). Wayland/Chromium 4K:
  `vOut 1178`, `posted 1152`, `lateDropped 0`, buffer 10/24.

## [0.2.4] — 2026-12-13

### Fixed

- **Pause/resume false stall.** A pause of 10+ s left the last decoder-output
  timestamp stale; on resume the watchdog immediately logged
  `video stall 10s — recovering` and waited for a keyframe. The timestamp is
  reset when playback starts again, so a pause no longer looks like a stall.
- **4K frame-buffer overflow.** The decoder queue + buffer could exceed the
  12-frame cap and drop ~12–15 frames/s even when the renderer was idle
  (`lateDropped` in the playback report). Heavy sources now use a decoder
  queue depth of 3 and a frame-buffer target of 4.
- **1 Hz stats sampler** uses a light stats request most ticks (demux
  counters cached, full refresh every 5 s) so it does not compete with demux
  reads; the playback report still gets the full counters.

### Tests

- 159 unit tests, 247/247 E2E checks (+3 skipped); 12 s pause/resume with no
  stall log; local 4K `lateDropped` 0, downscaled draw ~3 ms.

## [0.2.3] — 2026-12-12

### Fixed

- **Large SDR frames are downscaled to the displayed width before upload**
  (4K → ~1280 px in the player), so the renderer no longer uploads a 4K
  texture 60 times/s. HDR frames keep the full frame for correct PQ/HLG tone
  mapping. This addresses the remaining Chrome nano-lag (14–30 late-dropped
  frames/s in the playback data).
- **WebGPU is opt-in** (`?render=webgpu`) until the regular-texture path is
  validated on devices; WebGL2 is the default again. A WebGPU copy failure
  now switches to WebGL automatically instead of leaving a black canvas.
- The playback report's `draw_ms` and FPS make the render path measurable
  (WebGL command timing alone is not reliable: it can read 0.1 ms while the
  GPU is still uploading).

### Tests

- 159/159 unit tests, 247/247 E2E checks (+3 skipped); Chrome 30 s and 4K
  playback with no warnings; 4K downscaled draw ~3 ms.

## [0.2.2] — 2026-12-12

### Fixed

- **The render loop re-uploaded/imported the video frame on every rAF**
  (144 Hz on many Chrome displays). The decoder produced ~60 fps but the
  display only got ~46 fps (14 frames/s late-dropped) on desktop, and ~21 fps
  on Android. `redraw()` now re-presents the last GPU texture; WebGPU copies
  the frame once into a regular texture instead of importing an external
  texture every rAF.
- Added `drawMs` to the render stats and the playback history/text; the
  benchmark WebGL test now does a 1-pixel readback to force GPU completion
  (Chrome reported meaningless 0.015 ms frames before).

### Tests

- 159/159 unit tests, 247/247 E2E checks (+3 skipped); Chrome 30 s and 4K
  playback with no VideoFrame/GC warnings.

## [0.2.1] — 2026-12-12

### Fixed

- **VideoFrame leak in the render worker.** It closed the `{source, …}`
  payload object instead of the actual `VideoFrame`/`ImageBitmap`, so every
  displayed frame leaked. On hardware decoders this exhausts the frame pool
  after ~1 s (video stops; Chrome logs "A VideoFrame was garbage collected
  without being closed"), and 4K tabs could crash (Brave Android). The
  render worker now closes the real source on replace/clear and on a failed
  post.
- **Mobile memory budgets.** Phones/tablets use an 80 MiB frame buffer and a
  48 MiB decoder queue (desktop: 160/64) so a 4K source is far less likely to
  crash the tab.

### Docs

- `BROWSERS.md` now records the measured devices: Edge HEVC is gated by the
  paid Windows extension, Firefox Windows needs the OS decoder in addition to
  the pref, Firefox Android falls back to WASM, iOS 18 decodes H.264/HEVC,
  and Android TV has no secure-context browser.

### Tests

- 159 unit tests, 247/247 E2E checks (+3 skipped); a 30 s Chromium playback
  runs with no VideoFrame/GC warnings.

## [0.2.0] — 2026-12-12

### Added

- **Playback report menu** (Settings → Playback report): a rolling 1 Hz
  history (up to 2 h), a full human-readable text report with every
  `?debug=1` counter and derived summaries, live sample batches every 10 s,
  a final report with the full history, consent checkbox, test label, and
  copy/download. Reports include correlation IDs for benchmark runs.
- **Real-player pipeline benchmarks** in `app/benchmark.html`: fixtures are
  downloaded separately, then the actual player is run in an iframe for
  MKV/AVI/TS/OGG/FLAC, HEVC, software fallback and SRT/ASS subtitles. Each
  run contributes stats and its full text report to the benchmark JSON.
- **Go collector** (`tools/collector`): a single static binary, no runtime or
  database, implementing `/api/benchmark` and `/api/playback` (JSON/NDJSON,
  body/rate limits, systemd + Caddy docs). `server.mjs` implements the same
  endpoints for local development.

### Changed

- The stats snapshot now includes the missing `?debug=1` data: demux
  read-ahead/queue target/heavy flag, render FPS/frame timing, subtitle
  backlog, streams/chapters/metadata, decode flags, and the full history.
- `?src` takes precedence over the saved video; `?bench=1` keeps the
  benchmark iframe from touching localStorage.
- Benchmark report text fields are no longer truncated at 512 characters.

### Tests

- 159 unit tests, 247/247 E2E checks (+3 skipped). Benchmark page tested with
  the real-player pipeline (8 runs) and end-to-end send; playback live/final
  tested against `server.mjs` and the Go collector.

## [0.1.5] — 2026-12-12

### Fixed

- Benchmark page on Firefox: no more RFP `screen.avail*` warning, no
  deprecated `WEBGL_debug_renderer_info` warning, and no explicit
  `loseContext()` "WebGL context was lost" noise.
- VideoEncoder failures (a config accepted by `isConfigSupported` but
  rejected at `configure`/`encode`) are now reported per clip instead of
  aborting the whole benchmark run.

## [0.1.4] — 2026-12-12

### Changed

- The benchmark report no longer includes the page host (private IPs/local
  origins are unnecessary; the collector already sees the request).
- A static server without the endpoint now reports "endpoint not enabled on
  this server" instead of a bare HTTP error.

## [0.1.3] — 2026-12-12

### Added

- **Device benchmark page** (`app/benchmark.html`): browser/OS/GPU and codec
  capabilities, WebCodecs encode/decode, WebGL2/WebGPU/Canvas2D
  upload/render, offline audio, optional libass subtitle rendering, memory,
  and the last player counters.
- The report is previewed locally and can be downloaded/copied; sending is
  opt-in (consent checkbox) and goes to `POST /api/benchmark`, configured in
  `app/benchmark-config.js`. It contains no media URLs, cookies, or
  credentials.
- `server.mjs` stores consented reports under `benchmarks/` (JSON, mode
  0600, 256 KiB cap, basic rate limit).
- The player keeps a URL-free last-stats snapshot in `sessionStorage` for the
  benchmark report.
- Links to the benchmark page from the settings menu and the troubleshooting
  page.

### Tests

- 157 unit tests (benchmark report helpers); 247/247 E2E checks
  (+3 skipped: headless audio).

## [0.1.2] — 2026-12-12

### Fixed

- **4K-class sources keep a shallow packet read-ahead (60 packets).** The
  240/480-packet target kept the demux far ahead of playback on a heavy
  source and starved the audio refill, producing bursts of stale frames and
  an occasional fallback. Normal sources keep 240 packets for remote-stall
  resilience (Bad Apple). The decoder log now shows `queue N`.

### Tests

- 151 unit tests (packet-queue policy case added), 247 E2E checks
  (+3 skips).

## [0.1.1] — 2026-12-11

### Fixed

- **4K-class sources no longer switch to the WASM software decoder after a
  hardware stall.** The hardware decoder is reset and kept, the stall window
  is longer (10 s first, 8 s afterwards) and the last frame stays on screen
  (no black flash). A notice explains why the automatic software fallback is
  disabled at this resolution; `?fallback=1` still forces it.
- **Bare demo URL.** `index.html` redirects `/` to `/app/` (query and hash
  preserved), so `https://…/` works without the `/app` suffix.
- **No more `samples.local.json` 404** on the demo: the artifact ships an
  empty list unless `samples.demo.json` provides one.

### Tests

- 150 unit tests (decoder-stall policy cases added), 247 E2E checks
  (+3 skips).

## [0.1.0] — 2026-12-11

First public beta. The focus is Chromium and Firefox on desktop; other
browsers, mobile and touch devices are untested (that is the point of the
0.1 cycle).

### Added

- Streaming playback over HTTP Range requests (1 MiB block reads, bounded
  read-ahead) with seeks, preroll and frame-accurate display.
- WebCodecs decoding with WASM software fallbacks: HEVC (libde265), H.264,
  AAC/Opus, AC-3/E-AC-3, DTS, TrueHD, MPEG-4 ASP/H.263/MJPEG, MPEG-2 and
  PCM.
- Dynamic renderer selection: WebGPU → WebGL2 → WebGL → Canvas2D.
- Synchronized A/V playback using the WebAudio clock, drift correction and
  an A/V sync calibration slider; default volume is 100 %.
- ASS/SSA rendering through libass/WASM (styles, positioning, vector
  drawing, Matroska embedded fonts, Japanese karaoke) and PGS/VobSub
  bitmap subtitles through FFmpeg/WASM.
- Overlay controls with auto-hide, a pinned Stats-for-nerds HUD (A/V drift,
  memory, queues, download graphs) and Document Picture-in-Picture.
- Hardware decoder stall recovery: reset after 6 s without output, wait for
  a keyframe, and fall back to the WASM decoder on a repeat stall.
- Browser troubleshooting page (`app/troubleshoot.html`).
- Tag-driven release artifact (`dist-<tag>.tar.gz` + SHA256) and a
  pull-based demo deploy that switches `current` atomically with rollback.

### Tests

- 146 unit tests, 247 end-to-end browser checks (+3 skipped) and 94 UI
  checks. The E2E suite runs real Chromium and Firefox sessions and analyses
  recorded video/audio.

### Known limitations

- **Firefox** does not expose HEVC through WebCodecs by default. The
  libde265 WASM fallback works but runs at roughly 17–20 fps for 1080p.
- **Chromium/Opera on Linux** may lack HEVC (and sometimes H.264) depending
  on the distribution build and the platform decoder. See `BROWSERS.md`.
- **Safari/WebKit** is not covered by the automated E2E suite; support is
  best-effort.
- **Large remote files** use progressive subtitle cues only; the full scan
  is skipped to keep seeks fast.
- **Firefox headless** has no audio device, so audio and A/V-offset checks
  are skipped in CI.
- **Mobile/touch** layouts and non-desktop browsers have not been validated.

[0.2.9]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.2.9
[0.2.8]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.2.8
[0.2.7]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.2.7
[0.2.6]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.2.6
[0.2.5]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.2.5
[0.2.4]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.2.4
[0.2.3]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.2.3
[0.2.2]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.2.2
[0.2.1]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.2.1
[0.2.0]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.2.0
[0.1.5]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.1.5
[0.1.4]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.1.4
[0.1.3]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.1.3
[0.1.2]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.1.2
[0.1.1]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.1.1
[0.1.0]: https://git.kytech.fr/Kylian/avera-wasm/releases/tag/v0.1.0
