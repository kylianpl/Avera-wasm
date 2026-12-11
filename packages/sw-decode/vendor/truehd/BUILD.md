# vendor/truehd — software TrueHD decoder (Phase 4 audio fallback)

`truehd.mjs` (generated, versioned like `dca`) = WebAssembly build
**decode-only** of FFmpeg's native `truehd` decoder (`libavcodec` +
`libavutil`, **LGPL-2.1-or-later** — source:
https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz, unmodified). Same
recipe as `vendor/dca/BUILD.md`; no third-party code reused, C bridge
`bridge.c` original (adapted from dca: FLTP + S32P accepted — TrueHD
outputs s32p 24-bit, converted to float).

Usage: TrueHD/MLP (Blu-ray/UHD — neither WebCodecs nor MSE handled: when
isConfigSupported fails, worker.js falls back to
setupFallbackAudioDecoder → ff_init_decoder(truehd)). Typically 40-sample
units (@48kHz); Atmos extensions (objects) ignored
(core 5.1/7.1 decoded, v1).

## Reproducing the build

Prerequisites: `emcc` (Arch package `emscripten`), `make`, `xz`.

```sh
mkdir -p /tmp/opencode/truehdbuild && cd /tmp/opencode/truehdbuild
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
    --enable-decoder=truehd \
    --cc="emcc" \
    --cxx=em++ \
    --ar=emar \
    --ranlib=emranlib \
    --extra-cflags="-DNDEBUG -Oz -flto" \
    --extra-ldflags="-Oz -flto"

emmake make -j"$(nproc)" libavcodec/libavcodec.a libavutil/libavutil.a

emcc /workspace/avera-wasm/packages/sw-decode/vendor/truehd/bridge.c \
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
    -s EXPORTED_FUNCTIONS=_malloc,_free,_truehd_create,_truehd_decode,_truehd_flush,_truehd_free \
    -Oz -flto \
    -o /workspace/avera-wasm/packages/sw-decode/vendor/truehd/truehd.mjs
```

Choices: no encoders, no `-msimd128` (maximum compatibility),
`ENVIRONMENT=node,worker` (decode worker + Node tests), `.mjs` ES module,
`SINGLE_FILE` (no wasm fetch → works in worker AND in `file:`).

## Verification

`node --test tests/sw-decode-truehd.test.mjs`: TrueHD units (6ch 48kHz,
40 samples, extracted via stream-copy from
`jellyfish-140-mbps-4k-uhd-hevc-10bit.mkv`, see the test) decoded to
interleaved FLT, levels compared against native
(`ffmpeg -threads 1 -c:a truehd -f f32le`, RMS within 1e-3 — float LSB
across versions) + strict determinism (2 sessions + resume after flush).
