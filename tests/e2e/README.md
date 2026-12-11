# tests/e2e — real-browser tests (Chromium + Firefox)

**End-to-end** checks beyond the unit tests: a real browser reads a real
file, we record what is actually displayed and played, then analyse the
recording.

See also the container/codec/audio/subtitle matrix and remote results in
[`MATRIX.md`](./MATRIX.md).

## What is checked

| Scenario | Fixture | Checks |
|---|---|---|
| `sync` | `av-sync-10s.mkv` (white flashes + beeps at 1/4/7 s) | flashes actually displayed, 3 s period, audio not silent, 3 s beeps, **A/V offset in the recording** (< 120 ms), internal drift |
| `switch` | `av-sync-2audio.mkv` | AAC→AC-3 audio switch during playback; flashes/beeps after the switch, measured sync |
| `playback` | `media/beta-60s.mkv` | drawn frames, uniqueness rate (no frozen image), freeze > 500 ms, decoded frames displayed (≥ 85 %), effective **seek** + resume |
| `hdr` | `mkv-hevc-hdr10-pq.mkv` (PQ 100/1000 nits) | tone mapping active, expected SDR values (~204/253) |
| `subs` | `mkv-sub-srt-ass.mkv` | tracks listed, SRT/ASS cue displayed after seek |
| `sw` | `hevc-sample.mkv` | libde265 software decoding, visible contrasted image, "HEVC software" notice shown/closable, `vDec=wasm` |
| `troubleshoot` | `app/troubleshoot.html` | browser/distro detection, verdicts (Ladybird blocked, old Chromium, Firefox HEVC pref), Fedora/RPM Fusion guide, upstream links |
| `nosab` | `media/beta-60s-video.mkv` | SharedArrayBuffer absent → audio disabled, notice, audio selector disabled, video still decoded |
| `ui` | `media/beta-60s.mkv` | 100 % volume, no "Loading…", source outside player, tracks inside the overlay, stats menu-only, controls hidden after inactivity |

## How it works

- **Recording**: `?capture=1` makes the render worker return an `ImageBitmap`
  of the canvas (~25 fps); the main thread copies it into a recordable
  canvas. An audio tap (patched `AudioNode.connect`) duplicates the output to
  a `MediaStreamDestination`. `MediaRecorder` records **video + audio
  together** → A/V sync is measured in a single file.
- **Analysis**: `ffprobe` gives real timestamps (the recording is VFR),
  `ffmpeg` decodes to grayscale (luminance) and f32 (audio); flashes and
  onsets are detected and compared. The audio tap is taken at the graph
  output (without device latency), so the comparison **adds
  `outputLatency + baseLatency`** before judging: the player aligns video to
  the sound actually heard. With that compensation, measured offsets are
  ~10–20 ms.
- **Player stats**: worker messages (`statsReport`, `renderStats`,
  `avDrift`, `workerLagReport`) are collected in the page and read by the
  harness.

## Running

```sh
# server (required):
node server.mjs --port 8899

# Playwright (dev only): installed locally or an explicit path
export PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs
node tests/e2e/run.mjs                       # both browsers
node tests/e2e/run.mjs --browser=chromium    # one browser
node tests/e2e/run.mjs --scenario=sync       # one scenario
node tests/e2e/run.mjs --outdir=/tmp/e2e     # recordings + report.json
```

Requirements: system Chromium (`/usr/bin/chromium`, override with
`CHROMIUM=…`) and Playwright Firefox (`npx playwright-core install firefox`).
`media/beta-60s.mkv` is not versioned (local media): the `playback` scenario
reports it and is skipped when missing.

## Known limitations

- **Firefox headless has no audio output**: `AudioContext.resume()` stays
  *pending*, sound cannot be tested → audio/A-V checks are marked `skip`
  (not failures). Everything else (video, seek, HDR, subtitles, SW) is
  validated.
- Headless Chromium renders in software (SwiftShader): fps are lower than
  real conditions.
- The `hdr` scenario measures numeric values (PQ 100/1000 nits); it is not a
  substitute for an HDR display.
