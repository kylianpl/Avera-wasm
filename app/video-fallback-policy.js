// app/video-fallback-policy.js — decoder-stall policy (pure, unit-tested).
//
// 4K-class sources are not viable in the WASM software decoders: switching
// on a stall would turn a temporary freeze into permanent stutter. On a
// stall we reset the hardware decoder and keep it; only smaller sources may
// switch to WASM automatically. The user can always force software decoding
// explicitly (?fallback=1) or from the Decoder menu.

export const HEAVY_PIXEL_THRESHOLD = 3840 * 2160 * 0.9;

export function isHeavyVideoSource(width, height) {
  const w = Number(width);
  const h = Number(height);
  // Unknown dimensions are treated as heavy: do not risk a software switch.
  if (!(w > 0 && h > 0)) return true;
  return w * h >= HEAVY_PIXEL_THRESHOLD;
}

export function canAutoSoftwareFallback({ family, width, height }) {
  return (family === "h264" || family === "hevc") &&
    !isHeavyVideoSource(width, height);
}

export function stallWindowMs({ heavy, previousStalls }) {
  if (heavy) return previousStalls > 0 ? 8000 : 10000;
  return previousStalls > 0 ? 4000 : 6000;
}

// Packet-queue read-ahead target. 60 packets (~2 s of video) was too small
// for a remote read that stalls for seconds (Bad Apple), but a deep queue on
// a 4K source keeps the demux far ahead and starves the audio refill. Keep
// the larger target for normal sources and a shallow one for 4K-class.
export const PACKET_QUEUE_DEFAULT = 240;
export const PACKET_QUEUE_HEAVY = 60;

export function packetQueueTarget({ heavy }) {
  return heavy ? PACKET_QUEUE_HEAVY : PACKET_QUEUE_DEFAULT;
}
