# Browser support

What AVera Player needs, what each browser provides, and how to unlock the
optional paths. Last verified: 2026-12-10 with Playwright Firefox 159.0
(Linux, RX 6800 / VA-API) and Chromium headless.

## What the player relies on

| Feature | Used for | Notes |
|---|---|---|
| WebCodecs `VideoDecoder` | hardware video decode (H.264, HEVC, VP9, AV1) | falls back to LibAV.js WASM when absent or unsupported |
| WebCodecs `AudioDecoder` | AAC/AC-3/E-AC-3 etc. | LibAV.js WASM audio fallback |
| `AudioWorklet` + `SharedArrayBuffer` | audio ring buffer | requires cross-origin isolation (COOP/COEP) |
| `OffscreenCanvas` | render worker | WebGPU → WebGL2 → WebGL → Canvas2D |
| Canvas pixel reads | HDR tone mapping / capture | randomized or blocked by some fingerprinting modes |
| HTTP Range | remote playback | 206 responses required |

## Firefox

| Capability | Default | With configuration |
|---|---|---|
| H.264 WebCodecs | yes | — |
| HEVC WebCodecs | **no** (`dom.media.webcodecs.h265.enabled=false`) | set the pref to `true`; requires a platform HEVC decoder |
| WebCodecs under RFP | **no** (`VideoDecoder` is not defined) | exempt the site or disable RFP |
| Canvas reads under RFP | randomized | exempt the site |

Verified on Firefox 159.0/Linux:

- `dom.media.webcodecs.h265.enabled=true` → `VideoDecoder.isConfigSupported()`
  reports HEVC supported and the real HEVC sample decodes through WebCodecs
  (`[video] hvc1… → WebCodecs (HW preferred)`).
- `privacy.resistFingerprinting=true` → `VideoDecoder is not defined` and
  `getImageData()` returns randomized pixels.
- `privacy.fingerprintingProtection=true` with the default LibreWolf overrides
  `+AllTargets,-CSSPrefersColorScheme` → `VideoDecoder is not defined`.

The in-player **How to fix** button (shown with the software-decoding notice)
documents the same steps.

### Firefox preferences

```text
dom.media.webcodecs.h265.enabled = true
```

`about:support` → Media → Codec Support shows whether the OS exposes HEVC.
Without a platform decoder (VA-API, Media Foundation, VideoToolbox), enabling
the pref does not help and the WASM fallback remains.

## LibreWolf

LibreWolf enables Resist Fingerprinting (RFP) and Fingerprinting Protection
(FPP) by default:

```text
privacy.resistFingerprinting = true
privacy.fingerprintingProtection = true
privacy.fingerprintingProtection.overrides = +AllTargets,-CSSPrefersColorScheme
```

RFP removes `VideoDecoder` entirely and randomizes canvas extraction; the FPP
`WebCodecs` target hides it as well.

### Recommended: per-site exemption

Keep RFP/FPP for everything else and exempt only the player's hostname.
Hostname only — no scheme, no port; separate multiple hosts with commas.

```text
privacy.resistFingerprinting.exemptedDomains = player.example.com,media.example.com
dom.media.webcodecs.h265.enabled = true
```

Verified: `exemptedDomains=127.0.0.1` restores both `VideoDecoder` and normal
canvas reads while RFP and FPP stay enabled. The origin form
(`http://127.0.0.1:8899`) does **not** work. Multiple hosts must be
comma-separated; spaces and semicolons do not work.

### Global alternative (reduces privacy)

```text
privacy.resistFingerprinting = false
privacy.fingerprintingProtection.overrides = +AllTargets,-CSSPrefersColorScheme,-WebCodecs
dom.media.webcodecs.h265.enabled = true
```

Verified: with RFP off and the `WebCodecs` target removed from FPP, HEVC
WebCodecs works. Removing only `-WebCodecs` is not enough while RFP is on.

## Chromium, Chrome, Edge, Opera

- WebCodecs is available since Chromium 94; HEVC decode depends on the
  platform decoder and on a build with proprietary codecs.
- Many Linux Chromium/Opera packages omit HEVC (and sometimes H.264); the
  distro `snap`/official builds are usually better. Opera 94+ advertises HEVC
  on desktop, but Linux packaging still varies.
- Our headless Chromium in CI has no HEVC, so HEVC is exercised through the
  WASM fallback there.
- Tested 2026-12-10: Chromium 159.0.8154.58 (Arch), Opera 142.0.6098.32
  (Chromium 159 + ModLabs libffmpeg 159) and Angelfish 26.08.3 /
  QtWebEngine 6.140 (Chromium 140) all expose H.264/AV1 WebCodecs and
  `SharedArrayBuffer`, but **HEVC is false** and falls back to WASM. Opera
  and Angelfish behave like Chromium for these features.

## Safari

- `VideoDecoder` since Safari 16.4; HEVC is supported through the Apple
  platform decoder on macOS/iOS.
- `AudioDecoder` arrived later (Safari 18.7/26 era); the LibAV.js audio
  fallback covers older versions.
- `OffscreenCanvas` in workers and cross-origin-isolated `SharedArrayBuffer`
  are required for the same pipeline as Chromium/Firefox.
- Not tested in this repository (no Apple hardware in CI); tracked upstream.

## WebKitGTK / Epiphany (Linux)

Tested with WebKitGTK 2.54.4 (MiniBrowser) on 2026-12-10:

- After installing the GStreamer codec plugins (`gst-libav`, `gst-plugins-good`,
  `gst-plugins-bad`), WebCodecs reports **H.264, HEVC and AV1 supported**.
  With `JSC_useSharedArrayBuffer=true`, the player runs H.264 and HEVC through
  WebCodecs (`vDec=webcodecs`, frames displayed) — HEVC is smoother than the
  WASM fallback.
- **Without `JSC_useSharedArrayBuffer=true`, `SharedArrayBuffer` is
  `undefined`** even though `crossOriginIsolated` is true. The player
  allocates a SAB at module load, so it never initializes. This is a
  WebKitGTK/JSC default, not a COOP/COEP problem.
- Epiphany 51.3 (same engine) was installed, but its automation mode crashed
  here with `ephy_embed_container_get_active_child` assertion failures under
  both Wayland and Xvfb (portal/D-Bus warnings). MiniBrowser is the
  engine-level result; Epiphany needs a manual desktop run.
- No `JSC_useAtomics` option is needed; `JSC_useSharedArrayBuffer=true` alone
  is sufficient.

## Ladybird

Ladybird 2026.50.1 (alpha, official Arch package / AppImage) was tested
headless and headed through `ladybird-driver` (WebDriver):

- `VideoDecoder`, `AudioDecoder` and **`VideoFrame`** are undefined.
- H.264 and HEVC playback produce zero decoded/presented frames. The HEVC
  notice appears because the libde265 WASM fallback starts, but it calls
  `new VideoFrame(...)` and throws `ReferenceError: 'VideoFrame' is not
  defined`. `SharedArrayBuffer`, `OffscreenCanvas`, WebGL2 and cross-origin
  isolation are available.
- The player is not usable on Ladybird until it implements WebCodecs (or the
  renderer path is fixed). Tracked upstream.

## Browser smoke matrix (2026-12-10)

| Browser | Engine | H.264 WebCodecs | HEVC WebCodecs | SAB | Player |
|---|---|---|---|---|---|
| Firefox 159 (Playwright) | Gecko | yes | pref-gated | yes | H.264 yes; HEVC WASM by default, WebCodecs with pref |
| Chromium 159.0.8154.58 | Chromium 159 | yes | no | yes | yes; HEVC WASM |
| Opera 142.0.6098.32 | Chromium 159 | yes | no | yes | yes; HEVC WASM |
| Angelfish 26.08.3 | QtWebEngine 6.140 (Chromium 140) | yes | no | yes | yes; HEVC WASM |
| WebKitGTK 2.54.4 / MiniBrowser | WebKit | yes | yes | only with `JSC_useSharedArrayBuffer=true` | yes with that option; HEVC WebCodecs |
| Epiphany 51.3 | WebKitGTK 2.54.4 | same | same | same | automation not completed; same engine |
| Ladybird 2026.50.1 | Ladybird | no | no | yes | no video |

Not tested separately: Edge, Brave, Vivaldi, ungoogled Chromium (Chromium
engine; Vivaldi ships its own ffmpeg codecs, so a spot check is worthwhile if
we target it), Floorp (Gecko, follows Firefox prefs), Falkon/Qutebrowser
(QtWebEngine, covered by Angelfish at engine level).

## Upstream tracking

Upstream browser issues are tracked on the board with the `area/upstream`
label. See the meta issue "Track upstream browser support for the playback
stack" (#14) and the per-browser trackers: #10 Firefox HEVC, #11 RFP/FPP,
#12 Safari/WebKit, #13 Chromium/Opera, #15 WebKitGTK/Epiphany SAB,
#16 Ladybird.
