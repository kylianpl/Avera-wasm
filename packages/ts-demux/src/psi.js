// packages/ts-demux/src/psi.js — PSI tables (PAT/PMT) + stream mapping.
// Reassembled sections (pointer_field), CRC32 verified, descriptors
// read for private streams (0x06: AC3/EAC3/DTS/subtitles→ignored).
// Multi-program: 1st program with A/V (documented v1).

import { crc32 } from "./ts.js";

/** Assemble a section: payload (after pointer_field if PUSI).
 * state = { buf } persistent per PID. Returns the complete section
 * (without pointer) or null (incomplete). */
export function feedSection(state, payload, pusi) {
  if (pusi) {
    if (!payload.length) return null;
    const ptr = payload[0];
    if (ptr + 1 > payload.length) return null;
    state.buf = payload.subarray(ptr + 1);
  } else if (state.buf) {
    const nb = new Uint8Array(state.buf.length + payload.length);
    nb.set(state.buf);
    nb.set(payload, state.buf.length);
    state.buf = nb;
  } else {
    return null; // continuation without a start: ignore
  }
  if (state.buf.length < 3) return null;
  const len = ((state.buf[1] & 0x0f) << 8) | state.buf[2];
  if (state.buf.length < 3 + len) return null; // incomplete
  const sec = state.buf.subarray(0, 3 + len);
  state.buf = state.buf.length > 3 + len ? state.buf.subarray(3 + len) : null;
  if (!checkCrc(sec)) return null;
  return sec;
}

function checkCrc(sec) {
  if (sec.length < 4) return false;
  const got = ((sec[sec.length - 4] * 0x1000000) + ((sec[sec.length - 3] << 16) |
    (sec[sec.length - 2] << 8) | sec[sec.length - 1])) >>> 0;
  return crc32(sec, 0, sec.length - 4) === got;
}

/** PAT → [{ program, pmtPid }] (program 0 = network, excluded). */
export function parsePat(sec) {
  if (!sec || sec[0] !== 0x00) return [];
  const out = [];
  const end = sec.length - 4;
  for (let p = 8; p + 4 <= end; p += 4) {
    const program = (sec[p] << 8) | sec[p + 1];
    const pid = ((sec[p + 2] & 0x1f) << 8) | sec[p + 3];
    if (program !== 0) out.push({ program, pmtPid: pid });
  }
  return out;
}

// stream_type → { family, id } (null = ignored: subtitles/teletext/data).
function mapStreamType(t, descs) {
  switch (t) {
    case 0x02: return { family: "mpeg2video", id: 2 };
    case 0x1b: return { family: "h264", id: 27 };
    case 0x24: return { family: "hevc", id: 173 };
    case 0x03: return { family: "mp3", id: 86017 };
    case 0x04: return { family: "mp2", id: 86016 };
    case 0x0f: return { family: "aac", id: 86018 }; // ADTS (LATM 0x11 rejected v1)
    case 0x81: return { family: "ac3", id: 86019 };
    case 0x87: return { family: "eac3", id: 86055 };
    case 0x82: case 0x8a: return { family: "dts", id: 86056 };
    case 0x84: return { family: "eac3", id: 86055 }; // secondary E-AC-3 (Blu-ray/m2ts)
    case 0x06: {
      // Private: descriptors (tag, len, …).
      let p = 0;
      while (p + 2 <= descs.length) {
        const tag = descs[p], len = descs[p + 1];
        if (tag === 0x6a) return { family: "ac3", id: 86019 };
        if (tag === 0x7a) return { family: "eac3", id: 86055 };
        if (tag === 0x7b) return { family: "dts", id: 86056 };
        p += 2 + len;
      }
      // No descriptor (lax muxers, e.g. ffmpeg -mpegts_m2ts_mode 1
      // which puts AAC in bare 0x06): marked for sniffing (1st PES, cf. openTs).
      // With unrecognized descriptors (subtitles/teletext…): ignored.
      if (descs.length === 0) return { family: "unknown", id: 0, private: true };
      return null; // subtitles/LPCM/teletext… (v1)
    }
    default: return null; // 0x05, 0xEA (VC-1)…: ignored (v1)
  }
}

/** PMT → [{ type, pid, descs }] mapped to [{ family, id, pid }]. */
export function parsePmt(sec) {
  if (!sec || sec[0] !== 0x02) return [];
  const out = [];
  const pil = ((sec[10] & 0x0f) << 8) | sec[11];
  const end = sec.length - 4;
  let p = 12 + pil;
  while (p + 5 <= end) {
    const type = sec[p];
    const pid = ((sec[p + 1] & 0x1f) << 8) | sec[p + 2];
    const il = ((sec[p + 3] & 0x0f) << 8) | sec[p + 4];
    const descs = sec.subarray(p + 5, Math.min(p + 5 + il, end));
    const m = mapStreamType(type, descs);
    if (m) out.push({ ...m, pid, streamType: type });
    p += 5 + il;
  }
  return out;
}
