# vendor/libde265 — decode-only HEVC fallback (single-thread)

`libde265.mjs` / `libde265.wasm` are the `@yume-chan/libde265` WebAssembly
build (libde265 1.0.16, **LGPL-3.0**) used by the player when WebCodecs
cannot decode HEVC. This is the default build; it does **not** use
`SharedArrayBuffer` or worker threads. The opt-in pthread build lives in
[`../libde265-threaded/`](../libde265-threaded/BUILD.md).

## Reproduce

The wrapper repository carries the CMake project, `embind.cpp` and the
original build script. Check out `b5eb3b6` and run its `build.sh`:

```sh
git clone https://github.com/yume-chan/libde265.git
cd libde265
git checkout b5eb3b6
export PATH="/usr/lib/emscripten:$PATH"
bash build.sh          # output in build/wasm/
```

For reference, `build.sh` is equivalent to:

```sh
emcmake cmake -S . -B build \
  -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=OFF \
  -DENABLE_SDL=OFF \
  -DENABLE_DECODER=OFF \
  -DCMAKE_REQUIRED_DEFINITIONS=-D__x86_64 \
  -DCMAKE_REQUIRED_FLAGS="-msimd128" \
  -DCMAKE_CXX_FLAGS="-msimd128 -flto"
emmake make -C build -j"$(nproc)"

emcc -o build/wasm/libde265.mjs \
  -flto -O3 \
  -sSTACK_SIZE=128000 \
  -sALLOW_MEMORY_GROWTH \
  -sENVIRONMENT=worker \
  -sMODULARIZE \
  -sNO_DYNAMIC_EXECUTION \
  -sWASM_BIGINT \
  -sEVAL_CTORS=2 \
  -lembind -sEMBIND_AOT \
  -I. -Ibuild \
  embind.cpp build/libde265/libde265.a
```

Copy `build/wasm/libde265.mjs` and `build/wasm/libde265.wasm` here.
Emscripten version differences change the generated JS/binary; the vendored
files target the current toolchain (7.0.2 in this tree). The module is
`ENVIRONMENT=worker`, 8/10-bit I420 output; the JS facade converts 10-bit
to 8-bit.
