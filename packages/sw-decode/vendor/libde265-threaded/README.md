# libde265 WebAssembly (pthread build)

Opt-in, pthread-enabled build of the same libde265 decoder as
`../libde265/`. It is selected by `?hevcThreads=1..4` when the page is
cross-origin isolated (`SharedArrayBuffer` available); otherwise the player
uses the single-thread build. See [`BUILD.md`](./BUILD.md) for the exact
build recipe, browser requirements, benchmark method/results and risks.

- Source: https://github.com/yume-chan/libde265 (`b5eb3b6`, libde265 1.0.16)
- License: LGPL-3.0 (decoder); wrapper MIT
- Workers: 4 (Emscripten `PTHREAD_POOL_SIZE=4`)
- Output verified pixel-identical to the single-thread build on 1080p
  8-bit and 4K 10-bit HEVC.
