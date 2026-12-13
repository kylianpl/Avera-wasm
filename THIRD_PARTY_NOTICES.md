# Third-party notices

AVera Player's own source is licensed under the MIT License (see
[`LICENSE`](./LICENSE)). The distributed `dist/` artifact also bundles the
components below. They keep their upstream licenses; the MIT license does
not replace them. Full license texts are in [`LICENSES/`](./LICENSES) and
next to the components.

## WebAssembly

| Component | Version | License | Location | Source |
|---|---|---|---|---|
| FFmpeg (`libavcodec`, `libavutil`, `libswresample`) | 8.1.2 | LGPL-2.1-or-later | `packages/sw-decode/vendor/{aacopus,bitmap,dca,eac3,h264,mp4v,mpeg2,truehd}/` | https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz |
| libde265 WebAssembly build (`@yume-chan/libde265`, single-thread + opt-in pthread) | 1.0.0 | LGPL-3.0 | `packages/sw-decode/vendor/{libde265,libde265-threaded}/` | https://github.com/yume-chan/libde265 |
| libass | 0.17.5 | ISC | `packages/sw-decode/vendor/libass/` | https://github.com/libass/libass |
| FreeType (Emscripten port) | — | FTL (or GPLv2) | linked into `libass.mjs` | https://freetype.org/ |
| FriBidi | 1.0.16 | LGPL-2.1-or-later | linked into `libass.mjs` | https://github.com/fribidi/fribidi |
| HarfBuzz (Emscripten port) | — | MIT | linked into `libass.mjs` | https://harfbuzz.github.io/ |

The FFmpeg and libde265 builds use unmodified upstream sources; FFmpeg is
configured without `--enable-gpl` and without `--enable-nonfree`. The C
bridges that expose them to JavaScript (`bridge.c`) are original work
under the ISC license. The exact build commands for every module are in
the adjacent `BUILD.md`, so recipients can rebuild or relink the LGPL
components from the upstream sources.

## JavaScript

| Component | Version | License | Location | Source |
|---|---|---|---|---|
| ringbuf.js | — | MPL-2.0 | `app/libs/ringbuf.js` | https://github.com/padenot/ringbuf.js |
| fflate | 0.8.2 | MIT | `packages/sub-decode/vendor/` | https://github.com/101arrowz/fflate |
| flag-icons | — | MIT | `app/flags/` | https://github.com/lipis/flag-icons |

## Fonts

| Component | License | Location | Source |
|---|---|---|---|
| Liberation Sans | SIL OFL 1.1 | `app/fonts/` | https://github.com/liberationfonts/liberation-fonts |

## Demo media

The public sample list (`app/samples/samples.json`) links to third-party
media hosted remotely. Each entry credits its author and license (CC BY 4.0
or CC BY-SA 4.0). These files are not part of the release artifact.

## License texts

- MIT: [`LICENSE`](./LICENSE)
- ISC: [`LICENSES/ISC.txt`](./LICENSES/ISC.txt)
- LGPL-2.1-or-later: [`LICENSES/LGPL-2.1-or-later.txt`](./LICENSES/LGPL-2.1-or-later.txt)
- LGPL-3.0-or-later: [`LICENSES/LGPL-3.0-or-later.txt`](./LICENSES/LGPL-3.0-or-later.txt)
- MPL-2.0: [`LICENSES/MPL-2.0.txt`](./LICENSES/MPL-2.0.txt)
- FreeType License: [`LICENSES/FTL.txt`](./LICENSES/FTL.txt)
- SIL OFL 1.1 (Liberation Sans): [`app/fonts/LICENSE`](./app/fonts/LICENSE)
- MIT (fflate): [`packages/sub-decode/vendor/LICENSE`](./packages/sub-decode/vendor/LICENSE)
- MIT (flag-icons): [`app/flags/LICENSE`](./app/flags/LICENSE)

If you redistribute a modified build, keep these notices and make the
corresponding source available under the same terms.
