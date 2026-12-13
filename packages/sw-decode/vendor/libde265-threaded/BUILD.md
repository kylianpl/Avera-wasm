# vendor/libde265-threaded — pthread libde265 build (opt-in HEVC fallback)

`libde265.mjs` / `libde265.wasm` are a WebAssembly build of the same
[libde265](https://github.com/strukturag/libde265) decoder used by
`vendor/libde265/`, built **with Emscripten pthreads** and a bounded
4-worker pool. The JS wrapper/bindings come from
[`yume-chan/libde265`](https://github.com/yume-chan/libde265) at
`b5eb3b6` (libde265 1.0.16); the decoder is unmodified upstream code.
License: **LGPL-3.0** (see [`../../../../LICENSES/LGPL-3.0-or-later.txt`](../../../../LICENSES/LGPL-3.0-or-later.txt)
and `THIRD_PARTY_NOTICES.md`).

The single-thread build in `../libde265/` remains the default and the
fallback. The player selects this build only when **all** of the following
hold:

- `?hevcThreads=1..4` is set (opt-in while the build is validated), and
- the page/worker is cross-origin isolated with `SharedArrayBuffer`
  available (the player already requires COOP/COEP for its ring buffer),
  and
- loading the threaded module succeeds.

Otherwise `packages/sw-decode/src/index.js` keeps using the single-thread
module. If `startWorkerThreads()` fails after a successful load, that
session decodes single-threaded in the threaded module (still correct, no
crash).

## Runtime selection

| Request | Behaviour |
|---|---|
| no `?hevcThreads` (default) | single-thread `vendor/libde265/` (unchanged) |
| `?hevcThreads=N` (1–4), SAB + COI | threaded build, `N` libde265 worker threads |
| `?hevcThreads=N`, no SAB/COI/Worker | warning, single-thread build |
| threaded module fails to load | warning, single-thread build |
| Node unit tests | single-thread build (`canUseThreadedHEVC()` is false) |

The pool is exactly 4 workers. Do **not** raise `PTHREAD_POOL_SIZE` without
re-measuring: on the benchmark host, pools larger than the number of active
libde265 threads were dramatically slower (see below). The main thread also
runs the player's decode worker, so 4 is a deliberate bound.

## Build recipe

Toolchain used: Emscripten `7.0.2-git (77bd61788958e87dc61248b1b6675294bcc46290)`,
CMake, Node 26. Build from the wrapper source, not from the vendored files:

```sh
git clone https://github.com/yume-chan/libde265.git
cd libde265
git checkout b5eb3b6
export PATH="/usr/lib/emscripten:$PATH"   # emcc/em++/emmake/emcmake

# libde265 + bindings, pthread-enabled
emcmake cmake -S . -B build-threaded \
  -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=OFF \
  -DENABLE_SDL=OFF \
  -DENABLE_DECODER=OFF \
  -DCMAKE_REQUIRED_DEFINITIONS=-D__x86_64 \
  -DCMAKE_C_FLAGS="-msimd128 -flto -pthread" \
  -DCMAKE_CXX_FLAGS="-msimd128 -flto -pthread" \
  -DCMAKE_EXE_LINKER_FLAGS="-pthread"
emmake make -C build-threaded -j"$(nproc)"

# Link the module (em++, not emcc: embind needs the C++ runtime)
mkdir -p build-threaded/wasm
em++ -o build-threaded/wasm/libde265.mjs \
  -flto -O3 -pthread \
  -sSTACK_SIZE=128000 \
  -sALLOW_MEMORY_GROWTH \
  -sENVIRONMENT=worker \
  -sMODULARIZE \
  -sNO_DYNAMIC_EXECUTION \
  -sWASM_BIGINT \
  -sPTHREAD_POOL_SIZE=4 \
  -sPTHREAD_POOL_SIZE_STRICT=2 \
  -sGROWABLE_ARRAYBUFFERS=2 \
  -lembind \
  -I. -Ibuild-threaded \
  embind.cpp build-threaded/libde265/libde265.a
```

Notes:

- `-sEVAL_CTORS=2` (used by the single-thread build) is **incompatible with
  pthreads** in this Emscripten version (`#error ... passive segments`);
  it is omitted here.
- `-sEMBIND_AOT` is only meaningful with `MODULARIZE=instance`; it is
  omitted (it was a no-op warning in the original recipe).
- `-sGROWABLE_ARRAYBUFFERS=2` is required by Emscripten for
  `ALLOW_MEMORY_GROWTH` + shared memory (growable `SharedArrayBuffer`).
  The module uses `WebAssembly.Memory.prototype.toResizableBuffer()` at
  init; browsers without it reject the load and the player falls back to
  the single-thread build.
- The wrapper exposes `Decoder.startWorkerThreads(n)`. The player calls it
  with `?hevcThreads=` (capped at 4), on top of `de265_start_worker_threads`.

The single-thread build in `../libde265/` is reproduced by the wrapper's
original `build.sh` (no `-pthread`, `PTHREAD_POOL_SIZE` absent,
`-sEVAL_CTORS=2`). See [`../libde265/BUILD.md`](../libde265/BUILD.md).

## Browser support / requirements

WASM threads need a shared `WebAssembly.Memory`, which needs
`SharedArrayBuffer`, which needs cross-origin isolation:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

The player's `server.mjs` already sends both headers (and its audio ring
buffer already requires them), so the threaded build works with the normal
pipeline. `packages/sw-decode/src/index.js` additionally checks:

```js
typeof SharedArrayBuffer === "function" &&
typeof Worker === "function" &&
typeof self !== "undefined" &&
globalThis.crossOriginIsolated !== false
```

Tested:

| Browser | 1080p 8-bit | 4K 10-bit | Notes |
|---|---|---|---|
| Chromium 158 headless (SwiftShader) | loads, decodes, pixel-identical | loads, decodes, pixel-identical | 4 workers |
| Playwright Firefox 1543 headless | loads, decodes, pixel-identical | loads, decodes, pixel-identical | 4 workers |
| Safari / mobile | not tested | not tested | needs on-device validation |
| non-COI page / no SAB | not used | not used | single-thread fallback |

The threaded module also creates **4 origin-scoped workers** (one per pool
slot) in addition to the player's decode/demux/render workers. That is the
main memory/CPU cost on low-end devices; gate it on core count and available
memory if it is ever enabled by default.

## Benchmark method

Host: AMD Ryzen 7 5800X (8C/16T), 64 GB RAM, Linux, no CPU quota.
Browsers: system Chromium 158 headless (SwiftShader) and Playwright
Firefox 1543 headless. Server: `node server.mjs` with COOP/COEP over
`http://127.0.0.1`.

Samples (generated locally with the system FFmpeg/libx265, real content):

- **1080p 8-bit:** 1920×1080, 23.976 fps, x265 CRF 22 (10 s and 30 s clips).
- **4K 10-bit:** 3840×2160, 23.976 fps, `yuv420p10le`, x265 preset fast
  CRF 24, upscaled from the same 1080p source (8 s and 15 s clips).

Decoder microbenchmark (`bench.html`): split the Annex-B elementary stream
into access units (VCL `first_slice_segment_in_pic_flag`), `pushNal` every
NAL, `pushEndOfFrame`, drain `decode()` exactly like
`HEVCSession._drain()`, and copy every image to dense I420 with the same
plane conversion as the player. Three passes; median of passes 2–3. This
isolates libde265 from demux/render/network.

Real-player pipeline: `app/index.html?fallback=1&debug=1&hevcThreads=0|4`,
play 20 s (1080p) / 13 s (4K), then read `__averaDebug.stats()` and
`__renderStats`. `drawnFps = renderDrawn / seconds`. `lateDropped`,
`staleDropped`, `vBuf`, `vQ`, `drawMs` come from the normal stats.
Memory is the browser's `performance.measureUserAgentSpecificMemory()`
(Chromium; includes the wasm heaps) plus whole-browser peak RSS.

Pixel equality: FNV-1a over every I420 byte of every decoded frame was
identical for single-thread, 2-thread and 4-thread runs on both samples
(1080p hash `1498696896`, 4K hash `155895044` over 239/191 frames).

## Results

Decoder microbenchmark, fps (median of 3 runs; 4 threads unless noted):

| Sample | Chromium 1T | Chromium 2T | Chromium 4T | Firefox 1T | Firefox 2T | Firefox 4T |
|---|---:|---:|---:|---:|---:|---:|
| 1080p 8-bit | 36.5 | 61.0 | **98.8** | 35.6 | 62.5 | **96.8** |
| 4K 10-bit | 8.5 | 14.7 | **20.7** | 8.9 | 14.5 | **21.4** |

4-thread speedup: **2.71×** (Chromium 1080p), **2.44×** (Chromium 4K),
**2.72×** (Firefox 1080p), **2.40×** (Firefox 4K). First frame latency
also drops: 1080p 59→26 ms (Chromium), 63→26 ms (Firefox); 4K 167→65 ms
(Chromium), 172→76 ms (Firefox).

Real-player pipeline (drawn frames / `drawnFps`, 4 threads vs single):

| Browser | Sample | 1T drawn | 1T drawnFps | 4T drawn | 4T drawnFps | 1T stale | 4T stale |
|---|---|---:|---:|---:|---:|---:|---:|
| Chromium | 1080p | 122 / 20 s | 6.1 | 366 / 20 s | 18.3 | 291 | 46 |
| Chromium | 4K 10-bit | 8 / 13 s | 0.62 | 27 / 13 s | 2.08 | 31 | 104 |
| Firefox | 1080p | 363 / 20 s | 18.15 | 405 / 20 s | 20.25 | 49 | 7 |
| Firefox | 4K 10-bit | 52 / 13 s | 4.0 | 189 / 13 s | 14.54 | 8 | 21 |

(`lateDropped` stayed 0 in all runs; `drawMs` 4.7–6.7 ms Chromium,
2.5–5.1 ms Firefox. Headless Chromium renders with SwiftShader, so its
absolute draw rate is much lower than a GPU-backed browser.)

Memory:

| Browser / sample | 1T UA memory | 4T UA memory | whole-browser peak RSS |
|---|---:|---:|---:|
| Chromium 1080p | 90 MB | 166 MB | 478 → 476 MB |
| Chromium 4K 10-bit | 137 MB | 463 MB | 584 → 609 MB |
| Firefox 1080p | n/a | n/a | 730 → 434 MB (noise across launches) |
| Firefox 4K 10-bit | n/a | n/a | 407 → 533 MB |

Firefox CPU during 4K playback rose from 1.86 to 3.58 cores (3.6× more
frames drawn); 1080p stayed at ~1.8–2.0 cores because playback is
presentation-bound. Chromium whole-browser CPU is dominated by SwiftShader
in both configurations, so it is not a clean decoder-CPU metric.

Pool-size experiment (1080p microbench, same module/wasm, Chromium):
`PTHREAD_POOL_SIZE=4` with 4 active threads = 104 fps; pool 5 with 4 active
= 84 fps; pool 6 = 67 fps; pool 8 = 35 fps regardless of active count.
Preallocating more Emscripten workers than are used is harmful on this
setup — keep the pool at 4 and start exactly 4 threads when threads are
enabled.

## Conclusion / recommendation

- The gain is real: ~2.4–2.7× decoder throughput and ~2× lower first-frame
  latency at 4 threads, with bit-identical output.
- 1080p threaded reaches 96–99 fps decoder-only, comfortably above 24 fps.
  End-to-end it helps a lot where the single-thread decoder was below real
  time (Chromium headless 6.1→18.3 fps drawn); on Firefox, where single
  thread already nearly kept up (18.2→20.3 fps), the presentation cap
  limits the visible gain.
- 4K 10-bit remains **not real-time**: 20–21 fps decoder-only and 14.5 fps
  drawn in Firefox (2 fps in headless Chromium/SwiftShader). Threads are
  not a 4K solution; keep the existing 4K policy of not auto-switching to
  WASM.
- Ship as **opt-in** (`?hevcThreads=4`) now, keep single-thread as the
  default/fallback. Default-on for 1080p-class HEVC on COI browsers with
  ≥4 cores is a reasonable follow-up after validation on real (GPU-backed)
  Chrome/Edge and a Safari/mobile check, with a memory/core-count gate.
