// packages/avi-demux/src/index.js — home-grown AVI/RIFF demuxer (v1: single RIFF).
// hdrl (avih + strl/strh/strf/strd/strn), movi (recursive descent incl. 'rec '),
// idx1 (verified offsets: base tested movi-payload/movi-list/file).
// Without idx1: sequential movi walk (read OK, degraded seek → restart at 0).
// OpenDML multi-segment (AVIX): explicitly rejected (v1).
// Video: H264 Annex B → avcc (avcC built from in-band SPS/PPS; strd
// avcC accepted), other fourcc verbatim, pts=dts=ordinal (no ctts in AVI
// → no presentable B-frames: fixtures encoded -bf 0).
// Audio: MP3 split into frames, (E)AC-3 verbatim, PCM verbatim, AAC/ADTS
// split; exact cumulative pts (sample counters, no estimation).
// Timestamps in ns, timebase 1/1e9 (demux-compat contract).

import { LR, chunkHeader, chunkEnd } from "./riff.js";
import { parseAvih, parseStrl } from "./hdrl.js";
import {
  T_VIDEO, T_AUDIO, mapVideoCodec, mapAudioTag, AUDIO_IDS,
  detectH264Format, buildAvcC, findParamSets, nalsHaveIdr,
  splitMp3Chunk, splitAdtsChunk, parseAdtsHeader, sniffAudioChunk,
} from "./codecs.js";
import { splitAnnexB, annexbToAvcc } from "../../mkv-demux/src/annexb.js";
import { splitAc3Frames, ac3FrameSamples } from "../../sw-decode/src/ac3frames.js";
import { parseFrameHeader, parseXing, parseLameTag } from "../../mp3-demux/src/frames.js";

const MAX_TOP_CHUNKS = 4096;
const MAX_MOVI_CHUNKS = 2000000;
const MAX_PACKETS_PER_READ = 400;

export function sniffAvi(head) {
  return head && head.length >= 12 &&
    head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 && // 'RIFF'
    head[8] === 0x41 && head[9] === 0x56 && head[10] === 0x49 && head[11] === 0x20; // 'AVI '
}

const nsTicks = (ticks, num, den) => Number((BigInt(ticks) * 1000000000n * BigInt(num)) / BigInt(den));
// Samples (ticks @sr) → ns.
const nsSamp = (samp, sr) => Number((BigInt(samp) * 1000000000n) / BigInt(sr));

function avcProfileLevel(avcC) {
  if (!avcC || avcC.length < 4 || avcC[0] !== 1) return { profile: -1, level: -1 };
  return { profile: avcC[1] | ((avcC[2] & 0x40) ? 0x100 : 0), level: avcC[3] };
}
function aacProfile(asc) {
  if (!asc || !asc.length) return -1;
  const aot = asc[0] >> 3;
  if (aot === 2) return 1;
  if (aot === 5) return 4;
  if (aot === 29) return 28;
  return aot;
}
// ffmpeg encoder-delay filler at the start of AVI audio ("Lavc63.1.101…":
// chunk 'dc 00 "Lavc…"', not a decodable frame). Present in AAC-in-AVI and
// sometimes elsewhere: 0 samples, to be skipped (like chunks without sync).
function isLavcFiller(data) {
  const n = Math.min(data.length, 32);
  for (let i = 0; i + 4 <= n; i++) {
    if (data[i] === 0x4c && data[i + 1] === 0x61 && data[i + 2] === 0x76 && data[i + 3] === 0x63) {
      return true; // "Lavc"
    }
  }
  return false;
}
// Minimal LC ASC from an ADTS header (LC profile only).
function ascFromAdts(data) {
  for (let i = 0; i + 7 <= data.length; i++) {
    if (data[i] !== 0xff || (data[i + 1] & 0xf0) !== 0xf0) continue;
    const profile = ((data[i + 2] >> 6) & 0x03) + 1;
    if (profile !== 2) return null; // synthesis only supports LC
    const freqIdx = (data[i + 2] >> 2) & 0x0f;
    const chCfg = ((data[i + 2] & 0x01) << 2) | ((data[i + 3] >> 6) & 0x03);
    return new Uint8Array([(2 << 3) | (freqIdx >> 1), ((freqIdx & 1) << 7) | (chCfg << 3)]);
  }
  return null;
}

function streamIdxFromId(id, nStreams) {
  const a = id[0], b = id[1];
  let n;
  if (a >= "0" && a <= "9" && b >= "0" && b <= "9") n = (a.charCodeAt(0) - 48) * 10 + (b.charCodeAt(0) - 48);
  else n = parseInt(id.slice(0, 2), 16);
  if (!Number.isFinite(n) || n < 0 || n >= nStreams) return -1;
  return n;
}

export async function openAvi(source) {
  const size = BigInt(await source.getSize());
  if (size < 12n) throw new Error("file too small for AVI");
  const head = await source.read(0n, 12);
  if (!sniffAvi(head)) throw new Error("not a RIFF AVI");
  // Top-level: hdrl, movi, idx1 (+ JUNK/INFO skipped). OpenDML/AVIX:
  // chained RIFF segments, each with its own LIST movi (+ its own idx1).
  let off = 12n;
  let hdrl = null;
  const segments = []; // { movi, idx1 }
  for (let g = 0; g < MAX_TOP_CHUNKS && off + 8n <= size; g++) {
    const hb = await source.read(off, 16);
    if (hb.length < 12) break;
    const h = chunkHeader(hb, 0);
    if (h.id === "LIST") {
      if (h.listType === "hdrl") {
        if (h.size > 16 * 1048576) throw new Error("hdrl oversized");
        const payload = await source.read(off + 12n, Number(BigInt(h.size) - 4n));
        hdrl = { payload, off };
      } else if (h.listType === "movi") {
        segments.push({
          movi: { listOff: off, payloadOff: off + 12n, size: BigInt(h.size) - 4n },
          idx1: null,
        });
      }
      // INFO/other LIST: skipped.
    } else if (h.id === "RIFF") {
      // OpenDML segment: the type follows the header (AVIX expected). We
      // DESCEND into it (no chunkEnd: that skipped the children).
      const sub = hb.length >= 12
        ? String.fromCharCode(hb[8], hb[9], hb[10], hb[11]) : "";
      if (sub !== "AVIX") throw new Error(`unexpected RIFF (${sub || "?"}): OpenDML requires AVIX`);
      off += 12n;
      continue;
    } else if (h.id === "idx1") {
      const e = { off: off + 8n, size: BigInt(h.size) };
      // Attached to the last segment without idx1 (in practice: the one
      // before), otherwise to the last one (files with grouped indexes).
      let seg = null;
      for (let i = segments.length - 1; i >= 0; i--) {
        if (!segments[i].idx1) { seg = segments[i]; break; }
      }
      const tgt = seg ?? segments[segments.length - 1];
      if (tgt) tgt.idx1 = e; // orphan idx1 (before any movi): ignored
    }
    const nx = chunkEnd(off, { hdr: h.hdr, size: BigInt(h.size) });
    if (nx <= off) break;
    off = nx;
  }
  if (!hdrl) throw new Error("hdrl not found");
  if (!segments.length) throw new Error("movi not found");
  // hdrl → avih + streams.
  const { avih, streams: rawStreams } = parseHdrl(hdrl.payload);
  const tracks = [];
  for (let i = 0; i < rawStreams.length; i++) {
    const s = rawStreams[i];
    if (s.fccType !== "vids" && s.fccType !== "auds") continue; // AVI subtitles: ignored (v1)
    if (!s.strf) continue;
    tracks.push(buildTrack(s, i));
  }
  if (!tracks.length) throw new Error("no A/V track");
  // Chunks: idx1 verified per segment, otherwise movi walk of the segment.
  // (OpenDML: idx1 offsets are relative to their segment's movi;
  // applyIdx1 re-verifies each entry in place.)
  let hasIndex = false;
  const applied = new Set();
  for (const seg of segments) {
    if (seg.idx1) {
      try {
        if (await applyIdx1(source, seg.idx1, seg.movi, tracks)) {
          hasIndex = true;
          applied.add(seg);
        }
      } catch {}
    }
  }
  // Fallback: walk segments without a valid index (all if none).
  for (const seg of segments) {
    if (!applied.has(seg)) await walkMovi(source, seg.movi, size, tracks);
  }
  for (const t of tracks) {
    t.chunks.sort((a, b) => (a.off < b.off ? -1 : 1));
    t.cursor = 0;
  }
  if (!tracks.some((t) => t.chunks.length)) throw new Error("no A/V chunk");
  // H264: format + avcC (keyframe probing).
  for (const t of tracks) {
    if (t.family === "h264") await initH264(source, t);
  }
  // Audio without a family (0xFFFE/unknown tag): sniff the 1st chunk.
  // + avih fallback for video timing if strh is silent.
  for (const t of tracks) {
    if (t.ffCodecType === T_VIDEO && t.frameDurNs <= 0n && avih?.usPerFrame > 0) {
      t.frameDurNs = BigInt(avih.usPerFrame) * 1000n;
    }
    if (t.ffCodecType === T_AUDIO && t.family === "unknown" && t.chunks.length) {
      await sniffAudioTrack(source, t);
    }
    if (t.ffCodecType === T_AUDIO && t.family === "aac" && t.chunks.length) {
      await initAacMode(source, t);
    }
    if (t.ffCodecType === T_AUDIO && t.family === "mp3" && t.chunks.length) {
      await initMp3Gapless(source, t);
    }
  }
  // Duration: video (exact ordinal), otherwise -1 (audio-only: strh unreliable).
  let durationNs = -1n;
  const vt = tracks.find((t) => t.ffCodecType === T_VIDEO);
  if (vt && vt.frameDurNs > 0n) {
    durationNs = BigInt(vt.chunks.length) * vt.frameDurNs;
  }
  let readPos = size;
  for (const t of tracks) {
    if (t.chunks.length && t.chunks[0].off < readPos) readPos = t.chunks[0].off;
  }
  return {
    kind: "avi",
    tracks,
    durationNs,
    avireadPos: readPos,
    fileSize: size,
    avi: { hasIndex },
  };
}

function parseHdrl(payload) {
  let avih = null;
  const streams = [];
  let p = 0;
  while (p + 8 <= payload.length) {
    const h = chunkHeader(payload, p);
    const ds = p + h.hdr, de = Math.min(payload.length, p + h.hdr + h.size);
    if (!h.isList && h.id === "avih") {
      avih = parseAvih(payload, ds, de);
    } else if (h.isList && h.listType === "strl") {
      streams.push(parseStrl(payload, ds, de));
    }
    const nx = Number(chunkEnd(BigInt(p), h));
    if (nx <= p) break;
    p = nx;
  }
  return { avih, streams };
}

function buildTrack(s, index) {
  const t = {
    index,
    number: BigInt(index),
    kind: s.fccType === "vids" ? 1 : 2,
    codecId: "",
    family: "unknown",
    ffCodecId: 0,
    ffCodecType: s.fccType === "vids" ? T_VIDEO : T_AUDIO,
    profile: -1, level: -1, audioProfile: -1,
    width: 0, height: 0, channels: 0, sampleRate: 0,
    codecPrivate: new Uint8Array(0),
    extradata: new Uint8Array(0),
    name: s.name || "",
    timescale: 1,
    defaultDurationNs: 0n,
    chunks: [], // {off,size,key}
    cursor: 0,
    cum: [0n], // audio: starting sample of chunk i (BigInt)
    _aacAdts: false, // AAC: true if ADTS chunks (headers to strip), otherwise RAW
    _lameDelay: 0, _lamePad: 0, // MP3 gapless (samples; cum[0] = −delay)
    _lastAudioOrd: -1, // last non-empty ordinal (LAME padding trim)
    h264: null,
    bitsPerSample: 0,
    isFloat: false,
    frameDurNs: 0n,
    _strh: s,
  };
  if (s.fccType === "vids") {
    const fourcc = s.strf.compression || s.handler;
    t.codecId = fourcc;
    const m = mapVideoCodec(fourcc);
    t.family = m.family;
    t.ffCodecId = m.id;
    t.width = Math.abs(s.strf.width || 0);
    t.height = Math.abs(s.strf.height || 0);
    // Timing: strh rate/scale, otherwise avih (handled by the caller if needed).
    if (s.rate > 0 && s.scale > 0) {
      t.timescale = s.rate / gcd(s.rate, s.scale);
      t._tickScale = s.scale / gcd(s.rate, s.scale);
      t.frameDurNs = (1000000000n * BigInt(s.scale)) / BigInt(s.rate);
    }
    if (t.family === "h264") {
      t.h264 = { format: null, avcC: null };
      const strd = s.strd;
      if (strd && strd.length > 7 && strd[0] === 1) {
        // avcC provided (rare in AVI): kept if packets are length-prefixed
        // (initH264 decides by detecting on the 1st chunk).
        t.h264.avcC = Uint8Array.from(strd);
      }
    }
  } else {
    const tag = s.strf.tag;
    t.codecId = `tag0x${tag.toString(16).padStart(4, "0")}`;
    const m = mapAudioTag(tag);
    t.family = m.family;
    t.ffCodecId = m.id;
    t.channels = s.strf.channels || 0;
    t.sampleRate = s.strf.sampleRate || 0;
    t.timescale = t.sampleRate || 1;
    t.bitsPerSample = s.strf.bitsPerSample || 0;
    t.isFloat = tag === 0x0003;
    if (s.strf.ext && s.strf.ext.length) {
      t.codecPrivate = Uint8Array.from(s.strf.ext);
      t.extradata = t.codecPrivate;
    }
    if (t.family === "aac") {
      // strf ext: cbSize counts 2 bytes (WAVEFORMATEX) — the ASC follows. Some
      // muxers add padding there: we keep only the ASC (2-byte LC).
      let asc = t.extradata.length >= 2 ? t.extradata.subarray(0, 2) : t.extradata;
      if (asc.length < 2 || (asc[0] >> 3) > 5) asc = new Uint8Array(0);
      if (asc.length) {
        t.codecPrivate = Uint8Array.from(asc);
        t.extradata = t.codecPrivate;
        t.audioProfile = aacProfile(asc);
      } else {
        t.codecPrivate = new Uint8Array(0);
        t.extradata = t.codecPrivate;
      }
    }
  }
  return t;
}

function gcd(a, b) {
  a = Math.abs(a); b = Math.abs(b);
  while (b) { const x = a % b; a = b; b = x; }
  return a || 1;
}

/** idx1 → chunk lists (verified offsets). Returns true if the index is usable. */
async function applyIdx1(source, idx1, movi, tracks) {
  source._size = BigInt(await source.getSize());
  if (idx1.size > 256n * 1048576n || idx1.size < 16n) return false;
  const buf = await source.read(idx1.off, Number(idx1.size));
  if (buf.length < 16) return false;
  const n = Math.floor(buf.length / 16);
  // Offset bases: count hits for each base over ALL of idx1
  // (each entry verified: id+size in place + valid next chunk) and
  // keep the BEST one. Verifying an entry alone is ambiguous
  // (a bad offset often lands on a plausible fake header).
  // Bases: 'movi'-type (listOff+8 — offsets relative to the 'movi' fourcc, the
  // verified ffmpeg case: idx1.off + listOff+8 lands on the id + exact size),
  // 'movi'-payload (listOff+12), list, absolute file positions.
  const bases = [movi.listOff + 8n, movi.payloadOff, movi.listOff, 0n];
  // Pass 1: score each base. STRICT criterion: the header in place
  // (chunk id + exact size) AND the next chunk (valid stream id
  // + bounded size). Empty chunks (sz 0) are ignored in the score (their
  // "next" is ambiguous: off+8 with no payload).
  const scores = [0, 0, 0, 0];
  const checkEntry = async (i, b) => {
    const o = i * 16;
    const off = (buf[o + 8] | (buf[o + 9] << 8) | (buf[o + 10] << 16)) + buf[o + 11] * 0x1000000;
    const sz = (buf[o + 12] | (buf[o + 13] << 8) | (buf[o + 14] << 16)) + buf[o + 15] * 0x1000000;
    if (sz === 0) return null; // empty: does not vote
    const cand = b + BigInt(off);
    if (cand + 16n > source._size) return false;
    const hb = await source.read(cand, 16).catch(() => null);
    if (!hb || hb.length < 16) return false;
    if (hb[0] !== buf[o] || hb[1] !== buf[o + 1] || hb[2] !== buf[o + 2] || hb[3] !== buf[o + 3]) return false;
    const s2 = (hb[4] | (hb[5] << 8) | (hb[6] << 16)) + hb[7] * 0x1000000;
    if (s2 !== sz) return false;
    const nb = await source.read(cand + 8n + BigInt(sz) + BigInt(sz & 1), 8).catch(() => null);
    if (!nb || nb.length < 8) return false;
    const nid = String.fromCharCode(nb[0], nb[1], nb[2], nb[3]);
    if (streamIdxFromId(nid, tracks.length) < 0) return false;
    const ns = (nb[4] | (nb[5] << 8) | (nb[6] << 16)) + nb[7] * 0x1000000;
    return ns <= 256 * 1048576;
  };
  // Sample (all if the index is small, otherwise ~64 spread entries).
  const sampleIdx = [];
  if (n <= 256) {
    for (let i = 0; i < n; i++) sampleIdx.push(i);
  } else {
    for (let k = 0; k < 64; k++) sampleIdx.push(Math.floor((k * (n - 1)) / 63));
  }
  for (let bi = 0; bi < bases.length; bi++) {
    for (const i of sampleIdx) {
      try {
        const r = await checkEntry(i, bases[bi]);
        if (r) scores[bi]++;
      } catch {}
    }
  }
  let best = 0;
  for (let bi = 1; bi < bases.length; bi++) {
    if (scores[bi] > scores[best]) best = bi;
  }
  if (!scores[best]) return false;
  // Pass 2: apply the winning base. Each non-empty entry is
  // verified individually (id+size in place): if it fails with the
  // winning base, try the other bases (mixed files / idx1 with
  // heterogeneous bases). Empty ones are kept for the ordinal (presentation
  // tick, cf. ffprobe) but will emit no packet.
  const per = tracks.map(() => []);
  const verifyAt = async (cand, o, sz) => {
    const hb = await source.read(cand, 8).catch(() => null);
    if (!hb || hb.length < 8) return false;
    if (hb[0] !== buf[o] || hb[1] !== buf[o + 1] || hb[2] !== buf[o + 2] || hb[3] !== buf[o + 3]) return false;
    const s2 = (hb[4] | (hb[5] << 8) | (hb[6] << 16)) + hb[7] * 0x1000000;
    return s2 === sz;
  };
  for (let i = 0; i < n; i++) {
    const o = i * 16;
    const id = String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
    const flags = (buf[o + 4] | (buf[o + 5] << 8) | (buf[o + 6] << 16)) + buf[o + 7] * 0x1000000;
    const off = (buf[o + 8] | (buf[o + 9] << 8) | (buf[o + 10] << 16)) + buf[o + 11] * 0x1000000;
    const sz = (buf[o + 12] | (buf[o + 13] << 8) | (buf[o + 14] << 16)) + buf[o + 15] * 0x1000000;
    const si = streamIdxFromId(id, tracks.length);
    if (si < 0) continue;
    let abs = null;
    if (sz === 0) {
      abs = bases[best] + BigInt(off); // empty: no payload to verify
    } else {
      for (let k = 0; k < bases.length; k++) {
        const bi = (best + k) % bases.length; // winning one first
        const cand = bases[bi] + BigInt(off);
        try {
          if (await verifyAt(cand, o, sz)) { abs = cand; break; }
        } catch {}
      }
    }
    if (abs === null) continue;
    per[si].push({ off: abs + 8n, size: sz, key: !!(flags & 0x10), id });
  }
  if (!per.some((a) => a.length)) return false;
  // Append (no assignment): OpenDML chains several idx1/segments.
  for (let i = 0; i < tracks.length; i++) tracks[i].chunks.push(...per[i]);
  return true;
}

/** Sequential movi walk (without idx1): recursive descent ('rec ' included). */
async function walkMovi(source, movi, fileSize, tracks) {
  const end = movi.payloadOff + movi.size;
  const stack = [{ off: movi.payloadOff, end: end > fileSize ? fileSize : end }];
  let guard = 0;
  const push = (off, size, id) => {
    const si = streamIdxFromId(id, tracks.length);
    if (si < 0) return;
    const suf = id.slice(2);
    if (suf !== "dc" && suf !== "db" && suf !== "wb") return; // 'tx'/others: skipped (v1)
    tracks[si].chunks.push({ off: off + 8n, size, key: false, id }); // empty ones included (ordinal)
  };
  while (stack.length && guard++ < MAX_MOVI_CHUNKS) {
    const { off, end: e } = stack.pop();
    if (off + 8n >= e) continue;
    const hb = await source.read(off, 12).catch(() => null);
    if (!hb || hb.length < 8) continue;
    const h = chunkHeader(hb, 0);
    if (h.isList) {
      // Descend (whatever the type: 'rec ' or other).
      const inner = off + 12n, iend = off + 12n + BigInt(h.size) - 4n;
      // Process sequentially: push the rest, descend first.
      stack.push({ off: off + 12n + BigInt(h.size) - 4n + BigInt((h.size - 4) & 1), end: e });
      stack.push({ off: inner, end: iend > e ? e : iend });
      void inner;
      continue;
    }
    const full = chunkEnd(off, { hdr: 8, size: BigInt(h.size) });
    push(off, h.size, h.id);
    const nx = full > e ? e : full;
    if (nx > off) stack.push({ off: nx, end: e });
  }
}

/** H264: detect the format + build avcC (in-band SPS/PPS). */
async function initH264(source, t) {
  const strdAvcC = t.h264.avcC; // possible provided avcC (rare in AVI)
  const keyChunks = t.chunks.filter((c) => c.key);
  const cands = (keyChunks.length ? keyChunks : t.chunks).slice(0, 10);
  for (const c of cands) {
    let data;
    try {
      data = await source.read(c.off, Math.min(c.size, 1048576));
    } catch {
      continue;
    }
    if (!data.length) continue;
    const det = detectH264Format(data) ?? "annexb";
    t.h264.format = det;
    if (det === "annexb") {
      t.h264.avcC = null; // a strd-avcC would be inconsistent with Annex B packets
      const { sps, pps } = findParamSets(splitAnnexB(data));
      if (sps && pps) {
        t.h264.avcC = buildAvcC(sps, pps);
        break;
      }
    } else {
      t.h264.avcC = strdAvcC; // avcc: only a strd can provide the avcC
      break;
    }
  }
  if (!t.h264.format) t.h264.format = "annexb";
  if (t.h264.avcC) {
    t.codecPrivate = Uint8Array.from(t.h264.avcC);
    t.extradata = t.codecPrivate;
    const pl = avcProfileLevel(t.codecPrivate);
    t.profile = pl.profile;
    t.level = pl.level;
  }
}

/** Sniff the 1st audio chunk (0xFFFE/unknown tags) + AAC ASC fallback. */
async function sniffAudioTrack(source, t) {
  const c = t.chunks[0];
  let data;
  try {
    data = await source.read(c.off, Math.min(c.size, 8192));
  } catch {
    return;
  }
  if (!data.length) return;
  const fam = sniffAudioChunk(data);
  if (!fam) return;
  t.family = fam;
  t.ffCodecId = AUDIO_IDS[fam] ?? 0;
  t.codecId = fam;
  if (fam === "aac" && !t.extradata.length) {
    const asc = ascFromAdts(data);
    if (asc) {
      t.codecPrivate = asc;
      t.extradata = asc;
      t.audioProfile = aacProfile(asc);
    }
  }
  if (fam === "aac") t._aacAdts = true; // sniffed by ADTS sync → ADTS mode
}

/** Gapless MP3-in-AVI: scan the first chunks + the last one looking
 * for the LAME tag (Xing/Info). ffmpeg's fake "LAME4.0UUU" tag
 * (ancillary, without the Xing magic) is rejected by parseLameTag. */
async function initMp3Gapless(source, t) {
  const ords = [];
  for (let i = 0; i < t.chunks.length && ords.length < 4; i++) {
    if (t.chunks[i].size > 0) ords.push(i);
  }
  for (let i = t.chunks.length - 1; i >= 0; i--) {
    if (t.chunks[i].size > 0) {
      t._lastAudioOrd = i;
      if (!ords.includes(i)) ords.push(i);
      break;
    }
  }
  for (const i of ords) {
    const c = t.chunks[i];
    let data;
    try {
      data = await source.read(c.off, Math.min(c.size, 8192));
    } catch {
      continue;
    }
    if (!data.length || !parseFrameHeader(data, 0)) continue;
    const h = parseFrameHeader(data, 0);
    const lame = parseLameTag(data.subarray(0, Math.min(h.frameLen, data.length)));
    if (lame && (lame.delay > 0 || lame.pad > 0)) {
      t._lameDelay = lame.delay;
      t._lamePad = lame.pad;
      t.cum = [BigInt(-lame.delay)];
      return;
    }
  }
}
/** AAC-in-AVI: ffmpeg multiplexes RAW frames (1 chunk = 1 frame of 1024
 * samples, ASC in strf), not ADTS. Some muxers write
 * ADTS: we decide by testing sync on the first non-empty chunks
 * (the leading "Lavc" filler must not vote: sync at 0 required). */
async function initAacMode(source, t) {
  let checked = 0;
  for (const c of t.chunks) {
    if (!c.size || checked >= 4) break;
    let data;
    try {
      data = await source.read(c.off, Math.min(c.size, 16));
    } catch {
      break;
    }
    if (!data.length) continue;
    checked++;
    if (parseAdtsHeader(data, 0)) {
      t._aacAdts = true;
      return;
    }
  }
  t._aacAdts = false;
}

/** Samples of a decoded audio chunk (without emitting). `ord` = chunk
 * ordinal (trims LAME padding on the last one, as at emission). */
function countChunkSamples(t, data, ord = t.cursor) {
  switch (t.family) {
    case "mp3": {
      let n = 0;
      // Xing/Info: metadata skipped (cf. emission); LAME padding
      // trims the duration of the last real frame.
      const frames = splitMp3Chunk(data).filter(
        (f) => !parseXing(data.subarray(f.off, f.off + f.len)));
      const last = t._lamePad > 0 && ord === t._lastAudioOrd;
      frames.forEach((f, i) => {
        n += last && i === frames.length - 1 ? Math.max(1, f.spf - t._lamePad) : f.spf;
      });
      return n;
    }
    case "ac3":
    case "eac3": {
      let n = 0;
      for (const f of splitAc3Frames(data)) n += ac3FrameSamples(f);
      return n;
    }
    case "pcm": {
      const align = t._strh.sampleSize > 0 ? t._strh.sampleSize
        : t.channels * (t.bitsPerSample || 16) / 8;
      if (!(align > 0)) return 0;
      return Math.floor(data.length / align);
    }
    case "aac": {
      if (t._aacAdts) {
        let n = 0;
        for (const f of splitAdtsChunk(data)) n += f.samples;
        return n;
      }
      // RAW (ffmpeg case): 1 chunk = 1 frame = 1024 samples, except filler.
      if (isLavcFiller(data)) return 0;
      return data.length ? 1024 : 0;
    }
    default:
      return 0;
  }
}

/** Extend cum[] (cumulative samples per chunk) until it covers `unit`.
 * cum[i] = starting sample of chunk i; cum[0] = 0 (−delay in
 * gapless LAME). Emission (packetsForChunk) sets cum[cursor+1] on each
 * sequential pass so the bases always exist. Only a seek can skip over
 * unmeasured chunks: extendCum then measures them by re-reading
 * their data (1MiB cache: bounded and lazy). */
async function extendCum(lib, name, t, unit) {
  for (;;) {
    const i = t.cum.length - 1; // chunk to measure
    if (i >= t.chunks.length) break;
    if (t.cum[i] >= unit && i > 0) break;
    const c = t.chunks[i];
    let data;
    try {
      data = await lib.read(name, c.off, c.size);
    } catch {
      break;
    }
    if (!data || data.length < c.size) break;
    t.cum[i + 1] = t.cum[i] + BigInt(countChunkSamples(t, data, i));
    if (t.cum[i + 1] >= unit) break;
  }
}

/** Bounded read → { res:0|-11, eof, byIdx }. Merged by file offset. */
export async function readAvi(session, lib, name, opts = {}) {
  const limit = BigInt(opts.limit ?? 524288);
  const byIdx = {};
  const tracks = session.avi.tracks;
  let spent = 0n;
  for (let guard = 0; guard < MAX_PACKETS_PER_READ; guard++) {
    let bi = -1, boff = null;
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      if (t.cursor >= t.chunks.length) continue;
      const o = t.chunks[t.cursor].off;
      if (bi < 0 || o < boff) { bi = i; boff = o; }
    }
    if (bi < 0) {
      session.readPos = session.size;
      return { res: 0, eof: true, byIdx };
    }
    const t = tracks[bi];
    const c = t.chunks[t.cursor];
    if (c.size === 0) {
      // Empty chunk (padding): consumes the ordinal, emits nothing.
      // cum[cursor+1] is set by packetsForChunk after emission; here
      // no packet comes out, so propagate the base (consistent dense index).
      // NOTE: NEVER put continue BEFORE checking that the
      // loop progresses (see guard below).
      if (t.ffCodecType === T_AUDIO && t.cum[t.cursor + 1] === undefined) {
        t.cum[t.cursor + 1] = t.cum[t.cursor] ?? 0n;
      }
      t.cursor++;
      session.readPos = c.off;
      continue;
    }
    let data;
    try {
      data = await lib.read(name, c.off, c.size);
    } catch {
      return { res: -11, eof: false, byIdx };
    }
    if (!data || data.length < c.size) {
      t.cursor++; // unreadable chunk: skip (no infinite loop)
      continue;
    }
    const pkts = packetsForChunk(t, c, data, session.avi.hasIndex);
    for (const p of pkts) {
      (byIdx[t.index] = byIdx[t.index] ?? []).push(p);
    }
    t.cursor++;
    spent += BigInt(data.length);
    session.readPos = c.off + BigInt(data.length);
    if (spent >= limit) return { res: 0, eof: false, byIdx };
  }
  return { res: 0, eof: false, byIdx };
}

function packetsForChunk(t, c, data, hasIndex) {
  if (t.ffCodecType === T_VIDEO) {
    const ord = t.cursor; // file ordinal (empty ones included: ffprobe parity)
    const pts = t.frameDurNs > 0n ? Number(BigInt(ord) * t.frameDurNs) : 0;
    let payload = data;
    let key = c.key;
    if (t.family === "h264" && t.h264) {
      if ((t.h264.format ?? "annexb") === "annexb") {
        const nals = splitAnnexB(data);
        payload = annexbToAvcc(data);
        if (!hasIndex) key = nalsHaveIdr(nals);
      } else if (!hasIndex) {
        key = keyIsIdrAvcc(data);
      }
    }
    const dur = t.frameDurNs > 0n ? Number(t.frameDurNs) : 0;
    return [{
      pts, dts: pts, size: payload.length, data: payload,
      time_base_num: 1, time_base_den: 1000000000, duration: dur, key: !!key,
    }];
  }
  // Audio: split + cumulative pts.
  // NOTE (inter-worker transfer): each packet must OWN its buffer
  // (no shared subarray) — see demux-worker collectTransfer. The
  // splits (MP3/ADTS/(E)AC-3) are therefore copied.
  // If the chunk yields no samples (ffmpeg "Lavc" filler at the start
  // of AAC-in-AVI, junk), we emit nothing BUT set cum[cursor+1] = base
  // (dense index consistency).
  const sr = t.timescale || t.sampleRate || 1;
  const base = t.cum[t.cursor] ?? 0n;
  let acc = 0;
  const out = [];
  const pushPcm = (samples, bytes) => {
    // Gapless LAME: cum[0] = −delay → negative pts clamped to 0 (the player
    // compares clocks; the relative value stays sample-exact).
    const q = base + BigInt(acc);
    const ts = q <= 0n ? 0 : nsSamp(q, sr);
    out.push({
      pts: ts,
      dts: ts,
      size: bytes.length, data: bytes,
      time_base_num: 1, time_base_den: 1000000000,
      duration: nsSamp(BigInt(samples), sr), key: true,
    });
    acc += samples;
  };
  if (t.family === "mp3") {
    const frames = splitMp3Chunk(data).filter(
      (f) => !parseXing(data.subarray(f.off, f.off + f.len)));
    // Last audio chunk: LAME padding trims the duration of the last packet.
    const last = t._lamePad > 0 && t.cursor === t._lastAudioOrd;
    frames.forEach((f, i) => {
      // Xing/Info frame: metadata, not audio (like mp3-demux;
      // ffprobe emits it in AVI — documented 1-packet divergence).
      const raw = data.subarray(f.off, f.off + f.len);
      const spf = last && i === frames.length - 1 ? Math.max(1, f.spf - t._lamePad) : f.spf;
      pushPcm(spf, Uint8Array.from(raw));
    });
  } else if (t.family === "ac3" || t.family === "eac3") {
    const frames = splitAc3Frames(data);
    if (!frames.length) {
      // Chunk without sync (padding): 0 samples, cum unchanged.
    }
    for (const f of frames) {
      const n = ac3FrameSamples(f) || (t.family === "ac3" ? 1536 : 0);
      if (!n) continue;
      pushPcm(n, f);
    }
  } else if (t.family === "pcm") {
    const align = t._strh.sampleSize > 0 ? t._strh.sampleSize
      : t.channels * (t.bitsPerSample || 16) / 8;
    const n = align > 0 ? Math.floor(data.length / align) : 0;
    if (n > 0) pushPcm(n, data);
  } else if (t.family === "aac") {
    if (t._aacAdts) {
      // WebCodecs AAC wants RAW (without ADTS headers): we strip them.
      // The 1st ffmpeg chunk ("Lavc…", delay filler) has no sync:
      // 0 packets, cum unchanged (audio starts at the 1st real ADTS).
      for (const f of splitAdtsChunk(data)) {
        pushPcm(f.samples, Uint8Array.from(data.subarray(f.off + f.hdr, f.off + f.len)));
      }
    } else if (!isLavcFiller(data)) {
      // RAW ffmpeg: 1 chunk = 1 AAC frame (1024 samples), as-is.
      // `data` is already a buffer owned by this chunk (lib.read).
      pushPcm(1024, data);
    }
    // "Lavc" filler: 0 packets, cum unchanged (cf. header comment).
  } else {
    // Unknown audio: raw packet (the decoder will fail cleanly).
    pushPcm(0, data);
  }
  // cum[cursor+1]: end bound of the chunk (emission measures at the same
  // time: no double read, and the count applies to the emitted packets).
  t.cum[t.cursor + 1] = base + BigInt(acc);
  return out;
}

/** IDR present in an avcc chunk (fallback without idx1; SPS/PPS at the start). */
function keyIsIdrAvcc(data) {
  try {
    return nalsHaveIdr(avccNals(data));
  } catch {
    return false;
  }
}

function avccNals(data) {
  const out = [];
  let p = 0;
  const v = new DataView(data.buffer, data.byteOffset, data.length);
  while (p + 4 <= data.length) {
    const len = v.getUint32(p, false);
    p += 4;
    if (len <= 0 || p + len > data.length) break;
    out.push(data.subarray(p, p + len));
    p += len;
  }
  return out;
}

/** Seek: video by ordinal+key, audio by exact cumulative samples (lazy extension). */
/** Probe the key flag of a video chunk without idx1 (cached in c.key).
 * H264: chunk CONTAINING an IDR NAL (ffmpeg IDRs start with
 * SPS/PPS/SEI — same rule as at emission); other codecs: no
 * info → false (seek by ordinal, documented as approximate). Miss an
 * IDR breaks nothing (starts earlier); a false positive is fine (fallback
 * avcC extradata: the IDR remains decodable). */
async function probeKeyChunk(lib, name, t, k) {
  const c = t.chunks[k];
  if (c.key || c.size === 0 || !c.size) return c.key;
  if (t.family !== "h264") return false;
  let head;
  try {
    head = await lib.read(name, c.off, Math.min(c.size, 2048));
  } catch {
    return false;
  }
  if (!head || head.length < 5) return false;
  let isIdr = false;
  if (t.h264?.format === "avcc") {
    let p = 0;
    while (p + 5 <= head.length) {
      const l = (head[p] * 0x1000000) + ((head[p + 1] << 16) | (head[p + 2] << 8) | head[p + 3]);
      if (l <= 0 || p + 4 + l > c.size) break; // size vs real chunk (truncated head)
      if ((head[p + 4] & 0x1f) === 5) { isIdr = true; break; }
      p += 4 + l;
    }
  } else {
    // Annex B: scan the start codes near the head (SPS/PPS/IDR at the start).
    for (let i = 0; i + 4 < head.length; i++) {
      if (head[i] === 0 && head[i + 1] === 0 &&
        (head[i + 2] === 1 || (head[i + 2] === 0 && head[i + 3] === 1))) {
        const t0 = head[i + 2] === 1 ? head[i + 3] : head[i + 4];
        if ((t0 & 0x1f) === 5) { isIdr = true; break; }
      }
    }
  }
  if (isIdr) c.key = true; // cache (consistent with emission without idx1)
  return isIdr;
}

/** Seek audio by cumulative samples (with or without idx1: lazy
 * extendCum + binary search, truncate cum at the cursor). */
async function seekAudioCum(session, lib, name, t, targetNs) {
  const sr = t.timescale || t.sampleRate || 1;
  const unit = (BigInt(targetNs < 0n ? 0n : targetNs) * BigInt(sr)) / 1000000000n;
  await extendCum(lib, name, t, unit).catch(() => {});
  let lo = 0, hi = t.cum.length - 1;
  if (hi < 0) { t.cursor = 0; return; }
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (t.cum[m] <= unit) lo = m;
    else hi = m - 1;
  }
  t.cursor = Math.min(lo, t.chunks.length);
  t.cum.length = Math.min(t.cum.length, t.cursor + 1);
}

export async function seekAvi(session, lib, name, targetNs) {
  const tracks = session.avi.tracks;
  const hasIndex = session.avi.hasIndex;
  if (!hasIndex) {
    // Without idx1: real seek anyway. H264 video: ordinal + rewind to the
    // previous probed IDR (chunk heads, cache); other codecs:
    // raw ordinal (no key info — approximate). Audio: exact cum.
    for (const t of tracks) {
      if (!t.chunks.length) { t.cursor = 0; continue; }
      if (t.ffCodecType === T_VIDEO) {
        const dur = t.frameDurNs > 0n ? t.frameDurNs : 40000000n;
        let ord = Number(BigInt(targetNs < 0n ? 0n : targetNs) / dur);
        if (ord < 0) ord = 0;
        if (ord >= t.chunks.length) ord = t.chunks.length - 1;
        let k = ord;
        if (t.family === "h264") {
          while (k > 0) {
            const c = t.chunks[k];
            if (c.size === 0) { k--; continue; }
            try {
              if (await probeKeyChunk(lib, name, t, k)) break;
            } catch {}
            k--;
          }
        } else {
          while (k < t.chunks.length && t.chunks[k].size === 0) k++;
          t.cursor = Math.min(Math.max(0, k), t.chunks.length);
          continue;
        }
        while (k < t.chunks.length && t.chunks[k].size === 0) k++;
        t.cursor = Math.min(Math.max(0, k), t.chunks.length);
      } else {
        await seekAudioCum(session, lib, name, t, targetNs);
      }
    }
    let rp2 = session.size;
    for (const t of tracks) {
      if (t.cursor < t.chunks.length && t.chunks[t.cursor].off < rp2) rp2 = t.chunks[t.cursor].off;
    }
    session.readPos = rp2;
    session.eof = false;
    return;
  }
  for (const t of tracks) {
    if (!t.chunks.length) { t.cursor = 0; continue; }
    if (t.ffCodecType === T_VIDEO) {
      const dur = t.frameDurNs > 0n ? t.frameDurNs : 40000000n;
      let ord = Number(BigInt(targetNs < 0n ? 0n : targetNs) / dur);
      if (ord < 0) ord = 0;
      if (ord >= t.chunks.length) ord = t.chunks.length - 1;
      // Rewind to the keyframe while skipping empty ones, then advance past empty ones
      // (landing on an empty chunk would break decoder priming).
      let k = ord;
      while (k > 0 && (!t.chunks[k].key || t.chunks[k].size === 0)) k--;
      if (!t.chunks[k].key || t.chunks[k].size === 0) {
        k = 0;
        while (k < t.chunks.length && (!t.chunks[k].key || t.chunks[k].size === 0)) k++;
        if (k >= t.chunks.length) k = Math.min(ord, t.chunks.length - 1);
      }
      while (k < t.chunks.length && t.chunks[k].size === 0) k++;
      t.cursor = Math.min(Math.max(0, k), t.chunks.length);
    } else {
      // Audio: unit = samples @sr (cum, cf. seekAudioCum).
      await seekAudioCum(session, lib, name, t, targetNs);
    }
  }
  let rp = session.size;
  for (const t of tracks) {
    if (t.cursor < t.chunks.length && t.chunks[t.cursor].off < rp) rp = t.chunks[t.cursor].off;
  }
  session.readPos = rp;
  session.eof = false;
}
