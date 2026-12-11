# vendor/aacopus — decode-only AAC/Opus fallback

`aacopus.mjs` is a WebAssembly build of the native FFmpeg `aac` and `opus`
decoders (`libavcodec` + `libavutil` + `libswresample`, **LGPL-2.1-or-later**,
source: https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz, unmodified). The C
bridge `bridge.c` is original (ISC).

## Reproduce

```sh
mkdir -p /tmp/opencode/aacopusbuild && cd /tmp/opencode/aacopusbuild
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
  --enable-avcodec --enable-swresample \
  --enable-decoder=aac --enable-decoder=opus \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib \
  --extra-cflags="-DNDEBUG -Oz -flto" --extra-ldflags="-Oz -flto"

emmake make -j"$(nproc)" libavcodec/libavcodec.a libavutil/libavutil.a libswresample/libswresample.a

emcc /workspace/avera-wasm/packages/sw-decode/vendor/aacopus/bridge.c \
  libavcodec/libavcodec.a libavutil/libavutil.a libswresample/libswresample.a -I. \
  -s MODULARIZE=1 -s EXPORT_ES6=1 -s SINGLE_FILE=1 -s ALLOW_MEMORY_GROWTH=1 \
  -s ENVIRONMENT=node,worker -s FILESYSTEM=0 -s MALLOC=emmalloc -s SUPPORT_LONGJMP=0 \
  -s EXPORTED_RUNTIME_METHODS=cwrap,HEAPU8,HEAPF32,HEAP32 \
  -s EXPORTED_FUNCTIONS=_malloc,_free,_aacopus_create,_aacopus_decode,_aacopus_flush,_aacopus_free \
  -Oz -flto -o /workspace/avera-wasm/packages/sw-decode/vendor/aacopus/aacopus.mjs
```

The decoder outputs interleaved float32. AAC uses the container extradata
(AudioSpecificConfig); Opus uses its extradata when present. DRC/format
conversion is not applied; the Web Audio gain owns volume.
