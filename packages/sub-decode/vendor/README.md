# vendor/fflate

`fflate.mjs` is fflate 0.8.2 (**MIT**, https://github.com/101arrowz/fflate),
vendored unmodified. It provides `unzlibSync`, used to inflate high-rate
zlib-compressed ASS event packets synchronously (Bad Apple: ~300 events/s)
without creating a `DecompressionStream` per packet. See `LICENSE`.
