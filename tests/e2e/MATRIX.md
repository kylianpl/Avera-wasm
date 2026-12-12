# Remote playback UX matrix

Living test matrix for playback, audio switching, subtitles and remote-file
behaviour. Last updated: 2026-12-10.

Private sample URLs are never stored here. Remote rows describe the source
generically (container, codecs, size, origin) so results stay reproducible
without leaking the media location.

## Local automated matrix

Run with `node tests/e2e/run.mjs [--scenario=<name>] [--browser=...]`; see
`tests/e2e/README.md`. Both browsers run headless (Firefox headless has no
audio device, so audio checks are skipped there).

| Fixture | Video | Audio | Subtitles | Browsers | Result | Notes |
|---|---|---|---|---|---|---|
| `media/beta-60s.mkv` | H.264 1280x536 | Opus 2ch | SRT | Chromium, Firefox | pass | frame uniqueness, freeze > 500 ms, ≥85 % decoded frames drawn, seek + resume |
| `av-sync-10s.mkv` | H.264 640x360 | AAC 48 kHz 2ch | — | Chromium, Firefox | pass | flashes/beeps at 1/4/7 s, recorded A/V offset < 120 ms |
| `av-sync-2audio.mkv` | H.264 640x360 | AAC + AC-3 48 kHz | — | Chromium, Firefox (video-only) | pass | switch at 2 s; Chromium post-switch offsets 38/72 ms |
| `mkv-sub-srt-ass.mkv` | H.264 640x360 | AAC 48 kHz 2ch | SubRip + ASS | Chromium, Firefox | pass | tracks listed, SRT/ASS cue after seek |
| `hevc-sample.mkv` | HEVC 640x360 | — | — | Chromium, Firefox | pass | libde265 fallback, image visible, software notice + **How to fix** panel (Firefox/LibreWolf prefs), `vDec=wasm` |
| `mkv-hevc-hdr10-pq.mkv` | HEVC HDR10 640x360 | AAC | — | Chromium, Firefox | pass | PQ 100/1000 nits tone-mapped to ~204/253 |

Current totals: 157/157 unit tests; 247 E2E checks with 4 skipped in the
latest headless run (audio device unavailable), 2026-12-12.

## Remote matrix (headed Firefox, Wayland, RX 6800)

Cross-origin HTTPS server with HTTP Range. "Decoded fps" is measured from
the worker counters (`vOut`/`posted`), not from the presentation FPS
monitor (which counts attempts and can read higher).

| Source | Container | Video | Audio | Subtitles | Result | Notes |
|---|---|---|---|---|---|---|
| 4K60 sample | MP4 | H.264 3840x2160 60 fps | AAC | — | pass | ~60 decoded fps, hardware decode, 0 drops after Range timeouts/retries (`a60dd53`, `53666d2`) |
| 1.39 GB episode | MKV | H.264 1080p | AAC 2ch | ASS | pass | progressive cues within seconds; full scan skipped (`8f9773f`); seeks to 30 % and 65 % resumed in 2–4 s, `ioRetries=0` |
| 1080p episode | MKV | HEVC (x265) 1080p | 2× AAC | 2× ASS | pass with caveat | WASM libde265 fallback, ~17–20 decoded fps; software notice displayed; AAC track switch ~1.25 s; subtitles progressive |

### Known limitations

- Firefox WebCodecs has no HEVC; native HEVC is only exposed through
  `<video>` and that is not usable for MKV without remuxing. 1080p/4K HEVC
  therefore run at ~17–20 fps in software.
- Firefox headless has no audio device, so A/V offset and beeps are only
  asserted on Chromium (and manually in headed Firefox).
- The full subtitle scan still runs for local/small files so that backward
  seeks into unvisited regions have complete cues; large remote files rely
  on progressive cues only.

## Adding a row

1. Add or reuse a fixture in `tests/fixtures/` and cover it in
   `tests/e2e/run.mjs` (prefer a precise assertion over a screenshot).
2. For remote checks, record container/codecs/resolution/size and the
   measured `vOut`, `posted`, `ioRetries`, seek times and switch offsets.
3. Update this table and the totals; keep the source description generic.

Browser smoke results (Firefox, Chromium, Opera, Angelfish, WebKitGTK, Ladybird) are in [`BROWSERS.md`](../BROWSERS.md).
