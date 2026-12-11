# vendor/h264 — decode-only H.264/AVC fallback

`h264.mjs` is a WebAssembly build of the native FFmpeg `h264` decoder
(`libavcodec` + `libavutil` + `libswresample`, **LGPL-2.1-or-later**, source:
https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz, unmodified). The C bridge
`bridge.c` is original (ISC). H.264 is normally decoded by WebCodecs; this
path is used only when the browser does not expose a usable VideoDecoder.

## Reproduce

```sh
mkdir -p /tmp/opencode/h264build && cd /tmp/opencode/h264build
curl -sL -o ffmpeg.tar.xz https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz
tar xf ffmpeg.tar.xz && cd ffmpeg-8.1.2
export PATH="/usr/lib/emscripten:$PATH"

emconfigure ./configure \
  --target-os=none --arch=x86_32 --enable-cross-compile \
  --disable-asm --disable-x86asm --disable-inline-asm \
  --disable-programs --disable-doc --disable-debug \
  --disable-all --disable-everything --disable-autodetect \
  --disable-pthreads --disable-runtime-cpudetect \
  --disable-swscale --disable-avformat --disable-avfilter --disable-avdevice \
  --enable-avcodec --enable-swresample --enable-decoder=h264 \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib \
  --extra-cflags="-DNDEBUG -Oz -flto" --extra-ldflags="-Oz -flto"

emmake make -j"$(nproc)" libavcodec/libavcodec.a libavutil/libavutil.a libswresample/libswresample.a

emcc /workspace/avera-wasm/packages/sw-decode/vendor/h264/bridge.c \
  libavcodec/libavcodec.a libavutil/libavutil.a libswresample/libswresample.a -I. \
  -s MODULARIZE=1 -s EXPORT_ES6=1 -s SINGLE_FILE=1 -s ALLOW_MEMORY_GROWTH=1 \
  -s ENVIRONMENT=node,worker -s FILESYSTEM=0 -s MALLOC=emmalloc -s SUPPORT_LONGJMP=0 \
  -s EXPORTED_RUNTIME_METHODS=cwrap,HEAPU8,HEAP32 \
  -s EXPORTED_FUNCTIONS=_malloc,_free,_h264_create,_h264_decode,_h264_flush,_h264_free \
  -Oz -flto -o /workspace/avera-wasm/packages/sw-decode/vendor/h264/h264.mjs
```

The JS session converts length-prefixed AVCC packets to Annex B and passes
the container extradata (avcC). Output is dense I420 (8-bit); 10-bit H.264
is not yet converted.
