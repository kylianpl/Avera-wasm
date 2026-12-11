# vendor/bitmap — PGS / VobSub bitmap subtitles

`bitmap.mjs` is a WebAssembly build of the FFmpeg `pgssub` and `dvdsub`
subtitle decoders (`libavcodec` + `libavutil` + `libswresample`,
**LGPL-2.1-or-later**, source: https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz,
unmodified). The C bridge `bridge.c` is original (ISC). Matroska zlib
(`ContentEncoding`) packets are decompressed in JS with `DecompressionStream`.

## Reproduce

```sh
mkdir -p /tmp/opencode/bitmapbuild && cd /tmp/opencode/bitmapbuild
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
  --enable-avcodec --enable-swresample --enable-decoder=pgssub --enable-decoder=dvdsub \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib \
  --extra-cflags="-DNDEBUG -Oz -flto" --extra-ldflags="-Oz -flto"

emmake make -j"$(nproc)" libavcodec/libavcodec.a libavutil/libavutil.a libswresample/libswresample.a

emcc /workspace/avera-wasm/packages/sw-decode/vendor/bitmap/bridge.c \
  libavcodec/libavcodec.a libavutil/libavutil.a libswresample/libswresample.a -I. \
  -s MODULARIZE=1 -s EXPORT_ES6=1 -s SINGLE_FILE=1 -s ALLOW_MEMORY_GROWTH=1 \
  -s ENVIRONMENT=node,worker -s FILESYSTEM=0 -s MALLOC=emmalloc -sSUPPORT_LONGJMP=1 \
  -s EXPORTED_RUNTIME_METHODS=cwrap,HEAPU8,HEAP32 \
  -s EXPORTED_FUNCTIONS=_malloc,_free,_bitmap_create,_bitmap_decode,_bitmap_flush,_bitmap_free \
  -Oz -flto -o /workspace/avera-wasm/packages/sw-decode/vendor/bitmap/bitmap.mjs
```

The bridge outputs a cropped RGBA bitmap plus its top-left position; the
render worker draws it at the cue's start/end time.
