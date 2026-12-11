// packages/ts-demux/src/index.js — home-grown MPEG-TS demuxer (188/192 bytes).
// PAT/PMT (CRC32) → streams; PES reassembled by PID; PTS/DTS 90kHz.
// H264/HEVC Annex B video → avcc + in-band avcC/hvcC (SPS parsed: dims,
// profile/level), IDR/IRAP keys; MPEG-2 (sequence→key) and DTS (frames)
// passthrough (SW decode: step 6). Audio AAC-ADTS→RAW, AC3/EAC3/MP3
// split, cumulative pts intra-PES. Duration by PCR (fallback -1). Seek: estimated
// bitrate + resync + advance to the key (documented approximate, no index).
// v1 limits: LATM, LPCM-BD, VC-1, teletext/subtitles, multi-program
// (1st with A/V), scrambled (packets skipped), long sections >64KB.

import { sniffTs, detectStride, parseTsHeader, resyncTs, TS_LEN, M2TS_LEN } from "./ts.js";
import { feedSection, parsePat, parsePmt } from "./psi.js";
import { parsePesHeader, ns90k } from "./pes.js";
import { splitAnnexB, annexbToAvcc } from "../../mkv-demux/src/annexb.js";
import {
  detectH264Format, buildAvcC, findParamSets, nalsHaveIdr,
  splitMp3Chunk, parseAdtsHeader, splitAdtsChunk, sniffAudioChunk, AUDIO_IDS,
} from "../../avi-demux/src/codecs.js";
import { parseFrameHeader } from "../../mp3-demux/src/frames.js";
import { splitAc3Frames, ac3FrameSamples } from "../../sw-decode/src/ac3frames.js";
import { packetNals } from "../../sw-decode/src/index.js";

export { sniffTs };

const MAX_PACKETS_PER_READ = 400;
const WINDOW = 1048576;
const MAX_PSI_SCAN = 4 * 1048576;

/** MSB-first bit reader (SPS/HVC/MPEG2/DTS). */
function MSBR(buf, off = 0) {
  let byte = off, bits = 0, nbits = 0;
  return {
    u(n) {
      let v = 0;
      while (n > 0) {
        if (nbits === 0) {
          if (byte >= buf.length) throw new RangeError("bits exhausted");
          bits = buf[byte++];
          nbits = 8;
        }
        const take = Math.min(n, nbits);
        v = (v << take) | ((bits >> (nbits - take)) & ((1 << take) - 1));
        nbits -= take;
        n -= take;
      }
      return v >>> 0;
    },
    ue() {
      let z = 0;
      while (this.u(1) === 0) {
        z++;
        if (z > 31) throw new RangeError("ue oversized");
      }
      return ((1 << z) - 1) + (z ? this.u(z) : 0);
    },
    se() {
      const v = this.ue();
      return v & 1 ? (v + 1) >> 1 : -(v >> 1);
    },
  };
}

/** Remove emulation prevention (0x000003) → RBSP. */
function ebspToRbsp(nal) {
  const out = [];
  for (let i = 0; i < nal.length; i++) {
    if (i + 2 < nal.length && nal[i] === 0 && nal[i + 1] === 0 && nal[i + 2] === 3) {
      out.push(0, 0);
      i += 2;
    } else out.push(nal[i]);
  }
  return Uint8Array.from(out);
}

function skipScalingList(r, size) {
  let last = 8, next = 8;
  for (let j = 0; j < size; j++) {
    if (next) {
      const d = r.se();
      next = (last + d + 256) % 256;
    }
    last = next === 0 ? last : next;
  }
}

/** H264 SPS (raw NAL without header) → { width, height } or null. */
function parseSpsAvc(nal) {
  try {
    if (!nal || nal.length < 2) return null;
    const r = MSBR(ebspToRbsp(nal), 1); // skip the NAL header (0x67)
    const profile = r.u(8);
    r.u(8); r.u(8); // constraints + level
    r.ue(); // sps_id
    let chroma = 1;
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
      chroma = r.ue();
      if (chroma === 3) r.u(1);
      r.ue(); r.ue(); // bit depths
      r.u(1); // qpprime
      if (r.u(1)) {
        const n = chroma === 3 ? 12 : 8;
        for (let i = 0; i < n; i++) if (r.u(1)) skipScalingList(r, i < 6 ? 16 : 64);
      }
    }
    r.ue(); // log2_max_frame_num-4
    const poc = r.ue();
    if (poc === 0) r.ue();
    else if (poc === 1) {
      r.u(1); r.se(); r.se();
      const n = r.ue();
      for (let i = 0; i < n; i++) r.se();
    }
    r.ue(); r.u(1); // max_num_ref_frames + gaps
    const w = (r.ue() + 1) * 16, h = (r.ue() + 1) * 16;
    const frameOnly = r.u(1);
    if (!frameOnly) r.u(1);
    r.u(1); // direct_8x8
    let cropl = 0, cropr = 0, cropt = 0, cropb = 0;
    if (r.u(1)) {
      cropl = r.ue(); cropr = r.ue(); cropt = r.ue(); cropb = r.ue();
    }
    const subW = chroma === 1 || chroma === 2 ? 2 : 1;
    const subH = chroma === 1 ? 2 : 1;
    // Progressive fixtures (frame_mbs_only=1): direct crop.
    const hh = frameOnly ? h : h * 2;
    return {
      width: w - subW * (cropl + cropr),
      height: hh - subH * (cropt + cropb),
    };
  } catch {
    return null;
  }
}

/** HEVC SPS (raw NAL with 2-byte header) → { width, height, profile, level }. */
function parseSpsHevc(nal) {
  try {
    if (!nal || nal.length < 3) return null;
    const r = MSBR(ebspToRbsp(nal), 2); // skip the 2-byte NAL header
    r.u(4); // vps_id
    const maxSub = r.u(3);
    r.u(1); // temporal_nesting
    // profile_tier_level(1, maxSub)
    r.u(2); r.u(1);
    const profile = r.u(5);
    r.u(32); r.u(32); r.u(16); // compat + constraints
    const level = r.u(8);
    if (maxSub > 0) {
      let flags = 0;
      for (let i = 0; i < maxSub; i++) {
        if (r.u(1)) flags |= 1 << i; // sub_profile_present
        r.u(1); // sub_level_present
      }
      for (let i = 0; i < maxSub; i++) {
        if (flags & (1 << i)) {
          r.u(2); r.u(1); r.u(5); r.u(32); r.u(32); r.u(16); r.u(8);
        }
      }
    }
    r.ue(); // sps_id
    const chroma = r.ue();
    if (chroma === 3) r.u(1);
    const w = r.ue(), h = r.ue();
    let cropl = 0, cropr = 0, cropt = 0, cropb = 0;
    if (r.u(1)) {
      cropl = r.ue(); cropr = r.ue(); cropt = r.ue(); cropb = r.ue();
    }
    const subW = chroma === 1 || chroma === 2 ? 2 : 1;
    const subH = chroma === 1 ? 2 : 1;
    return {
      width: w - subW * (cropl + cropr),
      height: h - subH * (cropt + cropb),
      profile, level,
    };
  } catch {
    return null;
  }
}

/** Minimal hvcC from VPS/SPS/PPS (for HEVCSession + bridge). */
function buildHvcC(vps, sps, pps, profile, level) {
  const arrays = [];
  const push = (tag, nals) => {
    if (!nals.length) return;
    const h = [tag | 0x80, 0, nals.length];
    const body = [];
    for (const n of nals) {
      body.push((n.length >> 8) & 0xff, n.length & 0xff, ...n);
    }
    arrays.push([...h, ...body]);
  };
  push(0xa0, vps); push(0xa1, sps); push(0xa2, pps);
  const prof = profile || 1;
  const rec = [
    1, // version
    prof & 0x1f, // profile_space(0)+tier(0)+profile_idc
    prof <= 3 ? 0x60 : 0x00, // compatibility (Main/Main10/MainSP)
    0, 0, 0, // compatibility (continuation)
    0, 0, 0, 0, 0, 0, // constraints
    level || 120, // level_idc (default 4.0)
    0xf0, 0x00, // min_spatial_segmentation + reserved
    0xfc, // parallelismType
    0xfc, // chroma 4:2:0, 8-bit (defaults; the SW reads the NALs)
    0xf8, 0x00, 0x00, 0x00, // peak bitrate/volume (unknown)
    arrays.length,
  ];
  return Uint8Array.from([...rec, ...arrays.flat()]);
}

const MPEG2_FPS = [0, 23.976, 24, 25, 29.97, 30, 50, 59.94, 60];

/** MPEG-2 sequence (after 0x000001B3) → { width, height, fps } or null. */
function parseMpeg2SeqHead(b) {
  if (b.length < 7) return null;
  const w = (b[0] << 4) | (b[1] >> 4);
  const h = ((b[1] & 0x0f) << 8) | b[2];
  const fr = (b[3] >> 0) & 0x0f;
  if (!w || !h) return null;
  return { width: w, height: h, fps: MPEG2_FPS[fr] || 25 };
}

/** AC-3 header (sync 0x0B77) → { rate, channels } or null.
 * Bit-exact parse up to lfeon (conditional cmix/surmix/dsurmod). */
function parseAc3Head(b) {
  if (b.length < 7 || b[0] !== 0x0b || b[1] !== 0x77) return null;
  try {
    let byte = 4, bit = 0;
    const u = (n) => {
      let v = 0;
      while (n > 0) {
        if (byte >= b.length) throw new RangeError("short ac3");
        const avail = 8 - bit;
        const take = Math.min(n, avail);
        v = (v << take) | ((b[byte] >> (avail - take)) & ((1 << take) - 1));
        bit += take;
        n -= take;
        if (bit >= 8) { byte++; bit = 0; }
      }
      return v;
    };
    const fscod = u(2), frmsizecod = u(6);
    if (fscod === 3 || frmsizecod >= 38) return null;
    u(5); u(3); // bsid + bsmod
    const acmod = u(3);
    if ((acmod & 0x01) && acmod !== 0x01) u(2); // cmixlev
    if (acmod & 0x04) u(2); // surmixlev
    if (acmod === 0x02) u(2); // dsurmod
    const lfe = u(1);
    const rate = [48000, 44100, 32000][fscod];
    const chmap = [2, 1, 2, 3, 3, 4, 4, 5];
    return { rate, channels: chmap[acmod] + lfe };
  } catch {
    return null;
  }
}

/** E-AC-3 header (≥5 bytes) → { rate, channels } or null (exotic chanmap: default). */
function parseEac3Head(b) {
  if (b.length < 5 || b[0] !== 0x0b || b[1] !== 0x77) return null;
  const strmtyp = (b[2] >> 6) & 0x03;
  if (strmtyp === 3) return null;
  const fscod = (b[4] >> 6) & 0x03;
  if (fscod === 3) {
    if (b.length < 6) return null;
    const fscod2 = (b[5] >> 6) & 0x03;
    if (fscod2 === 3) return null;
    return { rate: [24000, 22050, 16000][fscod2], channels: 2 };
  }
  return { rate: [48000, 44100, 32000][fscod], channels: 2 };
}

/** 2-byte ASC from an ADTS header (LC profile forced like avi-demux). */
function ascFromAdtsHeader(b) {
  if (b.length < 4) return null;
  const freqIdx = (b[2] >> 2) & 0x0f;
  const chCfg = ((b[2] & 0x01) << 2) | ((b[3] >> 6) & 0x03);
  if (freqIdx >= 13) return null;
  return Uint8Array.from([(2 << 3) | (freqIdx >> 1), ((freqIdx & 1) << 7) | (chCfg << 3)]);
}

const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** DTS core frame (BE sync) → { len, samples, rate, channels } or null. */
function parseDtsCore(b) {
  if (b.length < 10) return null;
  const be = b[0] === 0x7f && b[1] === 0xfe && b[2] === 0x80 && b[3] === 0x01;
  const le14 = b[0] === 0xff && b[1] === 0x1f && b[2] === 0x00 && b[3] === 0xe8;
  const le16 = b[0] === 0xfe && b[1] === 0x7f && b[2] === 0x01 && b[3] === 0x80;
  if (!be && !le14 && !le16) return null;
  if (!be) return null; // LE/14-bit: rejected v1 (documented)
  const nblks = ((b[4] & 0x01) << 6) | ((b[5] >> 2) & 0x3f);
  const fsize = (((b[5] & 0x03) << 12) | (b[6] << 4) | (b[7] >> 4)) + 1;
  const amode = ((b[7] & 0x0f) << 2) | ((b[8] >> 6) & 0x03);
  const sfreq = (b[8] >> 2) & 0x0f;
  const rates = [0, 8000, 16000, 32000, 0, 0, 11025, 22050, 44100, 0, 0, 12000, 24000, 48000, 96000, 192000];
  const rate = rates[sfreq] || 48000;
  const chmap = [1, 2, 2, 2, 2, 3, 3, 4, 2, 3, 4, 5, 6, 6, 6, 7];
  const channels = (amode < 16 ? chmap[amode] : 2);
  if (fsize < 96 || fsize > 16384) return null;
  return { len: fsize, samples: (nblks + 1) * 32, rate, channels };
}

/** Split DTS (BE sync) into frames [{off,len,samples}]. */
function splitDtsFrames(data) {
  const out = [];
  let i = 0;
  while (i + 10 <= data.length) {
    if (!(data[i] === 0x7f && data[i + 1] === 0xfe && data[i + 2] === 0x80 && data[i + 3] === 0x01)) {
      i++;
      continue;
    }
    const f = parseDtsCore(data.subarray(i, Math.min(i + 16, data.length)));
    if (!f || i + f.len > data.length) break;
    out.push({ off: i, len: f.len, samples: f.samples });
    i += f.len;
  }
  return out;
}

/** Bounded scan (start): collect PAT then PMT. Returns the mapped streams.
 * source = adapted (baseOff applied by the caller). */
async function scanPsi(source, size, stride, skip) {
  const patState = { buf: null };
  let pat = [];
  const pmtStates = new Map();
  const pmts = new Map(); // pmtPid -> streams
  const want = size < BigInt(MAX_PSI_SCAN) ? size : BigInt(MAX_PSI_SCAN);
  let win = null;
  try {
    win = await source.read(0n, Number(want));
  } catch {
    throw new Error("unreadable TS (PSI)");
  }
  const pktLen = stride;
  let resyncs = 0;
  for (let o = 0; o + pktLen <= win.length; o += pktLen) {
    let h = parseTsHeader(win, o, skip);
    if (!h) {
      // Desync: bounded resync (max 8), then resume on the grid.
      if (++resyncs > 8) break;
      let found = -1;
      for (let k = o + 1; k + pktLen <= win.length && k < o + 2048; k++) {
        if (win[k + skip] === 0x47 && win[k + skip + pktLen] === 0x47) { found = k; break; }
      }
      if (found < 0) break;
      o = found - pktLen; // the loop's o += pktLen lands on found
      continue;
    }
    const end = Math.min(win.length, o + pktLen);
    if (h.tei || h.scrambled || h.payloadOff < 0 || h.payloadOff > end) continue;
    const payload = win.subarray(h.payloadOff, end);
    if (h.pid === 0) {
      const sec = feedSection(patState, payload, h.pusi);
      if (sec) pat = parsePat(sec);
    } else {
      const pm = [...pat].find((p) => p.pmtPid === h.pid);
      if (pm && !pmts.has(h.pid)) {
        if (!pmtStates.has(h.pid)) pmtStates.set(h.pid, { buf: null });
        const sec = feedSection(pmtStates.get(h.pid), payload, h.pusi);
        if (sec) {
          const streams = parsePmt(sec);
          if (streams.length) pmts.set(h.pid, streams);
        }
      }
    }
    if (pat.length && [...pmts.values()].some((s) => s.length)) break;
  }
  return { pat, pmts };
}

/** Sniff bare 0x06 private PIDs: 1st PES (bounded 1MB/6000 packets).
 * Returns Map pid -> audio family ("aac"/"mp3"/"ac3"/"eac3") or null. */
async function sniffPrivatePids(source, baseOff, size, stride, skip, pids) {
  const out = new Map();
  const asm = new Map(); // pid -> { parts }
  const end = baseOff + (size - baseOff < 1048576n ? size - baseOff : 1048576n);
  await walkTs(source, baseOff, end, stride, skip, 6000, (h, payload) => {
    if (!pids.includes(h.pid) || out.has(h.pid)) return;
    let cur = asm.get(h.pid);
    if (h.pusi) {
      const ph = parsePesHeader(payload);
      if (!ph) return;
      cur = { parts: [payload.subarray(ph.hdrLen)] };
      asm.set(h.pid, cur);
    } else if (cur) {
      cur.parts.push(payload);
    } else return;
    let len = 0;
    for (const c of cur.parts) len += c.length;
    if (len < 16) return;
    const b = new Uint8Array(Math.min(len, 64));
    let o = 0;
    for (const c of cur.parts) {
      const n = Math.min(c.length, b.length - o);
      b.set(c.subarray(0, n), o);
      o += n;
      if (o >= b.length) break;
    }
    const fam = sniffAudioChunk(b);
    if (fam && (AUDIO_IDS[fam] ?? 0)) {
      out.set(h.pid, fam);
      asm.delete(h.pid);
    } else if (len >= 4096) {
      out.set(h.pid, null); // seen enough: not audio
      asm.delete(h.pid);
    }
  });
  for (const pid of pids) if (!out.has(pid)) out.set(pid, null);
  return out;
}

function buildTrack(m, index) {  const isVideo = m.family === "h264" || m.family === "hevc" || m.family === "mpeg2video";
  return {
    index,
    number: BigInt(index + 1),
    kind: isVideo ? 1 : 2,
    codecId: m.family,
    family: m.family,
    ffCodecId: m.id,
    ffCodecType: isVideo ? 0 : 1,
    profile: -1, level: -1, audioProfile: -1,
    width: 0, height: 0, channels: 0, sampleRate: 0,
    codecPrivate: new Uint8Array(0),
    extradata: new Uint8Array(0),
    name: "",
    timescale: 90000,
    defaultDurationNs: 0n,
    _pid: m.pid,
    _streamType: m.streamType,
    _pes: null, // current PES assembler { buf[], pts, dts, gotHeader }
    _lastEnd: 0n, // end (ticks) of the last emitted packet (fallback without PTS)
    _prevV: null, // previous video packet (duration backfill)
    _fps: 0, // mpeg2video
  };
}

/** Read sequential TS packets from `pos` (stride), call `cb(h, payload).
 * Returns the new pos. Stops at `end` or after `maxPkts`. */
async function walkTs(source, pos, end, stride, skip, maxPkts, cb) {
  let p = BigInt(pos);
  const stop = BigInt(end);
  let n = 0;
  let buf = null, boff = 0n;
  const need = Math.min(Number(stop - p), WINDOW);
  try {
    buf = await source.read(p, need > 0 ? need : 0);
  } catch {
    return p;
  }
  boff = p;
  while (p + BigInt(stride) <= stop && n < maxPkts) {
    if (p < boff || p + BigInt(stride) > boff + BigInt(buf.length)) {
      const nn = Math.min(Number(stop - p), WINDOW);
      try {
        buf = await source.read(p, nn > 0 ? nn : 0);
      } catch {
        return p;
      }
      boff = p;
      if (!buf.length) return p;
    }
    const rel = Number(p - boff);
    const h = parseTsHeader(buf, rel, skip);
    if (!h) { p += 1n; continue; } // desync: advance by one byte (external resync if needed)
    if (!h.tei && !h.scrambled && h.payloadOff >= 0) {
      const pend = boff + BigInt(buf.length);
      const pktEnd = p + BigInt(stride);
      const from = h.payloadOff - rel >= 0 ? h.payloadOff : rel;
      const to = Number((pktEnd <= pend ? pktEnd : pend) - boff);
      if (to > from) cb(h, buf.subarray(from, to), p);
    }
    p += BigInt(stride);
    n++;
  }
  return p;
}

export async function openTs(source) {
  const size = BigInt(await source.getSize());
  if (size < 188n) throw new Error("file too small for TS");
  const head = await source.read(0n, 512);
  let det = detectStride(head);
  let pos = 0n;
  if (!det) {
    // Resync to the first plausible alignment (188 grid then m2ts 192+4).
    let at = await resyncTs(source, 0n, size < 1048576n ? size : 1048576n, TS_LEN, 0);
    if (at < 0n) at = await resyncTs(source, 0n, size < 1048576n ? size : 1048576n, M2TS_LEN, 4);
    if (at < 0n) throw new Error("TS sync not found");
    pos = at;
    const h2 = await source.read(pos, 512);
    det = detectStride(h2) ?? { stride: 188, skip: 0 };
  }
  const { stride, skip } = det;
  const { pat, pmts } = await scanPsi({ read: (o, l) => source.read(BigInt(pos) + BigInt(o), l) }, size - pos, stride, skip);
  if (!pat.length) throw new Error("PAT not found");
  // 1st program with at least one decodable video or audio stream.
  let mapped = [];
  for (const [, streams] of pmts) {
    if (streams.some((s) => s.family === "h264" || s.family === "hevc" || s.family === "mpeg2video") ||
        streams.some((s) => s.family === "aac" || s.family === "ac3" || s.family === "eac3" ||
          s.family === "mp3" || s.family === "mp2" || s.family === "dts")) {
      mapped = streams;
      break;
    }
  }
  if (!mapped.length) {
    // Fallback: all mapped streams of the 1st PMT (even without known video).
    const first = [...pmts.values()][0];
    if (!first?.length) throw new Error("no decodable A/V stream (empty/unknown PMT)");
    mapped = first;
  }
  // Bare 0x06 private PIDs (no descriptors, e.g. AAC in ffmpeg m2ts): sniff
  // the 1st PES (bounded 1MB). Non-audio → track discarded (subtitles…).
  if (mapped.some((m) => m.family === "unknown")) {
    const sniffed = await sniffPrivatePids(source, pos, size, stride, skip,
      mapped.filter((m) => m.family === "unknown").map((m) => m.pid));
    mapped = mapped.filter((m) => {
      if (m.family !== "unknown") return true;
      const fam = sniffed.get(m.pid);
      if (!fam || !(AUDIO_IDS[fam] ?? 0)) return false;
      m.family = fam;
      m.id = AUDIO_IDS[fam];
      return true;
    });
    if (!mapped.length) throw new Error("no decodable A/V stream (non-audio private PIDs)");
  }
  const tracks = mapped.map((m, i) => buildTrack(m, i));
  const session = {
    kind: "ts",
    tracks,
    durationNs: -1n,
    tsreadPos: pos,
    fileSize: size,
    ts: { stride, skip, baseOff: pos, t0: 0n, pcrRate: 0 },
  };
  // Codec init (SPS/ASC/headers on the first PES) + PCR/duration.
  await initCodecs(source, session);
  await initDuration(source, session);
  return session;
}

/** Assemble a complete PES for `track` from the packets (t._pes state).
 * Returns the PES { payload, pts, dts, rai } or null (in progress). The
 * random_access_indicator flag is accumulated over all packets of the PES. */
function feedPes(t, h, payload) {
  if (h.pusi) {
    // New PES: finish the previous one if it has content.
    const prev = t._pes && t._pes.parts.length ? finishPes(t) : null;
    const ph = parsePesHeader(payload);
    if (!ph) {
      t._pes = null;
      return prev;
    }
    t._pes = { parts: [payload.subarray(ph.hdrLen)], pts: ph.pts, dts: ph.dts, rai: h.rai };
    return prev;
  }
  if (!t._pes) return null; // continuation without a start: ignore
  t._pes.parts.push(payload);
  t._pes.rai = t._pes.rai || h.rai;
  return null;
}

function finishPes(t) {
  const p = t._pes;
  t._pes = null;
  if (!p || !p.parts.length) return null;
  let len = 0;
  for (const c of p.parts) len += c.length;
  const payload = new Uint8Array(len);
  let o = 0;
  for (const c of p.parts) { payload.set(c, o); o += c.length; }
  return { payload, pts: p.pts, dts: p.dts, rai: !!p.rai };
}

/** Codec init: scan the first PES (≤2MB) for SPS/ASC/headers. */
async function initCodecs(source, session) {
  const { stride, skip, baseOff } = session.ts;
  const size = session.fileSize;
  const acc = new Map(); // pid -> { parts, pts, dts, started }
  const end = baseOff + (size - baseOff < 2n * 1048576n ? size - baseOff : 2n * 1048576n);
  await walkTs({ read: (o, l) => source.read(o, l) }, baseOff, end, stride, skip, 20000, (h, payload) => {
    const t = session.tracks.find((x) => x._pid === h.pid);
    if (!t) return;
    const prev = feedPes(t, h, payload);
    const cands = [];
    if (prev) cands.push(prev);
    // (the current PES will be finalized at the next PUSI; for init we
    // force finalization at the end of the scan — see below)
    for (const pes of cands) initFromPes(session, t, pes);
  });
  // Finalize the PES in progress (1st video/audio PES is enough).
  for (const t of session.tracks) {
    const pes = finishPes(t);
    if (pes) initFromPes(session, t, pes);
    t._pes = null;
  }
  // t0 = min of the first PTS values (normalization, "starts at 0" parity).
  let t0 = null;
  for (const t of session.tracks) {
    if (t._firstPts != null && (t0 == null || t._firstPts < t0)) t0 = t._firstPts;
  }
  session.ts.t0 = t0 ?? 0n;
  // readPos = 1st media packet (fast re-scan: restart from the beginning).
  session.tsreadPos = baseOff;
  session.readPos = baseOff;
}

function initFromPes(session, t, pes) {
  if (t._firstPts == null && pes.pts != null) t._firstPts = pes.pts;
  const p = pes.payload;
  if (!p.length) return;
  if (t.family === "h264" && !t.extradata.length) {
    const nals = splitAnnexB(p);
    const { sps, pps } = findParamSets(nals);
    if (sps && pps) {
      t.codecPrivate = buildAvcC(sps, pps);
      t.extradata = t.codecPrivate;
      const pl = avcPl(t.codecPrivate);
      t.profile = pl.profile; t.level = pl.level;
      const dims = parseSpsAvc(sps);
      if (dims) { t.width = dims.width; t.height = dims.height; }
    }
  } else if (t.family === "hevc" && !t.extradata.length) {
    const nals = packetNals(p);
    const vps = nals.filter((n) => n.length && ((n[0] >> 1) & 0x3f) === 32);
    const sps = nals.filter((n) => n.length && ((n[0] >> 1) & 0x3f) === 33);
    const pps = nals.filter((n) => n.length && ((n[0] >> 1) & 0x3f) === 34);
    if (sps.length && pps.length) {
      let prof = 1, lev = 120, dims = null;
      const ps = parseSpsHevc(sps[0]);
      if (ps) {
        prof = ps.profile; lev = ps.level;
        dims = { width: ps.width, height: ps.height };
      }
      t.codecPrivate = buildHvcC(vps.slice(0, 1), sps.slice(0, 1), pps.slice(0, 1), prof, lev);
      t.extradata = t.codecPrivate;
      t.profile = prof; t.level = lev;
      if (dims) { t.width = dims.width; t.height = dims.height; }
    }
  } else if (t.family === "aac" && !t.extradata.length) {
    for (const f of splitAdtsChunk(p)) {
      const asc = ascFromAdtsHeader(p.subarray(f.off, f.off + f.len));
      if (asc) {
        t.codecPrivate = asc;
        t.extradata = asc;
        t.audioProfile = 1;
        t.channels = aacChannels(p, f.off);
        t.sampleRate = aacRate(p, f.off);
        break;
      }
    }
  } else if ((t.family === "ac3" || t.family === "eac3") && !t.sampleRate) {
    const frames = splitAc3Frames(p);
    if (frames.length) {
      const info = t.family === "ac3" ? parseAc3Head(frames[0]) : parseEac3Head(frames[0]);
      if (info) { t.sampleRate = info.rate; t.channels = info.channels; }
    }
  } else if ((t.family === "mp3" || t.family === "mp2") && !t.sampleRate) {
    const h0 = parseFrameHeader(p, 0);
    if (h0) {
      t.sampleRate = h0.sampleRate; t.channels = h0.channels;
      // ffmpeg signals MP1/MP2 as stream_type 0x03: decide on the real layer.
      const fam = h0.layer === 3 ? "mp3" : "mp2";
      t.family = fam; t.codecId = fam;
      t.ffCodecId = fam === "mp3" ? 86017 : 86016;
    }
  } else if (t.family === "mpeg2video" && !t.width) {
    const sq = findStartCode(p, 0xb3);
    if (sq >= 0) {
      const info = parseMpeg2SeqHead(p.subarray(sq + 4, sq + 11));
      if (info) {
        t.width = info.width; t.height = info.height;
        t._fps = info.fps;
      }
    }
  } else if (t.family === "dts" && !t.sampleRate) {
    const frames = splitDtsFrames(p);
    if (frames.length) {
      const info = parseDtsCore(p.subarray(frames[0].off, frames[0].off + 16));
      if (info) { t.sampleRate = info.rate; t.channels = info.channels; }
    }
  }
  if (t.ffCodecType === 1 && !t.timescale) t.timescale = 90000;
  if (t.sampleRate) t.timescale = t.sampleRate;
}

function avcPl(avcC) {
  if (!avcC || avcC.length < 4 || avcC[0] !== 1) return { profile: -1, level: -1 };
  return { profile: avcC[1] | ((avcC[2] & 0x40) ? 0x100 : 0), level: avcC[3] };
}

function aacChannels(p, off) {
  return ((p[off + 2] & 0x01) << 2) | ((p[off + 3] >> 6) & 0x03);
}

function aacRate(p, off) {
  return ADTS_RATES[(p[off + 2] >> 2) & 0x0f] ?? 0;
}

/** Find an MPEG start code (0x000001 + id). */
function findStartCode(b, id) {
  for (let i = 0; i + 3 < b.length; i++) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1 && b[i + 3] === id) return i;
  }
  return -1;
}

/** Duration by PCR (head + tail, bounded). Fallback -1 (unknown). */
async function initDuration(source, session) {
  const { stride, skip, baseOff } = session.ts;
  const size = session.fileSize;
  const first = await findPcr(source, baseOff, baseOff + 2n * 1048576n, stride, skip);
  const tailStart = size > 4n * 1048576n ? size - 4n * 1048576n : baseOff;
  const last = await findLastPcr(source, tailStart, size, baseOff, stride, skip);
  if (first != null && last != null && last >= first) {
    session.durationNs = ((last - first) * 1000000000n) / 27000000n;
  } else {
    session.durationNs = -1n;
  }
}

async function findPcr(source, from, end, stride, skip) {
  let found = null;
  await walkTs(source, from, end, stride, skip, 20000, (h) => {
    if (found == null && h.hasPcr) found = h.pcr27;
  });
  return found;
}
/** Last PCR in [from, end) (exact grid baseOff + k*stride). */
async function findLastPcr(source, from, end, baseOff, stride, skip) {
  const stop = BigInt(from);
  let off = BigInt(end);
  while (off > stop) {
    const fromW = off - 65536n > stop ? off - 65536n : stop;
    let win = null;
    try {
      win = await source.read(fromW, Number(off - fromW));
    } catch {
      return null;
    }
    if (!win.length) return null;
    // First aligned offset in the window.
    let rel = Number((fromW - BigInt(baseOff)) % BigInt(stride));
    if (rel < 0) rel += stride;
    if (rel !== 0) rel = stride - rel;
    let last = null;
    for (; rel + stride <= win.length; rel += stride) {
      const h = parseTsHeader(win, rel, skip);
      if (h && !h.tei && !h.scrambled && h.hasPcr) last = h.pcr27;
    }
    if (last != null) return last; // closest to `end`
    if (fromW === stop) return null;
    off = fromW + BigInt(stride);
  }
  return null;
}

/** Split an Annex B video payload into AUs (on AUD if ≥2, otherwise whole).
 * family separates AUD types (H264: type 9 on 1 byte; HEVC: type 35 on 2 bytes):
 * a cross test splits H264 SEI (0x46>>1&0x3f==35) in two. */
function splitAus(payload, family) {
  const cuts = [0];
  for (let i = 0; i + 3 < payload.length; i++) {
    const sc4 = payload[i] === 0 && payload[i + 1] === 0 &&
      payload[i + 2] === 0 && payload[i + 3] === 1;
    const sc3 = !sc4 && payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 1;
    if (!sc4 && !sc3) continue;
    if (i === 0) { if (sc4) i++; continue; }
    const o = sc4 ? i + 4 : i + 3;
    if (family === "hevc") {
      if (o + 1 < payload.length && (((payload[o] << 8) | payload[o + 1]) >> 1 & 0x3f) === 35) {
        cuts.push(i);
      }
    } else {
      if ((payload[o] & 0x1f) === 9) cuts.push(i);
    }
    if (sc4) i++; // overlap: the 3-byte pattern at i+1 is not a real code
  }
  if (cuts.length < 2) return [payload];
  const out = [];
  for (let k = 0; k < cuts.length; k++) {
    out.push(payload.subarray(cuts[k], k + 1 < cuts.length ? cuts[k + 1] : payload.length));
  }
  return out;
}

/** Emit the packets of a finished PES. Returns the number emitted. */
function emitPes(t, pes, t0, byIdx) {
  const p = pes.payload;
  if (!p.length) return 0;
  const base = pes.pts != null ? pes.pts : pes.dts;
  const start90 = base != null ? base - t0 : t._lastEnd;
  let n = 0;
  const push = (pts90, dts90, dur90, bytes, key) => {
    const pts = Math.max(0, ns90k(pts90));
    const dts = Math.max(0, ns90k(dts90));
    const pkt = {
      pts, dts, size: bytes.length, data: bytes,
      time_base_num: 1, time_base_den: 1000000000,
      duration: Math.max(0, ns90k(dur90)), key: !!key,
    };
    (byIdx[t.index] = byIdx[t.index] ?? []).push(pkt);
    if (t.ffCodecType === 0) {
      // Video duration backfill (monotonic dts in decode order).
      if (t._prevV) t._prevV.pkt.duration = Math.max(0, dts - t._prevV.dts);
      t._prevV = { pkt, dts };
    } else {
      t._lastEnd = dts90 + dur90;
    }
    n++;
  };
  if (t.family === "h264") {
    const aus = splitAus(p, "h264");
    aus.forEach((au, i) => {
      const avcc = annexbToAvcc(au);
      push(start90, pes.dts != null ? pes.dts - t0 : start90, 0n, avcc,
        nalsHaveIdr(splitAnnexB(au)) || (i === 0 && pes.rai));
    });
  } else if (t.family === "hevc") {
    const aus = splitAus(p, "hevc");
    aus.forEach((au, i) => {
      const nals = packetNals(au);
      let key = i === 0 && !!pes.rai;
      for (const nn of nals) {
        if (nn.length) {
          const ty = (nn[0] >> 1) & 0x3f;
          if (ty >= 16 && ty <= 23) { key = true; break; } // IRAP (BLA/WLP/CRA)
        }
      }
      push(start90, pes.dts != null ? pes.dts - t0 : start90, 0n, Uint8Array.from(au), key);
    });
  } else if (t.family === "mpeg2video") {
    // 1 packet/picture (0x00000100 start codes), key = sequence present.
    // The 1st piece starts at 0 (not at the 1st 0x100): it carries the
    // preceding headers (sequence/GOP) — without the sequence header the
    // SW decoder rejects the packet ("Invalid frame dimensions", seen in test).
    let pics = [];
    for (let i = 0; i + 3 < p.length; i++) {
      if (p[i] === 0 && p[i + 1] === 0 && p[i + 2] === 1 && p[i + 3] === 0x00) pics.push(i);
    }
    if (!pics.length) pics = [0];
    else if (pics[0] !== 0) pics[0] = 0; // absorbed headers (sequence/GOP)
    const dur90 = t._fps > 0 ? BigInt(Math.round(90000 / t._fps)) : 3600n;
    pics.forEach((st0, i) => {
      const end = i + 1 < pics.length ? pics[i + 1] : p.length;
      const pic = p.subarray(st0, end);
      let key = i === 0 && !!pes.rai;
      for (let k = 0; k + 3 < pic.length; k++) {
        if (pic[k] === 0 && pic[k + 1] === 0 && pic[k + 2] === 1 && pic[k + 3] === 0xb3) {
          key = true;
          break;
        }
      }
      push(start90, pes.dts != null ? pes.dts - t0 : start90, dur90, Uint8Array.from(pic), key);
    });
  } else if (t.family === "aac") {
    let acc = 0n;
    for (const f of splitAdtsChunk(p)) {
      const raw = Uint8Array.from(p.subarray(f.off + f.hdr, f.off + f.len));
      const d = (BigInt(f.samples) * 90000n) / BigInt(t.sampleRate || 48000);
      push(start90 + acc, start90 + acc, d, raw, true);
      acc += d;
    }
    if (!acc) t._lastEnd = start90;
    else t._lastEnd = start90 + acc;
  } else if (t.family === "ac3" || t.family === "eac3") {
    let acc = 0n;
    for (const f of splitAc3Frames(p)) {
      const n = ac3FrameSamples(f) || (t.family === "ac3" ? 1536 : 0);
      if (!n) continue;
      const d = (BigInt(n) * 90000n) / BigInt(t.sampleRate || 48000);
      // Copy: each packet must OWN its buffer (inter-worker
      // transfer: a shared buffer duplicates the transfer list and
      // postMessage throws away the batch — same bug as AVI, cf. tests).
      push(start90 + acc, start90 + acc, d, Uint8Array.from(f), true);
      acc += d;
    }
    if (acc) t._lastEnd = start90 + acc;
  } else if (t.family === "mp3" || t.family === "mp2") {
    let acc = 0n;
    for (const f of splitMp3Chunk(p)) {
      const raw = Uint8Array.from(p.subarray(f.off, f.off + f.len));
      const d = (BigInt(f.spf) * 90000n) / BigInt(t.sampleRate || 48000);
      push(start90 + acc, start90 + acc, d, raw, true);
      acc += d;
    }
    if (acc) t._lastEnd = start90 + acc;
  } else if (t.family === "dts") {
    let acc = 0n;
    for (const f of splitDtsFrames(p)) {
      const raw = Uint8Array.from(p.subarray(f.off, f.off + f.len));
      const info = parseDtsCore(p.subarray(f.off, Math.min(f.off + 16, p.length)));
      const sr = t.sampleRate || info?.rate || 48000;
      const d = (BigInt(f.samples) * 90000n) / BigInt(sr);
      push(start90 + acc, start90 + acc, d, raw, true);
      acc += d;
    }
    if (acc) t._lastEnd = start90 + acc;
  }
  return n;
}

/** Bounded read → { res:0|-11, eof, byIdx }. */
export async function readTs(session, lib, name, opts = {}) {
  const source = { read: (o, l) => lib.read(name, o, l) };
  const limit = BigInt(opts.limit ?? 524288);
  const byIdx = {};
  const { stride, skip, t0 } = session.ts;
  const size = session.fileSize ?? session.size;
  const setPos = (p) => { session.tsreadPos = p; session.readPos = p; };
  const pidMap = new Map(session.tracks.map((t) => [t._pid, t]));
  let spent = 0n;
  let pos = session.tsreadPos ?? session.readPos;
  for (let guard = 0; guard < MAX_PACKETS_PER_READ; guard++) {
    if (pos + BigInt(stride) > size) break;
    const want = size - pos > BigInt(WINDOW) ? WINDOW : Number(size - pos);
    let win = null;
    try {
      win = await source.read(pos, want);
    } catch {
      return { res: -11, eof: false, byIdx };
    }
    if (!win.length) break;
    let rel = 0;
    while (rel + stride <= win.length) {
      const h = parseTsHeader(win, rel, skip);
      if (!h) {
        // Local desync: bounded resync then resume.
        const at = await resyncTs(source, pos + BigInt(rel), size, stride, skip).catch(() => -1n);
        if (at < 0n) { pos = size; break; }
        pos = at;
        break;
      }
      pos += BigInt(stride);
      if (h.tei || h.scrambled || h.payloadOff < 0) { rel += stride; continue; }
      const from = h.payloadOff;
      const to = Math.min(win.length, rel + stride);
      if (to > from) {
        const t = pidMap.get(h.pid);
        if (t) {
          const done = feedPes(t, h, win.subarray(from, to));
          if (done) emitPes(t, done, t0, byIdx);
        }
      }
      rel += stride;
      spent += BigInt(stride);
      if (spent >= limit) {
        setPos(pos);
        return { res: 0, eof: false, byIdx };
      }
    }
    // Window exhausted: pos already advanced by the loop.
    setPos(pos);
    if (pos + BigInt(stride) > size || win.length < want) break;
  }
  // End of file: flush the PES in progress then EOF.
  for (const t of session.tracks) {
    const done = finishPes(t);
    if (done) emitPes(t, done, session.ts.t0, byIdx);
    t._prevV = null;
  }
  setPos(size);
  return { res: 0, eof: true, byIdx };
}

/** Seek: fraction → resync → advance to the video key (approximate, no index).
 * Unknown duration → restart at 0 (documented). */
export async function seekTs(session, lib, name, targetNs) {
  const source = { read: (o, l) => lib.read(name, o, l) };
  const { stride, skip, baseOff, t0 } = session.ts;
  const size = session.fileSize ?? session.size;
  const dur = session.durationNs;
  const setPos = (p) => { session.tsreadPos = p; session.readPos = p; };
  for (const t of session.tracks) {
    t._pes = null;
    t._prevV = null;
  }
  if (!(dur > 0n)) {
    setPos(baseOff);
    session.eof = false;
    return;
  }
  let frac = Number((BigInt(targetNs < 0n ? 0n : targetNs) * 1000n) / dur) / 1000;
  if (!Number.isFinite(frac) || frac < 0) frac = 0;
  if (frac > 1) frac = 1;
  const est = baseOff + BigInt(Math.floor(Number(size - baseOff) * frac));
  // Backtrack 2MB: the estimate may land INSIDE the target key PES (the
  // walk only tests a PES when the next PUSI arrives — starting
  // intra-PES would miss it, until EOF if it was the last key).
  const BACKTRACK = 2n * 1048576n;
  const estFrom = est - BACKTRACK > baseOff ? est - BACKTRACK : baseOff;
  const at = await resyncTs(source, estFrom, size, stride, skip).catch(() => -1n);
  let pos = at >= 0n ? at : baseOff;
  // Advance (≤8MB) to the 1st video key with PTS ≥ target (audio follows).
  const tgt90 = (BigInt(targetNs < 0n ? 0n : targetNs) * 90000n) / 1000000000n + t0;
  const vt = session.tracks.find((t) => t.ffCodecType === 0);
  const pidMap = new Map(session.tracks.map((t) => [t._pid, t]));
  const asm = new Map(); // pid -> { parts, pts, dts, rai }
  let foundAt = -1n;
  let firstAudioAt = -1n;
  const maxWalk = 8 * 1048576;
  let walked = 0n;
  const end = size;
  while (pos + BigInt(stride) <= end && walked < BigInt(maxWalk)) {
    const want = end - pos > BigInt(WINDOW) ? WINDOW : Number(end - pos);
    let win = null;
    try {
      win = await source.read(pos, want);
    } catch {
      break;
    }
    if (!win.length) break;
    let rel = 0;
    while (rel + stride <= win.length) {
      const h = parseTsHeader(win, rel, skip);
      if (!h) {
        // Unreadable packet: bounded resync (anti infinite loop: rel=0
        // would not advance pos).
        const rat = await resyncTs(source, pos + BigInt(rel) + 1n, end, stride, skip).catch(() => -1n);
        if (rat < 0n) break;
        rel = Number(rat - pos);
        if (rel + stride > win.length) { pos = rat; break; }
        continue;
      }
      const absP = pos + BigInt(rel);
      rel += stride;
      walked += BigInt(stride);
      if (h.tei || h.scrambled || h.payloadOff < 0) continue;
      const t = pidMap.get(h.pid);
      if (!t) continue;
      const to = Math.min(win.length, rel);
      const from = h.payloadOff;
      if (to <= from) continue;
      const payload = win.subarray(from, to);
      let cur = asm.get(h.pid);
      if (h.pusi) {
        // Finish the previous one.
        if (cur && cur.parts.length && t.ffCodecType === 0 && vt && t === vt) {
          const pes = assemble(cur);
          if (pes && pes.pts != null && pes.pts >= tgt90 && pesHasKey(t, pes)) {
            foundAt = cur.startPos;
            break;
          }
        }
        const ph = parsePesHeader(payload);
        cur = { parts: ph ? [payload.subarray(ph.hdrLen)] : [], pts: ph?.pts ?? null, dts: ph?.dts ?? null, startPos: absP, rai: h.rai };
        asm.set(h.pid, cur);
      } else if (cur) {
        cur.parts.push(payload);
      }
      if (t.ffCodecType === 1 && firstAudioAt < 0n && cur?.pts != null && cur.pts >= tgt90) {
        firstAudioAt = cur.startPos;
      }
      if (foundAt >= 0n) break;
    }
    pos += BigInt(rel);
    if (foundAt >= 0n) break;
    if (rel === 0) break; // no packet consumed: anti infinite loop
  }
  // Position: video at the key (or estimate), audio at the 1st PES ≥ key.
  setPos(foundAt >= 0n ? foundAt : pos);
  void firstAudioAt;
  for (const t of session.tracks) {
    t._pes = null;
    t._prevV = null;
  }
  session.eof = false;
}

function assemble(cur) {
  if (!cur.parts.length) return null;
  let len = 0;
  for (const c of cur.parts) len += c.length;
  const payload = new Uint8Array(len);
  let o = 0;
  for (const c of cur.parts) { payload.set(c, o); o += c.length; }
  return { payload, pts: cur.pts, dts: cur.dts, rai: cur.rai };
}

/** Does the video PES contain a key (IDR/IRAP/sequence)? */
function pesHasKey(t, pes) {
  const p = pes.payload;
  if (!p.length) return false;
  if (t.family === "h264") return nalsHaveIdr(splitAnnexB(p)) || !!pes.rai;
  if (t.family === "hevc") {
    for (const n of packetNals(p)) {
      if (n.length) {
        const ty = (n[0] >> 1) & 0x3f;
        if (ty >= 16 && ty <= 23) return true;
      }
    }
    return !!pes.rai;
  }
  if (t.family === "mpeg2video") {
    if (pes.rai) return true;
    for (let i = 0; i + 3 < p.length; i++) {
      if (p[i] === 0 && p[i + 1] === 0 && p[i + 2] === 1 && p[i + 3] === 0xb3) return true;
    }
  }
  return false;
}
