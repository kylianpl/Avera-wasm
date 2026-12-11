// packages/mp3-demux/src/frames.js — MPEG audio headers + Xing/Info.
// Supports Layer I/II/III, MPEG 1/2/2.5 (frames, durations, Xing offsets).
// Free-format (bitrate idx 0) rejected (sizes undetectable without a full scan).

// [mpeg1L1, mpeg1L2, mpeg1L3, mpeg2L1, mpeg2L2, mpeg2L3] (kbps, idx 1..14).
const BITRATES = [
  [32,64,96,128,160,192,224,256,288,320,352,384,416,448],
  [32,48,56,64,80,96,112,128,160,192,224,256,320,384],
  [32,40,48,56,64,80,96,112,128,160,192,224,256,320],
  [32,48,56,64,80,96,112,128,144,160,176,192,224,256],
  [8,16,24,32,40,48,56,64,80,96,112,128,144,160],
  [8,16,24,32,40,48,56,64,80,96,112,128,144,160],
];
const SAMPLERATES = [
  [44100, 48000, 32000], // MPEG1
  [22050, 24000, 16000], // MPEG2
  [11025, 12000, 8000],  // MPEG2.5
];

/**
 * Parse 4 header bytes at `pos`. Returns null if invalid.
 * { version:0|1|2 (2.5|reserved→null|2|1…), layer:1|2|3, bitrate, sampleRate,
 *   padding, channels, samplesPerFrame, frameLen, sideLen, mpeg1 }.
 * version: 0=MPEG2.5, 2=MPEG2, 3=MPEG1 (1=reserved → null).
 */
export function parseFrameHeader(buf, pos) {
  if (pos + 4 > buf.length) return null;
  const b0 = buf[pos], b1 = buf[pos + 1], b2 = buf[pos + 2], b3 = buf[pos + 3];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const verBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  if (verBits === 1 || layerBits === 0) return null;
  const protection = b1 & 0x01;
  const brIdx = (b2 >> 4) & 0x0f;
  const srIdx = (b2 >> 2) & 0x03;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const padding = (b2 >> 1) & 0x01;
  const mode = (b3 >> 6) & 0x03;
  const mpeg1 = verBits === 3;
  const layer = 4 - layerBits; // 1, 2 or 3
  const table = (mpeg1 ? 0 : 3) + (layer - 1);
  const bitrate = BITRATES[table][brIdx - 1] * 1000;
  const sampleRate = SAMPLERATES[mpeg1 ? 0 : verBits === 2 ? 1 : 2][srIdx];
  const channels = mode === 3 ? 1 : 2;
  const samplesPerFrame = layer === 1 ? 384 : layer === 2 ? 1152 : mpeg1 ? 1152 : 576;
  // len = spf/8 * bitrate/samplerate (+ padding slot; L1: 4-byte slots).
  const slot = layer === 1 ? 4 : 1;
  const frameLen = Math.floor((samplesPerFrame / 8) * (bitrate / sampleRate)) + padding * slot;
  if (frameLen < 21 || frameLen > 2881) return null; // guard (max L1 384k/32k)
  const sideLen = (mpeg1 ? (mode === 3 ? 17 : 32) : mode === 3 ? 9 : 17) + (protection ? 0 : 2);
  return {
    version: verBits, layer, mpeg1, bitrate, sampleRate, padding,
    channels, samplesPerFrame, frameLen, sideLen,
  };
}

/** Same family (version/layer/sr) — anti false-sync lookahead. */
export function sameStream(a, b) {
  return a && b && a.version === b.version && a.layer === b.layer &&
    a.sampleRate === b.sampleRate;
}

/**
 * Parse the Xing/Info in a complete frame (0-offset relative).
 * Returns { numFrames, numBytes, toc:Uint8Array(100)|null } or null.
 */
export function parseXing(frame) {
  if (!frame || frame.length < 4) return null;
  const h = parseFrameHeader(frame, 0);
  if (!h) return null;
  const base = 4 + h.sideLen; // header (+CRC) + side info
  if (base + 8 > frame.length) return null;
  const magic = String.fromCharCode(frame[base], frame[base + 1], frame[base + 2], frame[base + 3]);
  if (magic !== "Xing" && magic !== "Info") return null;
  let p = base + 4;
  const u32 = () => (frame[p] * 0x1000000) + ((frame[p + 1] << 16) | (frame[p + 2] << 8) | frame[p + 3]);
  const flags = u32(); p += 4;
  const out = { numFrames: 0, numBytes: 0, toc: null };
  if (flags & 0x01) { out.numFrames = u32(); p += 4; }
  if (flags & 0x02) { out.numBytes = u32(); p += 4; }
  if (flags & 0x04) {
    if (p + 100 > frame.length) return null;
    out.toc = Uint8Array.from(frame.subarray(p, p + 100));
    p += 100;
  }
  return out;
}

/**
 * LAME encoder tag in a frame (extension of Xing/Info).
 * Returns { delay, pad } (samples to remove at the start/end of the stream)
 * or null. Guards: Xing/Info magic at the side-info offset, "LAME" +
 * digitized version ("3.100", not 0x55 padding) at +120, delay/pad
 * ≤ 4096. Notably rejects the fake "LAME4.0UUU…" tag that ffmpeg writes
 * as ancillary data (no Xing magic around it).
 */
export function parseLameTag(frame) {
  if (!frame || frame.length < 4) return null;
  const h = parseFrameHeader(frame, 0);
  if (!h || h.layer !== 3) return null; // LAME = Layer III only
  const base = 4 + h.sideLen;
  if (base + 8 > frame.length) return null;
  const magic = String.fromCharCode(frame[base], frame[base + 1], frame[base + 2], frame[base + 3]);
  if (magic !== "Xing" && magic !== "Info") return null;
  // LAME extension at +120 (MPEG1); fallback: bounded scan (MPEG2/LSF short).
  let lm = -1;
  if (base + 120 + 24 <= frame.length &&
      frame[base + 120] === 0x4c && frame[base + 121] === 0x41 &&
      frame[base + 122] === 0x4d && frame[base + 123] === 0x45) {
    lm = base + 120;
  } else {
    const end = Math.min(frame.length - 24, base + 512);
    for (let i = base + 4; i <= end; i++) {
      if (frame[i] === 0x4c && frame[i + 1] === 0x41 && frame[i + 2] === 0x4d && frame[i + 3] === 0x45) {
        lm = i;
        break;
      }
    }
  }
  if (lm < 0 || lm + 24 > frame.length) return null;
  // Digitized "x.yy" version (rejects 0x55 padding/free text).
  const isDig = (c) => c >= 0x30 && c <= 0x39;
  if (!isDig(frame[lm + 4]) || frame[lm + 5] !== 0x2e || !isDig(frame[lm + 6])) return null;
  const delay = (frame[lm + 21] << 4) | (frame[lm + 22] >> 4);
  const pad = ((frame[lm + 22] & 0x0f) << 8) | frame[lm + 23];
  if (delay > 4096 || pad > 4096) return null;
  return { delay, pad };
}
/** ID3v2 tag size from 10 header bytes (synchsafe). -1 if not ID3. */
export function id3v2Size(head10) {
  if (head10.length < 10 || head10[0] !== 0x49 || head10[1] !== 0x44 || head10[2] !== 0x33) return -1;
  if (head10[3] > 4) return -1; // known v2.2/2.3/2.4 (major ≤ 4)
  let size = 0;
  for (let i = 6; i < 10; i++) {
    if (head10[i] & 0x80) return -1;
    size = (size << 7) | head10[i];
  }
  return { size: 10 + size, flags: head10[5], version: head10[3] };
}
