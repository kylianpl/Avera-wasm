# TODO

## Fixed (2026-12-10)

- **4K60 playback stalls** (diagnostic): a clean 18 s run now shows
  `ioRetries=0` and ~60 fps, so the remote server/connection was not
  provably stalling on its own; earlier freezes coincided with heavy local
  test load (multiple browsers/CPU) and the player had no timeout, so any
  hiccup used to freeze the whole pipeline. The retry counter is exposed in
  `[stats]` to tell server stalls from CPU contention.
- **HTTP Range requests (or the long-lived stream)
  could hang for seconds; the demux position and I/O froze together, and
  video `fed/out` stopped. Added a 6 s abort timeout with 3 attempts per
  block (`app/demux-worker.js`) and a 6 s read timeout on the stream.
  Headed Firefox (Wayland, RX 6800) now plays BBB 4K60 at ~60 fps with no
  stalls and no drops.
- **Hardware decode confirmed**: `about:support` → Media → Codec Support:
  H264, HEVC, VP9 and AV1 report **Hardware Decoding: Supported** (VP8 HW
  unsupported, as expected).
- **Video-only timing**: without an audio track there is no AudioContext;
  the player falls back to its wall-clock timeline and frames are presented
  against their PTS. Tested with `beta-60s-video.mkv`: ring=null, frames
  advance normally.

## Audio track switch (AC-3) — validated

- Hardening done (`4c4af74`…`ca84886`): no video preroll for audio-only
  switches, MP4 seek without waiting, clock freeze/offset, 4 s watchdog and
  recovery, no fast-forward.
- E2E coverage added (`23f9dd9`): `av-sync-2audio.mkv`, switch at 2 s;
  Chromium post-switch A/V offsets 38/72 ms. Firefox headless is video-only
  (no audio device).
- Validated by the owner in a real Firefox session: Big Buck Bunny 4K plays
  smoothly, audio track switching and seeking are fast and stay in sync.
  Issue #1 closed.

### Ideas

- Preload the E-AC-3/AC-3 WASM decoder at open time.
- Seamless switch: keep the old audio ring/worklet playing until the new
  track is primed, then swap at the same media time.
- Investigate pause/stop propagation to the render/presentation loops and
  the demux worker.

## Remote-file UX findings (2026-12-10, private sample server)

- **Subtitle scan on large remote MKVs — fixed** (`8f21e62`, `8f9773f`):
  subtitle packets are piggybacked on the normal playback reads, so cues
  appear within seconds (`subPkts`/`subCues` in `[stats]`). Cross-origin
  files >200 MiB skip the full scan entirely; on a 1.39 GB episode the log
  shows `progressive only (remote 1388 MiB): full scan skipped`, cues are
  shown immediately and a 50% seek collects new ones. Local/small files keep
  the full scan for complete backward-seek coverage.
- **HEVC in Firefox**: `about:support` reports HEVC hardware decoding, but
  Firefox **WebCodecs does not support HEVC** (`hvc1…` unsupported), so the
  player falls back to the WASM libde265 decoder. Measured in headed
  Firefox: 1080p and 4K HEVC decode at ~17–20 fps (`vOut`/`posted`) when
  using the WASM fallback; the FPS monitor can read higher because it counts
  presentation attempts. Firefox hides HEVC WebCodecs behind
  `dom.media.webcodecs.h265.enabled` (default false): enabling it works when
  the OS exposes an HEVC decoder (verified on Linux/VA-API). The fallback is
  now explicit: a notice says `HEVC (WxH) is decoded in software (WASM)…`
  with a **How to fix** panel (Firefox + LibreWolf), and `[stats]` exposes
  `vDec=wasm|webcodecs` (`3d89e87`, `0cd1515`). Issue #3 closed after
  real-browser validation; the default-enablement upstream is #10.
- **Background window**: audio and the worker pipeline kept running, but the
  UI clock/progress were driven by rAF and appeared frozen. The UI is now
  refreshed from the 200 ms media-time interval too (throttled in background
  but still advancing).
- **Remote seeks — verified**: on a 1.39 GB MKV, seeks to 30% and 65%
  resumed in ~2–4 s with frames/audio advancing and `ioRetries=0` (read/seek
  RPC timeouts 8 s/10 s, 10 s pump watchdog, seek recovery). Issue #4 closed.
- AAC audio-track switch on a remote MKV (two AAC tracks): ~1.25 s, playback
  continued, no freeze. AC-3 switch issues above remain.
- Diagnostics: `[stats]` now shows `retries N` (Range retries/stream
  timeouts) to distinguish server stalls from CPU contention.

## Memory profiling (2026-12-11)

- `tools/profile-memory.mjs` samples the browser tree RSS, writes a CSV and
  kills it above `--limit-mb`. Use it for long-file regressions.
- Root cause of the 4 GB Star Wars test: the demux sequential stream used an
  open-ended `Range: bytes=N-`, and Firefox/Necko buffered the whole remaining
  file in the parent process (~1.4 GB/s, >10 GB in seconds). Bounded 8 MiB
  prefetch windows (`dff8df8`) fixed it: headed Firefox ~1.45–1.69 GB over
  3m35s; headless ~2.9 GB total including browser baseline over 5m12s
  (was >5 GB during load before).
- The controller watchdog remains at 6 GB; large subtitle scans (>200 MiB)
  are skipped.

## Player UI polish (2026-12-11)

- Subtitle canvas sits above the video but below the overlay controls, so ASS
  drawings no longer cover the player chrome.
- Controls fade after 5 s without mouse movement while playing, and the
  cursor is hidden with them; the next movement brings both back.
- Stats for nerds is a pinned top-left HUD: it survives outside clicks, has
  its own close button, and can pop into a **stats-only** Document PiP window.
- The player itself uses the Document Picture-in-Picture API: the real stage
  (video + subtitle canvases + controls + panels) moves to the PiP window, so
  volume, tracks and ASS/PGS subtitles keep working, with no
  `captureStream(30)` copy. Browsers without the API hide the buttons.
- ASS is rendered from `requestAnimationFrame` at the display cadence
  (~60 fps) with latest-frame coalescing, and the libass frame size follows
  the displayed video canvas.
- Stats for nerds now includes live sparklines: A/V sync (clock drift and
  displayed-frame age, audio − video), JS heap (main + workers where
  available), video/audio/subtitle queue depth, and download bandwidth from
  demux I/O deltas. The panel also shows the audio output latency used for
  the clock compensation. History is 60 s at 2 Hz and resets when the panel
  opens.
- Settings has an **A/V sync** slider (−100…+100 ms, default 0) that shifts
  video presentation only; the clock/drift stays untouched. Canvas contexts
  request `desynchronized: true` to reduce compositor latency where the
  browser honours it.

## Subtitles (2026-12-11, second pass)

- ASS fonts embedded as Matroska attachments are parsed from `Attachments`
  (including via the SeekHead when a huge CodecPrivate pushes them out of the
  probe window) and registered with libass **before** `ass_set_fonts()`;
  Japanese karaoke (`JK Gothic M`) and Latin styles now render as authored.
- Subtitle timing follows the **displayed video frame PTS**, not the audio
  clock, so slow pans no longer show the ASS animation one frame ahead.
- Matroska seek now filters cues by the seek track: a subtitle cue no longer
  sends the video decoder to a non-keyframe cluster (Bad Apple's 20 s GOPs
  used to jump the video to the next keyframe while subtitles followed the
  requested time).
- Subtitle scans are **windowed around the current position** (≈120 s) in the
  dedicated worker instead of downloading/parsing the whole file; playback
  reads keep feeding the live track. Seek no longer flushes valid absolute
  cues or libass events.
- Added `mkv-ass-jp.mkv` (embedded IPAGothic subset) + unit/E2E coverage.
- High-rate ASS (Bad Apple: ~300 events/s, 100k packets) is no longer a
  pipeline bottleneck: subtitle chunks are batched and their buffers
  transferred instead of one postMessage per event, zlib inflation uses
  fflate synchronously (no per-packet `DecompressionStream`), the demux
  returns at most 200 subtitle packets per read, and the read-ahead target is
  240 packets (byte-capped) so a multi-second remote read stall does not
  empty the video/audio queues. Stats for nerds exposes the subtitle worker
  backlog.
- Video stall recovery: after 6 s without decoder output the WebCodecs
  decoder is reset and the feed waits for the next keyframe; if it stalls
  again within 60 s, H.264/HEVC switch to the WASM software decoder (the
  audio clock keeps running). This fixes wedged hardware decoders (observed
  on Helium/Chromium for Ice Age and 4K H.264). Read-ahead target is now
  480 packets (~8 s at 60 fps) to ride out multi-second remote reads.

## Advanced subtitles (2026-12-11)

- ASS/SSA now renders through libass/WASM in a dedicated worker on an
  OffscreenCanvas: fonts, colours, positioning, vector drawing and karaoke
  styles. Default font is Liberation Sans; ASS font attachments can be added
  later.
- PGS and VobSub render through an FFmpeg/WASM bitmap decoder, including
  Matroska zlib-compressed packets. Both share the subtitle canvas and are
  selected automatically from the track family.
- ASS events are inflated when Matroska stores them with a zlib
  ContentEncoding (Bad Apple does), and polyglot headers drop their
  `audiov2:`/shell lines before reaching libass (56 MB → ~1 MB).
- Text tracks (SRT/WebVTT) keep the lightweight HTML overlay.
- Audio: a short ring-buffer write no longer drops samples. Decoded frames
  that do not fit are queued in a bounded overflow FIFO and replayed as the
  AudioWorklet drains, and the decode target accounts for chunks still queued
  in WebCodecs. This removes the `Buffer full, dropping data!` jump on files
  decoded ahead of realtime (Bad Apple FLAC).

## Next experiments (not backlog issues)

- **WebKit2GTK staging**: try a newer staging build (2.55/2.56) after the
  SharedArrayBuffer work to see whether the player runs without the
  `JSC_useSharedArrayBuffer=true` workaround, and whether audio/video both
  work. Keep the result here; #22 remains the upstream tracker.

## Browser support tracking

- `BROWSERS.md`: verified Firefox/LibreWolf preferences (HEVC WebCodecs,
  RFP/FPP and canvas), plus Safari/Chromium/Opera status.
- Upstream trackers: #10 (Firefox HEVC default), #12 (Safari/WebKit),
  #13 (Chromium/Opera), #22 (WebKitGTK SharedArrayBuffer), #16 (Ladybird),
  meta #14;
  milestone `Browser compatibility`.
- Browser smoke test 2026-12-10: Chromium 159, Opera 142, Vivaldi 8.3 and
  Angelfish (QtWebEngine 6.140) work with H.264/AV1 WebCodecs and HEVC via
  WASM; WebKitGTK 2.54.4 supports H.264/HEVC/AV1 WebCodecs but needs
  `JSC_useSharedArrayBuffer=true`; Ladybird 2026.50.1 lacks WebCodecs, but
  HEVC now plays via libde265 WASM + raw RGBA renderer (73 frames, visible
  image); H.264 still has no software decoder. WebKitGTK SAB upstream is
  tracked in #22 (WebKit bug 269208).
- Firefox forks/ESR: Waterfox 6.7.10 enables HEVC WebCodecs by default;
  Floorp 12.21.5 and Zen 1.26b need `dom.media.webcodecs.h265.enabled`;
  LibreWolf 161 hides WebCodecs via RFP by default; ESR 153 works (pref for
  HEVC), ESR 128/115 lack WebCodecs. Debian stable/bookworm ship ESR 153;
  Fedora 45 was tested in containers: Firefox 162 and Chromium 158
  already decode H.264 out of the box (libopenh264); RPM Fusion does not
  change H.264, and HEVC stays browser-gated even with the native HEVC
  decoder. chromium-freeworld is retired, but Fedora Chromium 158 passes
  H.264. #18 (old ESR) and #19 (Fedora packaging) were closed as not
  planned; HEVC remains gated by #10/#13.
- In-player troubleshooting page (`app/troubleshoot.html`) with pure
  detection logic (`app/troubleshoot-core.mjs`) and unit tests; E2E
  `troubleshoot` scenario.
- BrowserStack (cloud, HTTPS tunnel): Edge/Chrome 158 Windows play H.264
  ~64 fps, HEVC false -> WASM; Firefox 161 H.264 ~37 fps; Safari 17.3
  video-only H.264 works; after the graceful-audio fix, Opus files also play
  video-only with a notice (vOut 756, pixel 100). Audio needs Safari 18.7/26
  (#21). Safari 26.4 exposes HEVC/AudioDecoder but cloud canvas capture was
  black (needs local Mac). HTTP `bs-local.com` is not a secure context;
  WebCodecs/SAB require HTTPS.
- Degraded modes: WebKitGTK without SAB now plays video-only with an audio
  notice; Ladybird without VideoFrame fails fast with a clear message and
  disables Play (#15/#17).
