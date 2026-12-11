// packages/sub-decode/src/ass-zlib.js — helpers for Matroska ASS payloads.
//
// Two real-world quirks handled here:
//  1. Matroska may store ASS events with a zlib ContentEncoding (0x78 ..);
//     the demuxer hands us the raw packet, so it must be inflated first.
//  2. Some "polyglot" ASS files (Bad Apple) embed a shell script and a giant
//     `audiov2:` base64 line in [Script Info]. libass does not need it, and a
//     multi-megabyte header is expensive to transfer and parse. We drop only
//     those non-ASS lines and keep every style/event intact.

import { unzlibSync } from "../vendor/fflate.mjs";

const AUDIOV2_PREFIX = "audiov2:";
// A legitimate ASS event can be long (vector drawings), but not this long;
// only the polyglot base64 payload exceeds it.
const MAX_ASS_LINE = 1024 * 1024;

/** Synchronous zlib inflate (fflate) for high-rate ASS event packets. */
export function inflateZlibSync(bytes) {
  if (!looksZlib(bytes)) return bytes;
  try {
    return unzlibSync(bytes);
  } catch {
    return bytes;
  }
}

/** True when the buffer starts with a zlib header (0x78 xx). */
export function looksZlib(bytes) {
  return !!bytes && bytes.length >= 3 && bytes[0] === 0x78;
}

/**
 * Inflate a zlib-compressed buffer when needed. Returns the original buffer
 * unchanged for plain text or on failure (with a warning).
 */
export async function inflateIfZlib(bytes) {
  if (!looksZlib(bytes)) return bytes;
  try {
    const stream = new Blob([bytes]).stream()
      .pipeThrough(new DecompressionStream("deflate"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (e) {
    console.warn("[sub] zlib inflate:", e?.message ?? e);
    return bytes;
  }
}

/**
 * Remove non-ASS polyglot lines from an ASS header without touching the rest.
 * A line is dropped when it starts with `audiov2:` (case-insensitive) or is
 * longer than MAX_ASS_LINE bytes (the base64 audio payload is one huge line).
 */
export function sanitizeAssHeader(bytes) {
  if (!bytes?.length) return bytes;
  const parts = [];
  let start = 0;
  for (let i = 0; i <= bytes.length; i++) {
    if (i !== bytes.length && bytes[i] !== 0x0a) continue;
    let lineEnd = i;
    if (lineEnd > start && bytes[lineEnd - 1] === 0x0d) lineEnd--;
    const len = lineEnd - start;
    let skip = len > MAX_ASS_LINE;
    if (!skip && len >= AUDIOV2_PREFIX.length) {
      skip = true;
      for (let k = 0; k < AUDIOV2_PREFIX.length; k++) {
        if ((bytes[start + k] | 0x20) !== AUDIOV2_PREFIX.charCodeAt(k)) {
          skip = false;
          break;
        }
      }
    }
    if (!skip) parts.push(bytes.subarray(start, i === bytes.length ? i : i + 1));
    start = i + 1;
  }
  if (!parts.length) return bytes;
  let total = 0;
  for (const p of parts) total += p.length;
  if (total >= bytes.length) return bytes;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
