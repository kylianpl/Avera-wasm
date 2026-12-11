# vendor/libass — ASS/SSA renderer

`libass.mjs` is a WebAssembly build of libass 0.17.5 (ISC) with FreeType,
FriBidi 1.0.16 (LGPL-2.1+) and HarfBuzz (MIT) support. The C bridge
`bridge.c` is original (ISC). Fontconfig is disabled; fonts are supplied by
the player (default Liberation Sans + ASS attachments can be added through
`assr_add_font`).

## Reproduce

Build FriBidi (static) and the Emscripten FreeType/HarfBuzz ports, then
libass and the bridge:

```sh
# FriBidi
cd /tmp/opencode/libassbuild
curl -L -o fribidi.tar.xz https://github.com/fribidi/fribidi/releases/download/v1.0.16/fribidi-1.0.16.tar.xz
tar xf fribidi.tar.xz && cd fribidi-1.0.16
export PATH="/usr/lib/emscripten:$PATH"
emconfigure ./configure --prefix=/tmp/opencode/libassbuild/fribidi-install \
  --disable-shared --enable-static --host=wasm32
emmake make -j16 && emmake make install

# libass
cd /tmp/opencode/libassbuild
curl -L -o libass.tar.xz https://github.com/libass/libass/releases/download/0.17.5/libass-0.17.5.tar.xz
tar xf libass.tar.xz && cd libass-0.17.5
export PKG_CONFIG_PATH="/tmp/opencode/libassbuild/fribidi-install/lib/pkgconfig:/root/.cache/emscripten/sysroot/lib/pkgconfig"
export FRIBIDI_CFLAGS="-I/tmp/opencode/libassbuild/fribidi-install/include/fribidi -DFRIBIDI_LIB_STATIC"
export FRIBIDI_LIBS="-L/tmp/opencode/libassbuild/fribidi-install/lib -lfribidi"
emconfigure ./configure --host=wasm32 --prefix=/tmp/opencode/libassbuild/libass-install \
  --disable-shared --enable-static --disable-fontconfig \
  --disable-require-system-font-provider --disable-test --disable-compare
emmake make -j16

emcc /workspace/avera-wasm/packages/sw-decode/vendor/libass/bridge.c \
  libass/.libs/libass.a /tmp/opencode/libassbuild/fribidi-install/lib/libfribidi.a \
  -I. -I/tmp/opencode/libassbuild/fribidi-install/include/fribidi \
  -sUSE_FREETYPE=1 -sUSE_HARFBUZZ=1 \
  -s MODULARIZE=1 -s EXPORT_ES6=1 -s SINGLE_FILE=1 -s ALLOW_MEMORY_GROWTH=1 \
  -s ENVIRONMENT=node,worker -s FILESYSTEM=0 -s MALLOC=emmalloc -sSUPPORT_LONGJMP=1 \
  -s EXPORTED_RUNTIME_METHODS=cwrap,HEAPU8,HEAPU32,HEAP32 \
  -s EXPORTED_FUNCTIONS=_malloc,_free,_assr_create,_assr_add_font,_assr_set_fonts,_assr_header,_assr_chunk,_assr_set_frame_size,_assr_render,_assr_clear,_assr_destroy \
  -Oz -flto -o /workspace/avera-wasm/packages/sw-decode/vendor/libass/libass.mjs
```

`assr_render` composes libass `ASS_Image` bitmaps (color format `0xRRGGBBAA`,
ASS alpha inverted) into a transparent RGBA frame.

`assr_create` deliberately does **not** call `ass_set_fonts`; libass snapshots
its embedded-font provider there. Call `assr_add_font` for the default and
Matroska attachment fonts first, then `assr_set_fonts`, then feed the header.
