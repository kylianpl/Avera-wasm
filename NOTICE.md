# NOTICE — attribution

`packages/wc-bridge/src/bridge.js` réimplémente la SÉMANTIQUE des helpers
`LibAVJSWebCodecs` du projet libav.js (https://github.com/Yahweasel/libav.js,
licence ISC — voir `upstream-libavjs-bridge` étudié en référence, jamais copié
verbatime ni embarqué) :
- `videoStreamToConfig` / `packetToEncodedVideoChunk`
- `audioStreamToConfig` / `packetToEncodedAudioChunk`

Règles reprises à l'identique : description = extradata verbatim SSI
`extradata[0] !== 0`, `duration` toujours posée, pas de `hardwareAcceleration`,
hex minuscule, Opus sans description, ASC brut pour AAC, timestamps pts-only
µs arrondis. Déviations volontaires documentées dans le code (copie data au
lieu d'alias `.buffer`).

`packages/sw-decode/vendor/libde265/` embarque `@yume-chan/libde265`
(https://github.com/yume-chan/libde265, Simon Chan) : build WebAssembly de
libde265 (http://www.libde265.org/, Joachim Bauch et al.) — licence
**LGPL-3.0** (voir `vendor/libde265/README.md`). Utilisé comme décodeur
logiciel de secours HEVC/H.265 (Phase 4) quand WebCodecs n'accepte pas le
codec. Le wrapper `packages/sw-decode/src/index.js` est original (MIT/ISC du
repo) : chargement du module (via `instantiateWasm`, pas de XHR), découpage
NAL length-prefixed → Annex B, extraction VPS/SPS/PPS du hvcC, remappage des
images libde265 vers des frames I420 au format libav, et réordonnancement de
présentation (libde265 sort les B-frames en ordre de décodage).

`packages/sw-decode/vendor/eac3/` contient `eac3.mjs`, build WebAssembly
**decode-only** des décodeurs natifs `ac3` + `eac3` de FFmpeg 8.1.2
(`libavcodec` + `libavutil`, **LGPL-2.1-or-later** — source :
https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz, non modifiée).
Seule la *recette de compilation* (`--disable-everything` +
`--enable-decoder=ac3/eac3`, documentée dans `vendor/eac3/BUILD.md`)
s'inspire de celle publiée par mediabunny `@mediabunny/ac3` (MPL-2.0) —
aucun de leur code n'est repris (glue + framework refusés : couplage
trop lourd). Le pont C `bridge.c` et le wrapper `src/eac3.js` sont
originaux : `eac3_create/decode/flush/free`, sortie float entrelacée,
DRC désactivée (`drc_scale=0` : plein niveau, bit-exact après flush).
Utilisé comme décodeur logiciel de secours AC-3/E-AC-3 (WebCodecs ne les
expose pas) ; AC-3 inclus gratis (même famille de décodeurs).

`packages/sw-decode/vendor/mp4v/` contient `mp4v.mjs`, build WebAssembly
**decode-only** des décodeurs natifs `mpeg4` + `h263` + `msmpeg4v1/v2/v3` +
`mjpeg` de FFmpeg 8.1.2 (`libavcodec` + `libavutil`,
**LGPL-2.1-or-later** — source :
https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz, non modifiée).
Même recette que `vendor/eac3` (voir `vendor/mp4v/BUILD.md`) ; pont C
`bridge.c` original (slots, I420 dense, rééchantillonnage 422/444→420).
Utilisé comme décodeur logiciel de secours MPEG-4 ASP (XVID/DIVX),
H.263, DivX 3 et MJPEG — jamais exposés par WebCodecs.

`packages/sw-decode/vendor/mpeg2/` contient `mpeg2.mjs`, build WebAssembly
**decode-only** du décodeur natif `mpeg2video` de FFmpeg 8.1.2
(`libavcodec` + `libavutil`, **LGPL-2.1-or-later** — source :
https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz, non modifiée).
Même recette que `vendor/mp4v` (voir `vendor/mpeg2/BUILD.md`) ; pont C
`bridge.c` original (slots, I420 dense, 422→420). Utilisé comme décodeur
logiciel de secours MPEG-1/2 (DVD, TV, TS — jamais exposé par WebCodecs).

`packages/sw-decode/vendor/dca/` contient `dca.mjs`, build WebAssembly
**decode-only** du décodeur natif `dca` (DTS core) de FFmpeg 8.1.2
(`libavcodec` + `libavutil`, **LGPL-2.1-or-later** — source :
https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz, non modifiée).
Même recette que `vendor/eac3` (voir `vendor/dca/BUILD.md`) ; pont C
`bridge.c` original (slots, float entrelacé ; FLTP + S32P acceptés —
les extensions HD sortent en s32p 24 bits, converti). Utilisé comme
décodeur logiciel de secours DTS (WebCodecs ne l'expose pas).

`packages/sw-decode/vendor/truehd/` contient `truehd.mjs`, build
WebAssembly **decode-only** du décodeur natif `truehd` (MLP) de FFmpeg
8.1.2 (`libavcodec` + `libavutil`, **LGPL-2.1-or-later** — source :
https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz, non modifiée).
Même recette que `vendor/dca` (voir `vendor/truehd/BUILD.md`) ; pont C
`bridge.c` original (slots, float entrelacé ; FLTP + S32P + S32 packé
acceptés). Utilisé comme décodeur logiciel de secours TrueHD
(WebCodecs ne l'expose pas).

`app/flags/*.svg` sont issus de **flag-icons**
(https://github.com/lipis/flag-icons, licence MIT — Copyright (c) 2013
Panayiotis Lipiridis, voir `app/flags/LICENSE`). Utilisés uniquement comme
petits indicateurs de langue dans la liste des pistes ; aucune autre
dépendance au projet.

`packages/sw-decode/vendor/aacopus/` et `vendor/h264/` embarquent des builds
WebAssembly decode-only de FFmpeg 8.1.2 (`aac`/`opus` et `h264`,
`libavcodec` + `libavutil` + `libswresample`, licence **LGPL-2.1-or-later** ;
source <https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz>, non modifiée).
Les ponts C `bridge.c` sont originaux (ISC). Recettes exactes :
`vendor/aacopus/BUILD.md` et `vendor/h264/BUILD.md`.

`packages/sw-decode/vendor/bitmap/` est un build WebAssembly decode-only des
décodeurs de sous-titres bitmap FFmpeg `pgssub` (PGS) et `dvdsub` (VobSub)
(FFmpeg 8.1.2, **LGPL-2.1-or-later**, source non modifiée). Pont C original
(ISC) ; recette dans `vendor/bitmap/BUILD.md`.

`packages/sw-decode/vendor/libass/` est un build WebAssembly de libass 0.17.5
(**ISC**) avec FreeType (FTL/GPLv2), FriBidi 1.0.16 (LGPL-2.1+) et HarfBuzz
(MIT). Pont C original (ISC) ; recette dans `vendor/libass/BUILD.md`.
`app/fonts/LiberationSans-*.ttf` viennent de Liberation Fonts (licence SIL
Open Font License, voir `app/fonts/LICENSE`) et servent de police par défaut
au rendu ASS ; les polices embarquées du fichier restent prioritaires.

`tests/fixtures/mkv-ass-jp.mkv` contient un sous-ensemble de la police
IPAGothic (IPA Font License v1.0, voir
`tests/fixtures/LICENSE-IPAFont.txt`), utilisé pour tester le chargement des
polices ASS embarquées dans les attachments Matroska.

`packages/sub-decode/vendor/fflate.mjs` est fflate 0.8.2 (**MIT**,
https://github.com/101arrowz/fflate), utilisé pour l'inflate zlib synchrone
des événements ASS à haut débit (Bad Apple).
