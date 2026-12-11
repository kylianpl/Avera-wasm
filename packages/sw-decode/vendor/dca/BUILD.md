# vendor/dca — software DTS decoder (Phase 4 audio fallback)

`dca.mjs` (generated, versioned like `eac3`) = WebAssembly build
**decode-only** of FFmpeg's native `dca` decoder (DTS core) (`libavcodec` +
`libavutil`, **LGPL-2.1-or-later** — source:
https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz, unmodified). Same
recipe as `vendor/eac3/BUILD.md`; no third-party code reused, C bridge
`bridge.c` original (adapted from eac3: FLTP → interleaved float32).

Usage: DTS core (Blu-ray, DVD, TS broadcast — neither WebCodecs nor MSE
handled: when isConfigSupported fails, worker.js falls back to
setupFallbackAudioDecoder → ff_init_decoder(dts)). HD extensions
(X96/XCH/XLL) ignored (core only, v1); outputs 512/1024/2048
samples/frame depending on nblks.

## Reproducing the build

Prerequisites: `emcc` (Arch package `emscripten`), `make`, `xz`.

```sh
mkdir -p /tmp/opencode/dcabuild && cd /tmp/opencode/dcabuild
curl -sL -o ffmpeg.tar.xz https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz
tar xf ffmpeg.tar.xz && cd ffmpeg-8.1.2

export PATH="/usr/lib/emscripten:$PATH"
emconfigure ./configure \
    --target-os=none \
    --arch=x86_32 \
    --enable-cross-compile \
    --disable-asm \
    --disable-x86asm \
    --disable-inline-asm \
    --disable-programs \
    --disable-doc \
    --disable-debug \
    --disable-all \
    --disable-everything \
    --disable-autodetect \
    --disable-pthreads \
    --disable-runtime-cpudetect \
    --disable-swresample \
    --disable-swscale \
    --disable-avformat \
    --disable-avfilter \
    --disable-avdevice \
    --enable-avcodec \
    --enable-decoder=dca \
    --cc="emcc" \
    --cxx=em++ \
    --ar=emar \
    --ranlib=emranlib \
    --extra-cflags="-DNDEBUG -Oz -flto" \
    --extra-ldflags="-Oz -flto"

emmake make -j"$(nproc)" libavcodec/libavcodec.a libavutil/libavutil.a

emcc /workspace/avera-wasm/packages/sw-decode/vendor/dca/bridge.c \
    libavcodec/libavcodec.a libavutil/libavutil.a \
    -I. \
    -s MODULARIZE=1 \
    -s EXPORT_ES6=1 \
    -s SINGLE_FILE=1 \
    -s ALLOW_MEMORY_GROWTH=1 \
    -s ENVIRONMENT=node,worker \
    -s FILESYSTEM=0 \
    -s MALLOC=emmalloc \
    -s SUPPORT_LONGJMP=0 \
    -s EXPORTED_RUNTIME_METHODS=cwrap,HEAPU8,HEAPF32,HEAP32 \
    -s EXPORTED_FUNCTIONS=_malloc,_free,_dca_create,_dca_decode,_dca_flush,_dca_free \
    -Oz -flto \
    -o /workspace/avera-wasm/packages/sw-decode/vendor/dca/dca.mjs
```

Choices: no encoders, no `-msimd128` (maximum compatibility),
`ENVIRONMENT=node,worker` (decode worker + Node tests), `.mjs` ES module,
`SINGLE_FILE` (no wasm fetch → works in worker AND in `file:`).

## Verification

`node --test tests/sw-decode-dca.test.mjs`: DTS core frames (4ch 48kHz,
512 samples, extracted from
https://samples.ffmpeg.org/A-codecs/DTS/dts/3-1.dts — see the test)
decoded to interleaved FLT, compared bit-for-bit (±1e-6, float) against
`ffmpeg -threads 1 -c:a dca -f f32le` (same native FFmpeg).
