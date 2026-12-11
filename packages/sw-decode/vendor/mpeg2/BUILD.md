# vendor/mpeg2 — software MPEG-1/2 video decoder (Phase 4 video fallback)

`mpeg2.mjs` (generated, versioned like `eac3`/`mp4v`) = WebAssembly build
**decode-only** of FFmpeg's native `mpeg2video` decoder (`libavcodec` +
`libavutil`, **LGPL-2.1-or-later** — source:
https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz, unmodified). Same
recipe as `vendor/mp4v/BUILD.md`; no third-party code reused, C bridge
`bridge.c` original (adapted from mp4v: planar 8-bit YUV → dense I420).

Usage: MPEG-2 video (DVD, TV, TS broadcast — neither WebCodecs nor libde265).
Interlacing is not deinterlaced (fields copied as-is, v1);
no B-frame reordering on the session side (fixtures `-bf 0`, same
limitation documented as mp4v/AVI).

## Reproducing the build

Prerequisites: `emcc` (Arch package `emscripten`), `make`, `xz`.

```sh
mkdir -p /tmp/opencode/mpeg2build && cd /tmp/opencode/mpeg2build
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
    --enable-decoder=mpeg2video \
    --cc="emcc" \
    --cxx=em++ \
    --ar=emar \
    --ranlib=emranlib \
    --extra-cflags="-DNDEBUG -Oz -flto" \
    --extra-ldflags="-Oz -flto"

emmake make -j"$(nproc)" libavcodec/libavcodec.a libavutil/libavutil.a

emcc /workspace/avera-wasm/packages/sw-decode/vendor/mpeg2/bridge.c \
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
    -s EXPORTED_FUNCTIONS=_malloc,_free,_mpeg2_create,_mpeg2_decode,_mpeg2_flush,_mpeg2_free \
    -Oz -flto \
    -o /workspace/avera-wasm/packages/sw-decode/vendor/mpeg2/mpeg2.mjs
```

Choices: no encoders, no `-msimd128` (maximum compatibility),
`ENVIRONMENT=node,worker` (decode worker + Node tests), `.mjs` ES module,
`SINGLE_FILE` (no wasm fetch → works in worker AND in `file:`).

## Verification

`node --test tests/sw-decode-mpeg2.test.mjs`: MPEG-2 packets (TS 640x360,
progressive, `-bf 0`) → I420 compared against
`ffmpeg -threads 1 -c:v mpeg2video -f rawvideo` (same native FFmpeg).
