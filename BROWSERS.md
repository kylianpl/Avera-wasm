# Browser support

What AVera Player needs, what each browser provides, and how to unlock the
optional paths. Last verified: 2026-12-10 with Playwright Firefox 159.0
(Linux, RX 6800 / VA-API) and Chromium headless.

## What the player relies on

| Feature | Used for | Notes |
|---|---|---|
| WebCodecs `VideoDecoder` | hardware video decode (H.264, HEVC, VP9, AV1) | falls back to LibAV.js WASM when absent or unsupported |
| WebCodecs `AudioDecoder` | AAC/Opus/AC-3/E-AC-3 etc. | LibAV.js WASM audio fallback (AAC/Opus/AC-3/E-AC-3/DTS/TrueHD/PCM) |
| `AudioWorklet` + `SharedArrayBuffer` | audio ring buffer | requires cross-origin isolation (COOP/COEP) |
| `OffscreenCanvas` | render worker | WebGPU → WebGL2 → WebGL → Canvas2D |
| Canvas pixel reads | HDR tone mapping / capture | randomized or blocked by some fingerprinting modes |
| HTTP Range | remote playback | 206 responses required |
| Document Picture-in-Picture | player or stats-only PiP window | Chromium/Edge only; the PiP buttons are hidden when absent |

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

On Windows, native `<video>` HEVC uses Media Foundation (MFT) since Firefox
133 and needs the HEVC Video Extensions. WebCodecs HEVC is still behind the
pref above; the Windows WebCodecs enablement is tracked upstream in Bug
1942421. A VM without the extension/hardware reports HEVC false even with the
pref.

## Measured devices (2026-12-12)

These rows come from the in-player benchmark (settings → **Benchmark this
device**) and its real-player fixture runs. `isConfigSupported` is only a
capability probe: a `false` HEVC row often still plays through the WASM
fallback.

| Device / browser | H.264 WebCodecs | HEVC WebCodecs | Real-player notes |
|---|---|---|---|
| Firefox 162, Linux, Radeon R9 | yes | yes | H.264 ~60 fps; HEVC ~60 fps on the small fixture |
| Firefox 161, Android 16, Mali-T760 | probe false | probe false | WASM fallback: H.264 ~118 fps, HEVC ~103 fps (small fixture); audio not measured |
| Brave (Chromium 158), Android 10 | yes | yes | H.264 ~120 fps; software fallback had high drops; BBB 4K crashed before the VideoFrame-close fix |
| Firefox 162, Windows, GTX 980 | yes | **no, even with `dom.media.webcodecs.h265.enabled=true`** | HEVC plays in WASM (~60 fps small fixture) |
| Edge 159, Windows, RTX 2080 Super | yes | **no without the paid HEVC Video Extensions** | HEVC plays in WASM (~60 fps small fixture) |
| Safari, iOS 18.3.1 | yes | yes | audio not validated by the benchmark iframe (no user activation) |
| Android TV | — | — | no browser found with a secure context; unsupported for now |

The Firefox Windows caveat is platform-level: the pref only exposes HEVC if
the OS/FFmpeg side has a decoder. Edge follows the Windows Media Foundation
HEVC extension (paid in many regions). Neither is a player limitation; both
fall back to the WASM decoder when the source is small enough.

## Software fallbacks

When WebCodecs is missing or a codec is unsupported, the player can use
FFmpeg/WASM decoders:

| Codec | Vendor | Notes |
|---|---|---|
| HEVC/H.265 | libde265 | 8/10-bit I420, main/most profiles; single-thread by default, opt-in pthread build via `?hevcThreads=1..4` (needs SAB/COOP-COEP) |
| H.264/AVC | `vendor/h264` | 8-bit I420, AVCC→Annex B, avcC extradata |
| AAC | `vendor/aacopus` | 2/5.1 etc., AudioSpecificConfig extradata |
| Opus | `vendor/aacopus` | OpusHead extradata, 48 kHz |
| AC-3/E-AC-3 | `vendor/eac3` | float32, DRC disabled |
| DTS | `vendor/dca` | float32 |
| TrueHD | `vendor/truehd` | float32 |
| MPEG-4 ASP/H.263/DivX/MJPEG | `vendor/mp4v` | I420 |
| MPEG-2 | `vendor/mpeg2` | I420 |
| ASS/SSA | `vendor/libass` | libass + FreeType/FriBidi/HarfBuzz, full styles/positioning/vector |
| PGS / VobSub | `vendor/bitmap` | FFmpeg `pgssub`/`dvdsub`, zlib ContentEncoding |
| PCM | `vendor/pcm` | integer/float |

`?fallback=1` forces the software path for codecs that have a fallback
(diagnostics/E2E only). It does not force VP9/AV1 onto a missing decoder.
Build recipes and LGPL attribution are next to each vendor.

### Threaded software HEVC (opt-in)

`?hevcThreads=1..4` selects the pthread-enabled libde265 build
(`packages/sw-decode/vendor/libde265-threaded/`). It requires WASM threads:
`SharedArrayBuffer`, cross-origin isolation (`COOP: same-origin` +
`COEP: require-corp`, which the player already needs for its audio ring
buffer) and a browser with growable shared memory. When any requirement is
missing, or the module fails to load, the player automatically uses the
single-thread build. Verified in Chromium 158 and Firefox (Playwright
1543): 1080p 8-bit decoder throughput ~2.7× at 4 threads and 4K 10-bit
~2.4×, with pixel-identical output, but 4K remains below real-time
(20–21 fps decoder-only). The default stays single-thread until the build is
validated on GPU-backed Chrome/Edge and Safari/mobile. The player's
Settings menu exposes WebCodecs HW / WebCodecs SW / WASM per video and audio,
plus a 0–4 HEVC WASM thread selector; the benchmark page has a decoder-only
1080p single-vs-multi-thread run. See the vendor `BUILD.md` for the recipe,
worker-pool size and full benchmark table.

## In-player troubleshooting page

`app/troubleshoot.html` (linked from the player footer and the HEVC **How to
fix** dialog) detects the browser/engine, WebCodecs, H.264/HEVC/AV1,
AudioDecoder, VideoFrame, SAB, cross-origin isolation and WebGL2. It asks for
the distribution/browser (auto-filled when possible) and renders a verdict:

- Ladybird → blocked (no WebCodecs implementation);
- Firefox/ESR older than 130 → update;
- Firefox-family with HEVC missing → `dom.media.webcodecs.h265.enabled`;
- LibreWolf/RFP → per-site exemption or global RFP/FPP changes;
- Chromium/Opera/Vivaldi → HEVC falls back to WASM when hardware/WebCodecs
  HEVC is unavailable (Linux always; Windows without a HEVC GPU);
- WebKitGTK without SAB → `JSC_useSharedArrayBuffer=true` test workaround;
- Fedora → RPM Fusion commands, plus the Chromium caveat;
- Debian/Ubuntu/Arch/openSUSE → distro-specific codec commands.

The diagnosis logic is pure and unit-tested in
`app/troubleshoot-core.mjs` / `tests/troubleshoot-core.test.mjs`.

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

## Firefox forks and ESR

| Browser | Base | HEVC by default | Result |
|---|---|---|---|
| Floorp 12.21.5 | Firefox 162 | no | pref `dom.media.webcodecs.h265.enabled` → HEVC WebCodecs, frames at ~60 fps |
| Waterfox 6.7.10 | Firefox 153 | **yes** | H.264 + HEVC WebCodecs work without changes |
| Zen Browser 1.26b | Firefox 162 | no | same pref as Firefox; H.264 works |
| LibreWolf 161.0.1 | Firefox 161 | **no WebCodecs at all** | RFP removes VideoDecoder/AudioDecoder; per-site `privacy.resistFingerprinting.exemptedDomains` + h265 pref (tested with LibreWolf-style prefs) |
| Firefox ESR 153.9 | Firefox 153 | no | H.264 works; HEVC with the pref; current ESR is fine |
| Firefox ESR 128.14 | Firefox 128 | no | **no WebCodecs** (shipped in 130) → update |
| Firefox ESR 115.21 | Firefox 115 | no | **no WebCodecs** → update |

The four forks use a plain Firefox user agent, so the troubleshooting page
cannot distinguish them automatically; select the fork in the form.

## Distro packages

Package versions move; these were checked on 2026-12-10.

- **Debian 13 (trixie)**: `firefox-esr` 153.9 (140.15 in the release pocket,
  153.x via security). Debian's main ffmpeg keeps native H.264/HEVC decoders,
  so Firefox works out of the box. Debian Chromium is built with
  `proprietary_codecs=true`: H.264/AAC play; HEVC needs a hardware decoder.
- **Debian 12 (bookworm)**: `firefox-esr` 140.12/153.x via security; same
  codec situation. **Debian 11 (bullseye)** has Firefox ESR 140.14, still
  WebCodecs-capable. Only ESR ≤128 is a hard blocker.
- **Ubuntu**: Firefox is a snap; H.264/AAC/HEVC software decode works, but
  hardware decode can report Unsupported in `about:support` because of the
  snap's Mesa/FFmpeg stack. Chromium snap ships codecs.
- **Fedora 45** (tested in containers, 2026-12-10):
  - Firefox 162: H.264 WebCodecs and real 5 s playback at 60 fps **out of
    the box** via the libopenh264 decoder in `ffmpeg-free`. Installing
    RPM Fusion full `ffmpeg` did not change H.264 (already true); HEVC
    stayed false.
  - Chromium 158: H.264/AAC WebCodecs and real playback out of the box;
    HEVC false. `chromium-freeworld` was retired in 2023, but the Fedora
    Chromium package itself passed H.264 here; update it if H.264 is
    missing, with Google Chrome/Flathub Chromium as fallbacks.
  - HEVC is gated at the browser/platform layer even with RPM Fusion's
    native HEVC decoder installed. Use the Firefox HEVC pref + a platform
    decoder, WebKitGTK with `gst-libav`, or a browser/OS that exposes HEVC
    WebCodecs.
  - WebKitGTK needs `gstreamer1-plugin-libav`,
    `gstreamer1-plugins-bad-freeworld`, `gstreamer1-plugins-ugly`,
    `gstreamer1-plugin-openh264`, `gstreamer1-vaapi`.
  - Silverblue/Kinoite: `rpm-ostree install` + reboot (or
    `libavcodec-freeworld`).
- **Arch**: `firefox` links the full system ffmpeg (H.264/HEVC); `chromium`
  includes proprietary codecs, HEVC only through a hardware decoder; WebKitGTK
  needs `gst-libav gst-plugins-good gst-plugins-bad gst-plugins-ugly`.
- **openSUSE**: Packman provides the full ffmpeg/GStreamer codecs
  (`sudo zypper install opi && opi codecs`, or install from
  `packman-essentials` with `--allow-vendor-change`).

## Chromium, Chrome, Edge, Opera

- WebCodecs is available since Chromium 94; HEVC decode depends on the
  platform decoder and on a build with proprietary codecs.
- Many Linux Chromium/Opera packages omit HEVC (and sometimes H.264); the
  distro `snap`/official builds are usually better. Opera 94+ advertises HEVC
  on desktop, but Linux packaging still varies.
- Our headless Chromium in CI has no HEVC, so HEVC is exercised through the
  WASM fallback there.
- Tested 2026-12-10: Chromium 159.0.8154.58 (Arch), Opera 142.0.6098.32
  (Chromium 159 + ModLabs libffmpeg 159), Vivaldi 8.3.4191.57 and
  Angelfish 26.08.3 / QtWebEngine 6.140 (Chromium 140) all expose
  H.264/AV1 WebCodecs and `SharedArrayBuffer`, but **HEVC is false** and
  falls back to WASM. Opera, Vivaldi and Angelfish behave like Chromium for
  these features. Vivaldi's `vivaldi-ffmpeg-codecs` adds H.264/AAC, not HEVC
  WebCodecs on Linux.
- Windows differences: Chrome/Chromium/Opera/Vivaldi/Brave use **D3D11VA**
  hardware HEVC and do **not** need the Microsoft Store extension, but they
  have no software HEVC fallback. Edge uses **Media Foundation (MFT)** and
  requires the HEVC Video Extensions. A VM/RDP session without a hardware
  HEVC decoder reports HEVC false for all of them; our player then uses the
  libde265 WASM fallback.
- macOS: Chrome/Edge use VideoToolbox; HEVC is available on supported Macs.

## Safari

- `VideoDecoder` since Safari 16.4; HEVC is supported through the Apple
  platform decoder on macOS/iOS.
- `AudioDecoder` arrived later (Safari 18.7/26 era). Safari 17.3 has no
  AudioDecoder; AAC/Opus software fallbacks now exist and should be retested
  on a local Mac. If the fallback cannot start, the player still plays
  video-only with a clear notice (Opus file: vOut 756, pixel 100, 54 fps).
  Tracked in issue #21.
- Safari 26.4 (Tahoe) reports VideoDecoder, AudioDecoder, AAC, HEVC and SAB;
  BrowserStack decode counters advanced but the cloud canvas capture stayed
  black, so visible-frame verification needs a local Mac.
- `OffscreenCanvas` in workers and cross-origin-isolated `SharedArrayBuffer`
  are required for the same pipeline as Chromium/Firefox.

## BrowserStack cloud (2026-12-10)

BrowserStack Automate was used with an HTTPS tunnel (cloudflared) to the local
player. The BrowserStack Local tunnel over plain HTTP is **not a secure
context** (`bs-local.com`), so WebCodecs and SharedArrayBuffer are undefined;
serving the same app over HTTPS fixes both. Sessions were sandboxless cloud
VMs, no GPU/HEVC extension guaranteed.

| Browser | VideoCodecs API | H.264 | HEVC | AudioDecoder | Observed playback |
|---|---|---|---|---|---|
| Safari 17.3 (Sonoma) | VideoDecoder | yes | no | **missing** | H.264 video-only works (vOut 506, pixel 101). After the graceful-audio fix, a file with Opus audio plays **video-only** (vOut 756, pixel 100, 54 fps) with an "Audio unavailable" notice; audio still needs Safari 18.7/26. |
| Safari 26.4 (Tahoe) | VideoDecoder | yes | **yes** | yes (AAC yes) | Decode counters advance (H.264 vOut 68, HEVC vOut 19) but the canvas capture stayed black in the cloud VM; needs a local Mac confirmation (GPU/render path). |
| Edge 158 (Windows 11) | VideoDecoder | yes | no | yes | H.264 ~64 fps; HEVC falls back to WASM (73 frames), works. |
| Chrome 158 (Windows 11) | VideoDecoder | yes | no | yes | H.264 ~64 fps; HEVC WASM, works. |
| Firefox 161 (Windows 11) | VideoDecoder | yes | no | yes | H.264 ~37 fps (cloud CPU); HEVC WASM ~26 fps. |

Conclusions:
- Stock Windows browsers in BrowserStack have no HEVC WebCodecs without the
  Microsoft HEVC extension; H.264/AAC works.
- Modern Safari 26 exposes HEVC WebCodecs and AudioDecoder; Safari 17.3 does
  not. The player now degrades Safari 17.x to video-only with a clear notice;
  audio requires Safari 18.7/26 (issue #21).
- BrowserStack is useful for API coverage (Safari/Edge/Chrome/Firefox), not
  for GPU/HEVC performance or custom browsers (Opera/Vivaldi/forks/Ladybird).

## WebKitGTK / Epiphany (Linux)

Tested with WebKitGTK 2.54.4 (MiniBrowser) on 2026-12-10:

- After installing the GStreamer codec plugins (`gst-libav`, `gst-plugins-good`,
  `gst-plugins-bad`), WebCodecs reports **H.264, HEVC and AV1 supported**.
  With `JSC_useSharedArrayBuffer=true`, the player runs H.264 and HEVC through
  WebCodecs (`vDec=webcodecs`, frames displayed) — HEVC is smoother than the
  WASM fallback.
- **Without `JSC_useSharedArrayBuffer=true`, `SharedArrayBuffer` is
  `undefined`** even though `crossOriginIsolated` is true. This is a
  WebKitGTK/JSC default, not a COOP/COEP problem. The player now detects it,
  disables audio, and plays video only with an "Audio unavailable" notice
  (tested: vOut 117, 108 posted frames, H.264 WebCodecs); audio still needs
  the JSC workaround. Step-by-step tutorial:
  [`app/webkitgtk-sab.html`](app/webkitgtk-sab.html).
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
- HEVC now plays through the libde265 WASM fallback **and the raw RGBA
  renderer**: 73 decoded frames, 61 posted, visible image (pixel 129), no
  errors. Raw RGBA frames are transferred to the render worker and uploaded
  with `texImage2D` instead of a VideoFrame.
- H.264 now has a FFmpeg/WASM fallback (`vendor/h264`) and should play through
  the raw RGBA renderer even without VideoFrame. A fresh Ladybird retest is
  still needed; WebCodecs itself remains absent (issue #16).
- `SharedArrayBuffer`, `OffscreenCanvas`, WebGL2 and cross-origin isolation
  are available.

## Browser smoke matrix (2026-12-10)

| Browser | Engine | H.264 WebCodecs | HEVC WebCodecs | SAB | Player |
|---|---|---|---|---|---|
| Firefox 159 (Playwright) | Gecko | yes | pref-gated | yes | H.264 yes; HEVC WASM by default, WebCodecs with pref |
| Chromium 159.0.8154.58 | Chromium 159 | yes | no | yes | yes; HEVC WASM |
| Opera 142.0.6098.32 | Chromium 159 | yes | no | yes | yes; HEVC WASM |
| Vivaldi 8.3.4191.57 | Chromium 156/159 reporting | yes | no | yes | yes; HEVC WASM |
| Angelfish 26.08.3 | QtWebEngine 6.140 (Chromium 140) | yes | no | yes | yes; HEVC WASM |
| Floorp 12.21.5 | Gecko 162 | yes | pref-gated | yes | yes; pref enables HEVC WebCodecs |
| Waterfox 6.7.10 | Gecko 153 | yes | yes | yes | yes by default |
| Zen 1.26b | Gecko 162 | yes | pref-gated | yes | yes; pref enables HEVC WebCodecs |
| LibreWolf 161.0.1 | Gecko 161 | no (RFP) | no | yes | blocked by default; exemption + pref |
| Firefox ESR 153.9 | Gecko 153 | yes | pref-gated | yes | yes; pref enables HEVC |
| Firefox ESR 128/115 | Gecko 128/115 | no | no | yes | update: no WebCodecs |
| Fedora 45 Firefox 162 | Gecko 162 | yes | no | yes | H.264 out of the box; HEVC false even with RPM Fusion |
| Fedora 45 Chromium 158 | Chromium 158 | yes | no | yes | H.264 out of the box; HEVC false |
| Debian 13 Firefox ESR 153.9 | Gecko 153 | yes | no | yes | H.264 out of the box; HEVC pref |
| Debian 13 Chromium 156 | Chromium 156 | yes | no | yes | H.264 out of the box; HEVC false |
| WebKitGTK 2.54.4 / MiniBrowser | WebKit | yes | yes | only with `JSC_useSharedArrayBuffer=true` | yes with that option; HEVC WebCodecs |
| Epiphany 51.3 | WebKitGTK 2.54.4 | same | same | same | automation crashed; same engine |
| Ladybird 2026.50.1 | Ladybird | no | no | yes | HEVC via WASM + raw RGBA; H.264 unsupported |

Not tested separately: Edge, Brave, ungoogled Chromium (Chromium engine;
Vivaldi's own ffmpeg build was spot-checked and behaves like Chromium),
Falkon/Qutebrowser (QtWebEngine, covered by Angelfish at engine level).
Floorp/Waterfox/Zen/LibreWolf were tested as real binaries.

## Upstream tracking

Upstream browser issues are tracked on the board with the `area/upstream`
label. See the meta issue "Track upstream browser support for the playback
stack" (#14) and the active per-browser trackers: #10 Firefox HEVC,
#12 Safari/WebKit, #13 Chromium/Opera, #16 Ladybird, #22 WebKitGTK SAB.
RFP/FPP (#11), old ESR (#18) and Fedora packaging (#19) were closed as
not planned; the manual workarounds and notes remain in this document.
