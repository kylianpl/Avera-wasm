# vendor/mp4v — software MPEG-4 ASP and friends decoder (Phase 4 video fallback)

`mp4v.mjs` (generated, versioned like `libde265`/`eac3`) = WebAssembly build
**decode-only** of FFmpeg's native `mpeg4` + `h263` + `msmpeg4v1/v2/v3` +
`mjpeg` decoders (`libavcodec` + `libavutil`, **LGPL-2.1-or-later** —
source: https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz, unmodified).
Same recipe as `vendor/eac3/BUILD.md` (whose method is reused,
also documented by mediabunny `@mediabunny/ac3`), extended to these
video decoders; no third-party code reused, C bridge `bridge.c` original.

Usage: XVID/DIVX (MPEG-4 ASP, neither WebCodecs nor libde265), H.263,
DivX 3 (MSMPEG4v3 — the FFmpeg decoder registers under the name `msmpeg4`,
a quirk handled in `compat.js`), MJPEG (yuvj 420/422/444 → I420).
MPEG-4 B-frames are not reordered (no ctts in AVI;
fixtures `-bf 0`, same limitation documented as the AVI demuxer).

## Reproducing the build

Prerequisites: `emcc` (Arch package `emscripten`), `make`, `xz`.

```sh
mkdir -p /tmp/opencode/mp4vbuild && cd /tmp/opencode/mp4vbuild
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
    --enable-decoder=mpeg4 \
    --enable-decoder=h263 \
    --enable-decoder=msmpeg4v1 \
    --enable-decoder=msmpeg4v2 \
    --enable-decoder=msmpeg4v3 \
    --enable-decoder=mjpeg \
    --cc="emcc" \
    --cxx=em++ \
    --ar=emar \
    --ranlib=emranlib \
    --extra-cflags="-DNDEBUG -Oz -flto" \
    --extra-ldflags="-Oz -flto"

emmake make -j"$(nproc)" libavcodec/libavcodec.a libavutil/libavutil.a

emcc /workspace/avera-wasm/packages/sw-decode/vendor/mp4v/bridge.c \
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
    -s EXPORTED_RUNTIME_METHODS=cwrap,HEAPU8,HEAP32 \
    -s EXPORTED_FUNCTIONS=_malloc,_free,_mp4v_create,_mp4v_decode,_mp4v_flush,_mp4v_free \
    -Oz -flto \
    -o /workspace/avera-wasm/packages/sw-decode/vendor/mp4v/mp4v.mjs
```

Choices: no encoders, no `-msimd128` (maximum compatibility),
`ENVIRONMENT=node,worker` (decode worker + Node tests), `.mjs` ES module,
`SINGLE_FILE` (no wasm fetch → works in worker AND in `file:`).

## Verification

`node --test tests/sw-decode-mp4v.test.mjs`: XVID/H263/MJPEG packets →
I420 compared bit-for-bit (tolerance 0, otherwise 1e-6) against
`ffmpeg -threads 1 -c:v {mpeg4,h263,mjpeg} -f rawvideo` (same native FFmpeg).
