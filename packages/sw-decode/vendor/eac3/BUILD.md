# vendor/eac3 — software AC-3/E-AC-3 decoder (Phase 4 audio fallback)

`eac3.mjs` (generated, versioned like `libde265`) = WebAssembly build
**decode-only** of FFmpeg's native `ac3` + `eac3` decoders
(`libavcodec` + `libavutil`, **LGPL-2.1-or-later** — same family as
`vendor/libde265`). The C bridge is `bridge.c` (original, ISC).

Recipe reference: mediabunny `@mediabunny/ac3` (FFmpeg build with
`--disable-everything` + `--enable-decoder=ac3/eac3`, same `emconfigure`
flags); only the *build recipe* is reused from it
(documented in their README), not the code (their glue + framework are
MPL-2.0 and coupled to mediabunny — rejected here).

## Reproducing the build

Prerequisites: `emcc` (Arch package `emscripten`, tested 6.0.9), `make`, `xz`.

```sh
cd /tmp/opencode/eac3build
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
    --enable-decoder=ac3 \
    --enable-decoder=eac3 \
    --cc="emcc" \
    --cxx=em++ \
    --ar=emar \
    --ranlib=emranlib \
    --extra-cflags="-DNDEBUG -Oz -flto" \
    --extra-ldflags="-Oz -flto"

emmake make -j"$(nproc)" libavcodec/libavcodec.a libavutil/libavutil.a

emcc /workspace/avera-wasm/packages/sw-decode/vendor/eac3/bridge.c \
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
    -s EXPORTED_FUNCTIONS=_malloc,_free,_eac3_create,_eac3_decode,_eac3_flush,_eac3_free \
    -Oz -flto \
    -o /workspace/avera-wasm/packages/sw-decode/vendor/eac3/eac3.mjs
```

Choices vs the mediabunny recipe: no encoders, no `-msimd128`
(maximum compatibility; (E)AC-3 decoding remains very comfortably
real-time without SIMD), `ENVIRONMENT=node,worker` (decode worker +
Node tests), `.mjs` ES module output (the repo has no
`package.json`, `.js` would be ambiguous CJS/ESM under Node), `SINGLE_FILE`
(no wasm fetch → works in worker AND in `file:` for the tests).

## Verification

`node --test tests/sw-decode-eac3.test.mjs`: (E)AC-3 packets → PCM
float compared bit-for-bit (tolerance 1e-6) against `ffmpeg -drc_scale 0
-c:a {ac3,eac3} -ac 2 -ar 48000 -f f32le` (native reference from the same
FFmpeg — `-drc_scale 0` on both sides because the bridge disables DRC:
full-level and bit-exact output after flush+resume).
