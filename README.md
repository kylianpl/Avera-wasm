# AVera Player

AVera Player is a web media player built from scratch using WebCodecs, WebAudio and LibAV.js.
The goal is a universal media player that can play as many formats as possible.

Supports any container LibAV.js can demux (mp4, mkv, webm, avi, mov, etc.) and any video codec
supported by WebCodecs (H.264, VP8/9, AV1, etc.). Audio is decoded via WebCodecs or LibAV.js
and played through WebAudio. Inspired by the WebCodecs spec's audio/video sample.

## Features

- **Streaming playback** via HTTP Range requests (no full download) — 1 MiB block-based read
- **WebCodecs** hardware decoding with WASM software fallbacks (HEVC, H.264, AAC, Opus and more)
- **Three renderers** chosen dynamically: WebGPU → WebGL2 → WebGL → Canvas2D
- **Synchronized A/V** with WebAudio clock + drift correction
- **Seeking** with audio/video preroll and frame-accurate display
- **Worker-side lag monitoring** — FPS and frame time tracking in the render worker
- **Bilinear chroma upsampling** for YUV→RGB conversion (I420, NV12)
- **Packet queue** with byte budget (60 packets / 16 MiB max)
- **`queueMicrotask`-based pipeline pump** — no `setTimeout(fn, 0)` in hot paths
- Dynamic stream switching (video/audio track selection)
- **ASS/SSA** via libass/WASM (embedded Matroska fonts, colours, positioning,
  vector drawing), rendered once per displayed video frame (~60 fps) like mpv
- **Bitmap subtitles** PGS and VobSub via FFmpeg/WASM
- **OS integration**: Media Session metadata/controls (media keys, lock
  screens, notifications) and Screen Wake Lock during playback
- **Decoder controls**: WebCodecs HW/SW or WASM independently for video and
  audio; HEVC WASM thread count (0–4); benchmark page compares single vs
  multi-thread libde265
- **Mobile touch UI**: tap-to-show controls (no accidental pause), mute
  instead of the OS volume slider, landscape fullscreen orientation lock
- **Overlay controls** with 5 s auto-hide + cursor hiding, a pinned
  Stats-for-nerds HUD with live A/V-drift, memory, queue and download
  graphs, an A/V sync calibration slider, and **Document Picture-in-Picture**
  (whole player, or stats-only) with volume/tracks/subtitles intact
- In-player browser help for HEVC/software decoding (Firefox, LibreWolf)
- Browser troubleshooting page (`app/troubleshoot.html`): detects the
  browser/codecs, asks for the distro, and gives steps (Fedora RPM Fusion,
  ESR updates, LibreWolf/RFP, WebKitGTK SAB, Ladybird)

See [STREAMING.md](./STREAMING.md) for the direct-Range vs proxy decision,
[BROWSERS.md](./BROWSERS.md) for WebCodecs/HEVC support, LibreWolf
fingerprinting protections, the exact `about:config` settings, and the
tested browser matrix.

## Getting Started

```bash
git clone --recurse-submodules https://github.com/kylianpl/AVera-Player.git
cd AVera-Player
node server.mjs --port 8899
```

Open `http://localhost:8899`.

The Rust demux WASM is optional (the app falls back to the JS demux). To
build it, install Rust with the `wasm32-unknown-unknown` target plus
`wasm-pack`, then run `tools/build-demux-wasm.sh`.

## Benchmark / device report

[`app/benchmark.html`](./app/benchmark.html) runs synthetic WebCodecs,
render/upload, audio and libass benchmarks and collects the browser/GPU/codec
capabilities. Nothing is sent automatically: the report is previewed locally
and can be downloaded, copied, or sent only after an explicit consent
checkbox. `server.mjs` stores consented reports under `benchmarks/` through
`POST /api/benchmark` (override the directory with `BENCHMARK_DIR`); the
endpoint is configured in
[`app/benchmark-config.js`](./app/benchmark-config.js). The report contains
no media URLs, cookies, or credentials.

To collect reports on a Caddy-hosted demo, run a local collector and proxy
the endpoint (the host only needs `server.mjs` for this):

```
BENCHMARK_DIR=/var/lib/avera/benchmarks node server.mjs --port 8460
```

```caddyfile
handle /api/benchmark {
    reverse_proxy 127.0.0.1:8460
}
```

The reports are JSON files (mode 0600). Back up or rotate that directory as
needed; it is not part of the release artifact.

## Playback report

**Settings → Playback report** collects a rolling 1 Hz history while a source
is playing and can send it to the collector: live sample batches every 10 s
(NDJSON) and a final report with the full history plus a spreadsheet-friendly
text table. Sending requires an explicit consent checkbox; the report masks
remote media paths and contains no cookies or credentials. The text includes
every counter from the `?debug=1` readout, the current stream/source metadata,
and the full history with derived summaries (ring/refill/read-RPC/FPS/drops/I/O).

Endpoints are configured in [`app/report-config.js`](./app/report-config.js).
[`tools/collector`](./tools/collector/README.md) is a single static Go binary
(no Node runtime, no database) implementing both `/api/benchmark` and
`/api/playback`; `server.mjs` implements them for local development.

## Status

`v0.1.0` is the first public beta. It targets **Chromium and Firefox on
desktop**; the automated suite runs real Chromium and Firefox sessions.
Mobile/touch layouts and other browsers are untested during the 0.1 cycle —
see [CHANGELOG.md](./CHANGELOG.md) for known limitations.

## Contributing

Contributions welcome! Open issues and pull requests for features, bug fixes, or improvements.
Particularly welcome: seeking accuracy, more media format support, and splitting the monolithic
Worker into separate demuxer/decoder/renderer threads.

## License

AVera Player's own source is released under the [MIT License](./LICENSE).
Bundled third-party components (FFmpeg WASM, libde265, libass, fflate,
Liberation Sans, …) keep their upstream licenses; see
[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) and
[`LICENSES/`](./LICENSES).
