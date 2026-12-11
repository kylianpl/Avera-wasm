// packages/demux-compat/src/compat.js — interface "libav" pour app/worker.js,
// adossée à packages/mkv-demux (JS prouvé) au lieu de libav.js.
// Couvre D1–D10 (voir PLAN.md) : le worker ne change que ses imports.
// SW fallback : décodage logiciel WASM HEVC (libde265, cf. packages/sw-decode),
// branché sur ff_init_decoder/ff_decode_multi (voir en bas de fichier).
//
// Conventions : timebase paquets = nanosecondes (num=1, den=1e9) — les maths
// du worker (pts*num/den, streamTimestamp) tombent juste ; seek en ns.
import { Reader, ID, parseTracks, parseChapters, parseCues, parseAttachments, pickCue } from "../../mkv-demux/src/ebml.js";
import { parseBlock } from "../../mkv-demux/src/blocks.js";
import { probeSource } from "../../mkv-demux/src/probe.js";

// ---- Constantes FFmpeg (valeurs réelles, comparées par worker.js) ----
export const AV_TIME_BASE = 1000000;
export const AVSEEK_FLAG_BACKWARD = 1;
export const AVERROR_EOF = -541478725;
export const EAGAIN = 11;
export const AVMEDIA_TYPE_UNKNOWN = -1;
export const AVMEDIA_TYPE_VIDEO = 0;
export const AVMEDIA_TYPE_AUDIO = 1;
export const AVMEDIA_TYPE_DATA = 2;
export const AVMEDIA_TYPE_SUBTITLE = 3;
export const AVMEDIA_TYPE_ATTACHMENT = 4;

// Famille (interne) + codec_id FFmpeg + nom affichage, depuis CodecID MKV.
function mapCodec(codecId, kind) {
  const c = codecId || "";
  const V = (family, id) => ({ family, type: AVMEDIA_TYPE_VIDEO, id });
  const A = (family, id) => ({ family, type: AVMEDIA_TYPE_AUDIO, id });
  const S = (family, id) => ({ family, type: AVMEDIA_TYPE_SUBTITLE, id });
  if (c.startsWith("V_MPEG4/ISO/AVC")) return V("h264", 27);
  if (c.startsWith("V_MPEGH/ISO/HEVC")) return V("hevc", 173);
  if (c.startsWith("V_VP8")) return V("vp8", 139);
  if (c.startsWith("V_VP9")) return V("vp9", 167);
  if (c.startsWith("V_AV1")) return V("av1", 32797);
  if (c.startsWith("V_MPEG4/ISO/ASP") || c.startsWith("V_MS/VFW/FOURCC")) return V("mp4v", 12);
  if (c.startsWith("V_MPEG2") || c.startsWith("V_MPEG1")) return V("mpeg2video", 2);
  if (c.startsWith("V_THEORA")) return V("theora", 30);
  if (c.startsWith("A_MPEG/L3")) return A("mp3", 86017);
  if (c.startsWith("A_MPEG/L1") || c.startsWith("A_MPEG/L2")) return A("mp2", 86016);
  if (c.startsWith("A_AAC")) return A("aac", 86018);
  if (c.startsWith("A_AC3")) return A("ac3", 86019);
  if (c.startsWith("A_EAC3")) return A("eac3", 86055);
  if (c.startsWith("A_DTS")) return A("dts", 86056);
  if (c.startsWith("A_TRUEHD")) return A("truehd", 86060);
  if (c.startsWith("A_OPUS")) return A("opus", 86022);
  if (c.startsWith("A_VORBIS")) return A("vorbis", 86021);
  if (c.startsWith("A_FLAC")) return A("flac", 86028);
  if (c.startsWith("A_PCM")) return A("pcm", 65536);
  if (c.startsWith("A_MLP")) return A("truehd", 86060); // MLP brut : même décodeur
  if (c.startsWith("S_TEXT/UTF8")) return S("srt", 94225);
  if (c.startsWith("S_TEXT/ASS")) return S("ass", 94226);
  if (c.startsWith("S_HDMV/PGS")) return S("pgs", 94227);
  if (c.startsWith("S_VOBSUB")) return S("vobsub", 94228);
  if (kind === 1) return V("unknown", 0);
  if (kind === 2) return A("unknown", 0);
  if (kind === 17) return S("unknown", 0);
  return { family: "unknown", type: AVMEDIA_TYPE_UNKNOWN, id: 0 };
}

const CODEC_NAMES = {
  2: "mpeg2video",
  7: "mjpeg", 4: "h263", 14: "msmpeg4v1", 15: "msmpeg4v2", 16: "msmpeg4v3",
  27: "h264", 173: "hevc", 139: "vp8", 167: "vp9", 32797: "av1", 12: "mp4v",
  30: "theora", 86017: "mp3", 86016: "mp2", 86018: "aac", 86019: "ac3", 86055: "eac3",
  86056: "dts", 86060: "truehd",
  86022: "opus", 86021: "vorbis", 86028: "flac", 65536: "pcm", 94225: "subrip", 94226: "ass",
  94213: "movtext",
};
export function avcodec_get_name(id) { return CODEC_NAMES[id] ?? `codec_${id}`; }
export function ff_error(ret) {
  if (ret === AVERROR_EOF) return "End of file";
  if (ret === -EAGAIN) return "Try again";
  return `LibAV error ${ret}`;
}

// Profil/niveau H264 depuis avcC (pour le bridge) : idc + bit constrained.
function avcProfileLevel(priv) {
  if (!priv || priv.length < 4 || priv[0] !== 1) return { profile: -1, level: -1 };
  return {
    profile: priv[1] | ((priv[2] & 0x40) ? 0x100 : 0),
    level: priv[3],
  };
}
// Profil audio FFmpeg depuis ASC (AAC) : AOT→profil (LC→LOW…).
function aacProfile(priv) {
  if (!priv || !priv.length) return -1;
  const aot = priv[0] >> 3;
  if (aot === 2) return 1;
  if (aot === 5) return 4;
  if (aot === 29) return 28;
  return aot;
}

// ---- Lecteur Range avec cache blocs 1MiB, servi par onblockread (worker) ----
const BLOCK = 1048576;
const CACHE_MAX = 48;

export class CompatLib {
  constructor() {
    this.vfs = new Map(); // name -> { size, blocks: Map<start, Uint8Array> }
    this.waiters = new Map(); // `${name}:${start}` -> [{resolve, reject}]
    this.onblockread = null; // posé par worker.js
    // Constantes (lues comme this.libav.X par worker.js).
    this.AV_TIME_BASE = AV_TIME_BASE;
    this.AVSEEK_FLAG_BACKWARD = AVSEEK_FLAG_BACKWARD;
    this.AVERROR_EOF = AVERROR_EOF;
    this.EAGAIN = EAGAIN;
    this.AVMEDIA_TYPE_UNKNOWN = AVMEDIA_TYPE_UNKNOWN;
    this.AVMEDIA_TYPE_VIDEO = AVMEDIA_TYPE_VIDEO;
    this.AVMEDIA_TYPE_AUDIO = AVMEDIA_TYPE_AUDIO;
    this.AVMEDIA_TYPE_DATA = AVMEDIA_TYPE_DATA;
    this.AVMEDIA_TYPE_SUBTITLE = AVMEDIA_TYPE_SUBTITLE;
    this.AVMEDIA_TYPE_ATTACHMENT = AVMEDIA_TYPE_ATTACHMENT;
    this.libavjsMode = "demux-compat (sans libav)";
  }
  // Espace de noms statique (remplace `LibAV.AVMEDIA_TYPE_*` du worker).
  // (voir export LibAV plus bas)
  async init({ wasm = true } = {}) {
    if (wasm) {
      try {
        this.wasmReady = await enableWasm();
      } catch {
        this.wasmReady = false;
      }
    }
    return !!this.wasmReady;
  }
  // -- D1 : FS virtuel --
  async mkblockreaderdev(name, size) {
    this.vfs.set(name, { size: BigInt(size), blocks: new Map() });
    return 0;
  }
  async unlink(name) {
    this.vfs.delete(name);
    return 0;
  }
  async ff_block_reader_dev_send(name, pos, data, _opts) {
    const v = this.vfs.get(name);
    const key = `${name}:${BigInt(pos)}`;
    const ws = this.waiters.get(key);
    this.waiters.delete(key);
    if (!v) {
      for (const w of ws ?? []) w.reject(new Error("fichier inconnu"));
      return -1;
    }
    if (!data) {
      v.blocks.delete(BigInt(pos));
      for (const w of ws ?? []) w.reject(new Error("lecture bloc rejetée"));
      return -1;
    }
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    v.blocks.set(BigInt(pos), u8);
    while (v.blocks.size > CACHE_MAX) {
      v.blocks.delete(v.blocks.keys().next().value);
    }
    for (const w of ws ?? []) w.resolve(u8);
    return 0;
  }
  #requestBlock(name, start) {
    const v = this.vfs.get(name);
    if (!v) throw new Error("fichier inconnu");
    const hit = v.blocks.get(start);
    if (hit) return Promise.resolve(hit);
    const key = `${name}:${start}`;
    return new Promise((resolve, reject) => {
      if (!this.waiters.has(key)) this.waiters.set(key, []);
      this.waiters.get(key).push({ resolve, reject });
      setTimeout(() => {
        const ws = this.waiters.get(key);
        if (!ws) return;
        const i = ws.findIndex((w) => w.resolve === resolve);
        if (i >= 0) {
          ws.splice(i, 1);
          reject(new Error("timeout bloc"));
        }
      }, 30000).unref?.();
      try {
        this.onblockread?.(name, Number(start), BLOCK);
      } catch (e) {
        reject(e);
      }
    });
  }
  /** Lecture [off, off+len) — assemble depuis les blocs (erreurs si trou). */
  async read(name, off, len) {
    off = BigInt(off); len = BigInt(len);
    if (len <= 0n) return new Uint8Array(0);
    const v = this.vfs.get(name);
    if (!v) throw new Error("fichier inconnu");
    const end = off + len > v.size ? v.size : off + len;
    if (end <= off) return new Uint8Array(0);
    const out = new Uint8Array(Number(end - off));
    let p = 0;
    for (let b = (off / BigInt(BLOCK)) * BigInt(BLOCK); b < end; b += BigInt(BLOCK)) {
      const blk = await this.#requestBlock(name, b);
      const from = off > b ? off - b : 0n;
      const to = end - b < BigInt(blk.length) ? end - b : BigInt(blk.length);
      if (to <= from) continue;
      out.set(blk.subarray(Number(from), Number(to)), p);
      p += Number(to - from);
    }
    return out.subarray(0, p);
  }
}

// ---- Session démux (opaque, passée telle quelle au worker) ----
export async function ff_init_demuxer_file(lib, name) {
  const v = lib.vfs.get(name);
  if (!v) throw new Error("fichier inconnu");
  const source = {
    read: (off, len) => lib.read(name, off, len),
    getSize: async () => v.size,
  };
  // Routeur de conteneur : FLAC, OggS, WAV, TS, EBML (MKV/WebM), ftyp (MP4/MOV/fMP4), MP3 ou AVI.
  const head = await source.read(0n, 16);
  let isFlac = sniffFlac(head);
  if (!isFlac && head.length >= 10 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    // .flac taggé ID3v2 (rare) : fLaC après le tag (avant la branche MP3).
    const tag = flacId3Size(head);
    if (tag > 0) {
      try {
        const m = await source.read(BigInt(tag), 4);
        isFlac = m.length === 4 && m[0] === 0x66 && m[1] === 0x4c && m[2] === 0x61 && m[3] === 0x43;
      } catch {}
    }
  }
  if (isFlac) {
    const opened = await openFlac(source);
    const session = {
      kind: "flac",
      lib, name, size: v.size, segOff: 0n, segEnd: v.size,
      timecodeScale: 1000000n, durationNs: opened.durationNs,
      tracks: opened.tracks, chapters: [],
      cues: null, cuesScanned: true, seekEntries: [],
      readPos: opened.flacreadPos, firstClusterOff: opened.flacreadPos,
      eof: false, flac: opened.flac,
    };
    const streams = opened.tracks.map((t) => ({
      index: t.index,
      number: t.number,
      codec_type: t.ffCodecType,
      codec_id: t.ffCodecId,
      codecpar: t,
      time_base_num: 1,
      time_base_den: 1000000000,
      metadata: t.name ? { title: t.name } : {},
    }));
    return [session, streams];
  }
  if (head.length >= 1 && (head[0] === 0x47 || (head.length > 4 && head[4] === 0x47))) {
    // TS/m2ts : stride 188/192 exige ~400o pour triple-sync — vérifie avant MP3/EBML.
    try {
      const h512 = await source.read(0n, 512);
      if (sniffTs(h512)) {
        const opened = await openTs(source);
    opened.tracks.forEach(enrichColor);
        const session = {
          kind: "ts",
          lib, name, size: v.size, segOff: 0n, segEnd: v.size,
          timecodeScale: 1000000n, durationNs: opened.durationNs,
          tracks: opened.tracks, chapters: [],
          cues: null, cuesScanned: true, seekEntries: [],
          readPos: opened.tsreadPos, firstClusterOff: opened.tsreadPos,
          eof: false, ts: opened.ts,
          tsreadPos: opened.tsreadPos, fileSize: v.size,
        };
        const streams = opened.tracks.map((t) => ({
          index: t.index,
          number: t.number,
          codec_type: t.ffCodecType,
          codec_id: t.ffCodecId,
          codecpar: t,
          time_base_num: 1,
          time_base_den: 1000000000,
          metadata: t.name ? { title: t.name } : {},
        }));
        return [session, streams];
      }
    } catch {}
  }
  if (sniffWav(head)) {
    const opened = await openWav(source);
    const session = {
      kind: "wav",
      lib, name, size: v.size, segOff: 0n, segEnd: v.size,
      timecodeScale: 1000000n, durationNs: opened.durationNs,
      tracks: opened.tracks, chapters: [],
      cues: null, cuesScanned: true, seekEntries: [],
      readPos: opened.wavreadPos, firstClusterOff: opened.wavreadPos,
      eof: false, wav: opened.wav,
    };
    const streams = opened.tracks.map((t) => ({
      index: t.index,
      number: t.number,
      codec_type: t.ffCodecType,
      codec_id: t.ffCodecId,
      codecpar: t,
      time_base_num: 1,
      time_base_den: 1000000000,
      metadata: t.name ? { title: t.name } : {},
    }));
    return [session, streams];
  }
  if (sniffOgg(head)) {
    const opened = await openOgg(source);
    opened.tracks.forEach(enrichColor);
    const session = {
      kind: "ogg",
      lib, name, size: v.size, segOff: 0n, segEnd: v.size,
      timecodeScale: 1000000n, durationNs: opened.durationNs,
      tracks: opened.tracks, chapters: [],
      cues: null, cuesScanned: true, seekEntries: [],
      readPos: opened.oggreadPos, firstClusterOff: opened.oggreadPos,
      eof: false, ogg: opened.ogg,
    };
    const streams = opened.tracks.map((t) => ({
      index: t.index,
      number: t.number,
      codec_type: t.ffCodecType,
      codec_id: t.ffCodecId,
      codecpar: t,
      time_base_num: 1,
      time_base_den: 1000000000,
      metadata: t.name ? { title: t.name } : {},
    }));
    return [session, streams];
  }
  if (sniffMp4(head)) {
    const opened = await openMp4(source);
    opened.tracks.forEach(enrichColor);
    const session = {
      kind: "mp4",
      lib, name, size: v.size, segOff: 0n, segEnd: v.size,
      timecodeScale: 1000000n, durationNs: opened.durationNs,
      tracks: opened.tracks, chapters: opened.chapters ?? [],
      cues: null, cuesScanned: true, seekEntries: [],
      readPos: opened.mp4readPos, firstClusterOff: opened.mp4readPos,
      eof: false, mp4: opened,
    };
    const streams = opened.tracks.map((t) => ({
      index: t.index,
      number: t.number,
      codec_type: t.ffCodecType,
      codec_id: t.ffCodecId,
      codecpar: t,
      time_base_num: 1,
      time_base_den: 1000000000,
      metadata: {},
    }));
    return [session, streams];
  }
  if (sniffMp3(head)) {
    const opened = await openMp3(source);
    const session = {
      kind: "mp3",
      lib, name, size: v.size, segOff: 0n, segEnd: v.size,
      timecodeScale: 1000000n, durationNs: opened.durationNs,
      tracks: opened.tracks, chapters: [],
      cues: null, cuesScanned: true, seekEntries: [],
      readPos: opened.mp3readPos, firstClusterOff: opened.mp3readPos,
      eof: false, mp3: opened.mp3,
    };
    const streams = opened.tracks.map((t) => ({
      index: t.index,
      number: t.number,
      codec_type: t.ffCodecType,
      codec_id: t.ffCodecId,
      codecpar: t,
      time_base_num: 1,
      time_base_den: 1000000000,
      metadata: {},
    }));
    return [session, streams];
  }
  if (sniffAvi(head)) {
    const opened = await openAvi(source);
    opened.tracks.forEach(enrichColor);
    const session = {
      kind: "avi",
      lib, name, size: v.size, segOff: 0n, segEnd: v.size,
      timecodeScale: 1000000n, durationNs: opened.durationNs,
      tracks: opened.tracks, chapters: [],
      cues: null, cuesScanned: true, seekEntries: [],
      readPos: opened.avireadPos, firstClusterOff: opened.avireadPos,
      eof: false, avi: { tracks: opened.tracks, hasIndex: opened.avi.hasIndex },
    };
    const streams = opened.tracks.map((t) => ({
      index: t.index,
      number: t.number,
      codec_type: t.ffCodecType,
      codec_id: t.ffCodecId,
      codecpar: t,
      time_base_num: 1,
      time_base_den: 1000000000,
      metadata: t.name ? { title: t.name } : {},
    }));
    return [session, streams];
  }
  const idx = await probeSource(source);
  const tracksRaw = await source.read(idx.tracks.off, Number(idx.tracks.size)).then(parseTracks);
  const tracks = tracksRaw.map((t, i) => ({ ...t, index: i }));
  // Enrichissement (bridge + codecpar) : famille, profil/niveau H264, profil AAC.
  for (const t of tracks) {
    const m = mapCodec(t.codecId, t.kind);
    t.family = m.family;
    t.ffCodecId = m.id;
    t.ffCodecType = m.type;
    t.profile = -1; t.level = -1; t.audioProfile = -1;
    const priv = t.codecPrivate ?? new Uint8Array(0);
    t.extradata = priv; // alias : le bridge lit `extradata` (codecPrivate MKV)
    if (m.family === "h264") {
      const pl = avcProfileLevel(priv);
      t.profile = pl.profile; t.level = pl.level;
    }
    if (m.family === "aac") t.audioProfile = aacProfile(priv);
    if (m.family === "pcm") {
      // Profondeur : BitDepth MKV (0 = absent → le pont refusera, propre).
      t.bitsPerSample = Number(t.bitDepth ?? 0);
      // A_PCM/FLOAT/IEEE = flottant (LE, vérifié) ; …/INT/BIG = big-endian.
      t.isFloat = t.codecId.startsWith("A_PCM/FLOAT");
      t.isBigEndian = t.codecId.includes("/BIG");
    }
    if (m.family === "opus" && priv.length >= 12 &&
        priv[0] === 0x4f && priv[1] === 0x70 && priv[2] === 0x75 && priv[3] === 0x73) {
      // OpusHead ("OpusHead", LE) : pre-skip à +10, @48kHz interne.
      t._opusPreskip = priv[10] | (priv[11] << 8);
    } else {
      t._opusPreskip = 0;
    }
    enrichColor(t);
  }
  const segEnd = await findSegmentEnd(lib, name, idx, v.size);
  let chapters = [];
  try {
    if (idx.chapters?.size) {
      const cp = await source.read(idx.chapters.off, Number(idx.chapters.size));
      chapters = parseChapters(cp);
    }
  } catch {}
  // Matroska attachments: ASS files often embed their fonts here (JK Gothic M
  // for Japanese karaoke, Open Sans for the Latin styles). Keep them on the
  // session so the subtitle renderer can feed libass.
  let attachments = [];
  try {
    let attOff = idx.attachments?.off ?? null;
    let attSize = idx.attachments?.size ?? null;
    if (attOff == null) {
      // A huge CodecPrivate (e.g. Bad Apple's 56 MB ASS header) pushes the
      // Attachments element beyond the probe window. The SeekHead still has
      // its position relative to the Segment payload.
      const seekAtt = (idx.seek ?? []).find((s) => Number(s.id) === ID.Attachments);
      if (seekAtt) {
        const abs = idx.segOff + BigInt(seekAtt.pos);
        const hdr = await source.read(abs, 16);
        const r = new Reader(hdr);
        const e = r.elem();
        if (Number(e.id) === ID.Attachments && e.size != null) {
          attOff = abs + BigInt(r.p);
          attSize = e.size;
        }
      }
    }
    if (attOff != null && attSize != null) {
      const ap = await source.read(attOff, Number(attSize));
      attachments = parseAttachments(ap);
    }
  } catch (e) {
    console.warn("[mkv] attachments:", e?.message ?? e);
  }
  const session = {
    kind: "mkv",
    lib, name, size: v.size, segOff: idx.segOff, segEnd,
    timecodeScale: idx.timecodeScale, durationNs: idx.durationNs,
    tracks, chapters, attachments, cues: null, cuesScanned: false,
    seekEntries: idx.seek ?? [],
    readPos: idx.firstClusterOff ?? idx.segOff,
    firstClusterOff: idx.firstClusterOff ?? idx.segOff,
    eof: false,
  };
  const streams = tracks.map((t) => {
    return {
      index: t.index,
      number: t.number,
      codec_type: t.ffCodecType,
      codec_id: t.ffCodecId,
      codecpar: t, // objet piste interne (ff_copyout_codecpar + bridge l'exploitent)
      time_base_num: 1,
      time_base_den: 1000000000,
      metadata: t.name ? { title: t.name } : {},
    };
  });
  return [session, streams];
}

async function findSegmentEnd(lib, name, idx, fileSize) {
  try {
    const head = await lib.read(name, idx.segOff - 12n < 0n ? 0n : idx.segOff - 12n, 12);
    const r = new Reader(head);
    const e = r.elem();
    if (e.id === ID.Segment && e.size !== null) return idx.segOff + BigInt(e.size);
  } catch {}
  return fileSize;
}

// ---- D3 : codecpar ----
export async function ff_copyout_codecpar(track) {
  const priv = track.codecPrivate ?? new Uint8Array(0);
  return {
    family: track.family ?? mapCodec(track.codecId, track.kind).family,
    width: Number(track.width || 0),
    height: Number(track.height || 0),
    channels: Number(track.channels || 0),
    channelCount: Number(track.channels || 0),
    sample_rate: Number(track.sampleRate || 0),
    sampleRate: Number(track.sampleRate || 0),
    profile: track.profile ?? -1,
    level: track.level ?? -1,
    audioProfile: track.audioProfile ?? -1,
    extradata: priv,
    bitsPerSample: Number(track.bitsPerSample ?? 0),
    isFloat: !!track.isFloat,
    isBigEndian: !!track.isBigEndian,
    color: track.color ?? null,
  };
}

// ---- D5 : durée/métadonnées/chapitres ----
export async function AVFormatContext_duration(session) {
  if (session.durationNs < 0n) return -1;
  return Number(session.durationNs / 1000n); // ticks AV_TIME_BASE (µs)
}
export async function AVFormatContext_metadata(_session) { return 0; }
export async function ff_copyout_dict(_ptr) { return {}; }
export async function ff_get_demuxer_chapters(session) {
  return (session.chapters ?? []).map((c, i) => ({
    id: i,
    time_base: { num: 1, den: 1000000 },
    start: Number(c.startNs / 1000n),
    end: Number(c.endNs / 1000n),
    metadata: c.title ? { title: c.title } : {},
  }));
}

// Espace de noms pour `import { LibAV }` (remplace les statiques libav).
export const LibAV = {
  AVMEDIA_TYPE_UNKNOWN, AVMEDIA_TYPE_VIDEO, AVMEDIA_TYPE_AUDIO,
  AVMEDIA_TYPE_DATA, AVMEDIA_TYPE_SUBTITLE, AVMEDIA_TYPE_ATTACHMENT,
};

// Méthodes d'instance (worker.js appelle this.libav.*) — délégation fine.
const _m = CompatLib.prototype;
_m.ff_init_demuxer_file = function (name) { return ff_init_demuxer_file(this, name); };
_m.ff_read_frame_multi = function (s, p, o) { return ff_read_frame_multi(s, p, o); };
_m.av_seek_frame = function (s, i, t, a, f) { return av_seek_frame(s, i, t, a, f); };
_m.avformat_seek_file_max = function (s, i, t, a, f) { return avformat_seek_file_max(s, i, t, a, f); };
_m.ff_copyout_codecpar = function (t) { return ff_copyout_codecpar(t); };
_m.avcodec_get_name = function (id) { return avcodec_get_name(id); };
_m.ff_get_demuxer_chapters = function (s) { return ff_get_demuxer_chapters(s); };
_m.ff_copyout_dict = function (p) { return ff_copyout_dict(p); };
_m.AVFormatContext_duration = function (s) { return AVFormatContext_duration(s); };
_m.AVFormatContext_metadata = function (s) { return AVFormatContext_metadata(s); };
_m.av_packet_alloc = function () { return av_packet_alloc(); };
_m.ff_error = function (r) { return ff_error(r); };
_m.ff_init_decoder = function (...a) { return ff_init_decoder(...a); };
_m.ff_decode_multi = function (...a) { return ff_decode_multi(...a); };
_m.ff_free_decoder = function (...a) { return ff_free_decoder(...a); };
_m.avcodec_flush_buffers = function (...a) { return avcodec_flush_buffers(...a); };

// ---- D6 : curseur paquet (opaque, compat gère son curseur) ----
export async function av_packet_alloc() { return {}; }

// ---- Backend WASM optionnel (Phase 1B) : même parsing, en Rust.
// Chargé à la demande (défaut ON quand dispo, ?nowasm=1 pour forcer JS).
// Parité byte-exact prouvée (tests/demux-wasm-parity).
let wasmMod = null;
export async function enableWasm() {
  if (wasmMod) return true;
  try {
    const m = await import("../../demux-wasm/web/mpv_web_demux.js");
    await m.default();
    wasmMod = m;
    return true;
  } catch {
    return false;
  }
}

/** Parse un payload Cluster (JS) → [{block, payload, durTicks}] (tests/parité). */
export function parseClusterJs(buf, timecodeScale) {
  return parseClusterPayload({ timecodeScale }, buf, 0n).blocks;
}

// ---- Lecture clusters → paquets ----
function parseClusterPayload(session, buf, baseOff) {
  // buf = payload Cluster complet ; baseOff = offset absolu du payload.
  // Backend WASM si armé (parité prouvée) : normalisé vers la forme JS.
  if (wasmMod) {
    try {
      const arr = wasmMod.parseCluster(buf, Number(session.timecodeScale));
      return {
        clusterTicks: null,
        blocks: arr.map((p) => ({
          block: {
            track: BigInt(Math.trunc(p.track)),
            ptsNs: BigInt(Math.trunc(p.ptsNs)),
            key: !!p.key,
            frames: p.frames.map((f) => ({ off: f.off | 0, len: f.len | 0 })),
          },
          payload: p.data instanceof Uint8Array ? p.data : new Uint8Array(p.data),
          durTicks: BigInt(Math.trunc(Number(p.durNs) / Number(session.timecodeScale))),
        })),
      };
    } catch {
      // Repli JS silencieux (robustesse beta).
    }
  }
  const out = [];
  const cr = new Reader(buf);
  let clusterTicks = null;
  while (!cr.eof) {
    const start = cr.p;
    let e;
    try { e = cr.elem(); }
    catch { break; }
    const end = e.size === null ? buf.length : Math.min(buf.length, cr.p + Number(e.size));
    if (e.id === ID.Timecode) {
      clusterTicks = Number(cr.uint(e.size === null ? BigInt(buf.length - cr.p) : e.size));
    } else if ((e.id === ID.SimpleBlock || e.id === ID.BlockGroup) && clusterTicks !== null) {
      const payload = buf.subarray(cr.p, end);
      if (e.id === ID.SimpleBlock) {
        const b = parseBlock(payload, BigInt(clusterTicks), session.timecodeScale);
        out.push({ block: b, payload, durTicks: 0n, group: false });
      } else {
        const grp = parseBlockGroup(session, payload, BigInt(clusterTicks));
        if (grp) out.push(grp);
      }
    }
    cr.p = end <= start ? start + 1 : end;
  }
  return { clusterTicks, blocks: out };
}

function parseBlockGroup(session, payload, clusterTicks) {
  // BlockGroup : Block + BlockDuration? + ReferenceBlock* (clé = absence).
  const gr = new Reader(payload);
  let blockPayload = null, durTicks = 0n, hasRef = false;
  while (!gr.eof) {
    const start = gr.p;
    let e;
    try { e = gr.elem(); }
    catch { break; }
    const end = e.size === null ? payload.length : Math.min(payload.length, gr.p + Number(e.size));
    if (e.id === ID.Block && blockPayload === null) {
      blockPayload = payload.subarray(gr.p, end);
    } else if (e.id === ID.BlockDuration) {
      try { durTicks = BigInt(Number(gr.uint(e.size))) ; } catch {}
    } else if (e.id === ID.ReferenceBlock) {
      hasRef = true;
    }
    gr.p = end <= start ? start + 1 : end;
  }
  if (!blockPayload) return null;
  const b = parseBlock(blockPayload, clusterTicks, session.timecodeScale);
  b.key = !hasRef; // pas de référence = keyframe (les flags Block n'ont pas de bit clé)
  return { block: b, payload: blockPayload, durTicks, group: true };
}

async function ensureCues(session) {
  if (session.cuesScanned) return session.cues ?? [];
  session.cuesScanned = true;
  const parsePayload = (payload) => {
    if (wasmMod) {
      try {
        return wasmMod.parseCues(payload, Number(session.timecodeScale)).map((c) => ({
          timeNs: BigInt(Math.trunc(c.timeNs)),
          track: BigInt(Math.trunc(c.track)),
          clusterPos: BigInt(Math.trunc(c.clusterPos)),
        }));
      } catch {}
    }
    return parseCues(payload, session.timecodeScale);
  };
  try {
    // 1) SeekHead : position EXACTE des Cues (pas de devinette de queue —
    //    les Cues d'un long film dépassent la fenêtre de balayage, et un
    //    balayage qui les rate fait retomber le seek à 0).
    const se = (session.seekEntries ?? []).find((s) => s.id === ID.Cues);
    if (se) {
      const off = session.segOff + BigInt(se.pos);
      const hb = await session.lib.read(session.name, off, 16);
      const hr = new Reader(hb);
      const he = hr.elem();
      if (he.id === ID.Cues && he.size !== null && he.size > 0n) {
        const payload = await session.lib.read(session.name, off + BigInt(hr.p), Number(he.size));
        if (payload.length === Number(he.size)) {
          const cues = parsePayload(payload);
          if (cues.length) {
            session.cues = cues;
            session._cuesVia = "seekhead";
            return session.cues;
          }
        }
      }
    }
    // 2) Balayage borné de la queue (fichiers sans SeekHead).
    const tail = 2 * 1048576;
    const start = session.segEnd > BigInt(tail) ? session.segEnd - BigInt(tail) : 0n;
    const buf = await session.lib.read(session.name, start, Number(session.segEnd - start));
    const r = new Reader(buf);
    while (!r.eof) {
      const s0 = r.p;
      let e;
      try { e = r.elem(); }
      catch { break; }
      const end = e.size === null ? buf.length : Math.min(buf.length, r.p + Number(e.size));
      if (e.id === ID.Cues) {
        session.cues = parsePayload(buf.subarray(r.p, end));
        session._cuesVia = "tail";
        break;
      }
      r.p = end <= s0 ? s0 + 1 : end;
    }
  } catch {}
  return session.cues ?? [];
}

// ---- D7 : lecture bornée → paquets par index de stream ----
export async function ff_read_frame_multi(session, _packet, opts = {}) {
  if (session.kind === "mp4") {
    const r = await readMp4(session, session.lib, session.name, opts);
    if (r.res < 0) return [r.res, r.byIdx];
    if (r.eof) return Object.keys(r.byIdx).length ? [0, r.byIdx] : [AVERROR_EOF, r.byIdx];
    return [0, r.byIdx];
  }
  if (session.kind === "mp3") {
    const r = await readMp3(session, session.lib, session.name, opts);
    if (r.res < 0) return [r.res, r.byIdx];
    if (r.eof) return Object.keys(r.byIdx).length ? [0, r.byIdx] : [AVERROR_EOF, r.byIdx];
    return [0, r.byIdx];
  }
  if (session.kind === "avi") {
    const r = await readAvi(session, session.lib, session.name, opts);
    if (r.res < 0) return [r.res, r.byIdx];
    if (r.eof) return Object.keys(r.byIdx).length ? [0, r.byIdx] : [AVERROR_EOF, r.byIdx];
    return [0, r.byIdx];
  }
  if (session.kind === "ogg") {
    const r = await readOgg(session, session.lib, session.name, opts);
    if (r.res < 0) return [r.res, r.byIdx];
    if (r.eof) return Object.keys(r.byIdx).length ? [0, r.byIdx] : [AVERROR_EOF, r.byIdx];
    return [0, r.byIdx];
  }
  if (session.kind === "wav") {
    const r = await readWav(session, session.lib, session.name, opts);
    if (r.res < 0) return [r.res, r.byIdx];
    if (r.eof) return Object.keys(r.byIdx).length ? [0, r.byIdx] : [AVERROR_EOF, r.byIdx];
    return [0, r.byIdx];
  }
  if (session.kind === "ts") {
    const r = await readTs(session, session.lib, session.name, opts);
    if (r.res < 0) return [r.res, r.byIdx];
    if (r.eof) return Object.keys(r.byIdx).length ? [0, r.byIdx] : [AVERROR_EOF, r.byIdx];
    return [0, r.byIdx];
  }
  if (session.kind === "flac") {
    const r = await readFlac(session, session.lib, session.name, opts);
    if (r.res < 0) return [r.res, r.byIdx];
    if (r.eof) return Object.keys(r.byIdx).length ? [0, r.byIdx] : [AVERROR_EOF, r.byIdx];
    return [0, r.byIdx];
  }
  const limit = BigInt(opts.limit ?? 524288);
  // Scan d'une seule piste (sous-titres) : on parse tout mais on ne COPIE
  // que les frames demandées. Sur 1,5 Go, copier vidéo+audio dominait le coût.
  const onlyIdx = opts.onlyIdx == null ? null : Number(opts.onlyIdx);
  const byIdx = {};
  if (session.eof) return [-541478725, byIdx];
  const { lib, name } = session;
  let spent = 0n;
  for (;;) {
    if (session.readPos >= session.segEnd) {
      session.eof = true;
      return Object.keys(byIdx).length ? [0, byIdx] : [-541478725, byIdx];
    }
    const winStart = session.readPos;
    const want = session.segEnd - winStart > 1048576n ? 1048576n : session.segEnd - winStart;
    let win;
    try {
      win = await lib.read(name, winStart, Number(want));
    } catch {
      return [-11, byIdx];
    }
    if (!win.length) {
      session.eof = true;
      return Object.keys(byIdx).length ? [0, byIdx] : [-541478725, byIdx];
    }
    const r = new Reader(win);
    while (!r.eof) {
      const s0 = r.p;
      const abs0 = winStart + BigInt(s0);
      let e = null, hlen = 0;
      try {
        e = r.elem();
        hlen = r.p - s0;
      } catch {
        // Header à cheval sur la fin de fenêtre : complète (ID ≤4 + taille ≤8).
        try {
          const hb = await lib.read(name, abs0, 12);
          const hr = new Reader(hb);
          e = hr.elem();
          hlen = hr.p;
        } catch {
          break; // illisible : avance d'un cran (ci-dessous)
        }
      }
      if (!e) break;
      // Fin absolue de l'élément (null = taille inconnue).
      const elemEnd = e.size === null ? null : abs0 + BigInt(hlen) + e.size;
      if (e.id === ID.Cluster && (elemEnd === null || elemEnd > winStart + BigInt(win.length))) {
        if (elemEnd !== null) {
          // À cheval : complète (borné par la taille annoncée).
          const need = Number(elemEnd - (winStart + BigInt(win.length)));
          if (need > 64 * 1048576) break; // garde-fou cluster absurde
          try {
            const tail = await lib.read(name, winStart + BigInt(win.length), need);
            if (tail.length < need) break;
            const full = new Uint8Array(win.length - s0 + tail.length);
            full.set(win.subarray(s0));
            full.set(tail, win.length - s0);
            const { blocks } = parseClusterPayload(session, full.subarray(hlen), abs0 + BigInt(hlen));
            routeBlocks(session, blocks, byIdx, onlyIdx);
            spent += elemEnd - abs0;
            session.readPos = elemEnd;
            continue;
          } catch {
            break;
          }
        }
        // Unknown-size : parse jusqu'au bout de la fenêtre (shortWindow).
        const { blocks } = parseClusterPayload(session, win.subarray(r.p), abs0 + BigInt(hlen));
        routeBlocks(session, blocks, byIdx, onlyIdx);
        spent += BigInt(win.length - s0);
        session.readPos = winStart + BigInt(win.length);
        r.p = win.length;
        if (spent >= limit) return [0, byIdx];
        continue;
      }
      if (e.id === ID.Cluster && elemEnd !== null && elemEnd <= winStart + BigInt(win.length)) {
        const localEnd = Number(elemEnd - winStart);
        const { blocks } = parseClusterPayload(session, win.subarray(r.p, localEnd), abs0 + BigInt(hlen));
        routeBlocks(session, blocks, byIdx, onlyIdx);
        spent += elemEnd - abs0;
        session.readPos = elemEnd;
        r.p = localEnd;
        if (spent >= limit) return [0, byIdx];
        continue;
      }
      // Métadonnée (Info/Tracks/Chapters/Tags/Attachments/SeekHead/Void…) :
      // on la SAUTE par sa taille annoncée SANS lire ses données (les Attachments
      // font des Mo : les télécharger puis les parser comme EBML = saut à l'EOF).
      if (elemEnd === null) break; // taille inconnue hors Cluster : rien de fiable
      session.readPos = elemEnd;
      r.p = Number(elemEnd - winStart);
      break; // rend la main (prochain appel continue après la métadonnée)
    }
    // Positionnement absolu (les clusters avancent eux-mêmes + continue).
    // Si rien n'a bougé (header illisible en début de fenêtre) : +1 anti-blocage.
    if (session.readPos <= winStart) session.readPos = winStart + 1n;
    if (Object.keys(byIdx).length || spent >= limit) return [0, byIdx];
  }
}

function routeBlocks(session, blocks, byIdx, onlyIdx = null) {
  for (const { block: b, payload, durTicks } of blocks) {
    const track = session.tracks.find((t) => t.number === b.track);
    if (!track) continue;
    const idx = track.index;
    // Filtre (scan sous-titres) : évite de COPIER chaque frame vidéo/audio
    // (le coût dominant sur un long fichier).
    if (onlyIdx != null && idx !== onlyIdx) continue;
    byIdx[idx] = byIdx[idx] ?? [];
    const durNs = durTicks > 0n ? durTicks * session.timecodeScale
      : (track.defaultDurationNs > 0n ? track.defaultDurationNs : 0n);
    for (const f of b.frames) {
      const data = payload.slice(f.off, f.off + f.len);
      // Opus : pre-skip retranché, clampé à 0 (cf. MP4, motif delay LAME).
      // Autres pistes : timestamps bruts.
      const opsh = track._opusPreskip
        ? Number((BigInt(track._opusPreskip) * 1000000000n) / 48000n) : 0;
      const ts = opsh ? Math.max(0, Number(b.ptsNs) - opsh) : Number(b.ptsNs);
      byIdx[idx].push({
        pts: ts, // ticks ns (timebase 1/1e9)
        dts: ts,
        size: data.length,
        data,
        time_base_num: 1,
        time_base_den: 1000000000,
        duration: Number(durNs),
        key: !!b.key,
      });
    }
  }
}

// ---- D8 : seek (temps s, ns internes) ----
export async function av_seek_frame(session, streamIdx, ts, _a, _flags) {
  return seekNs(session, coerceTs(ts), streamIdx);
}
export async function avformat_seek_file_max(session, streamIdx, ts, _a, _flags) {
  return seekNs(session, coerceTs(ts), streamIdx);
}
// Le worker calcule ts en float (currentTime * den/num) : BigInt() direct
// jetterait sur les non-entiers et tuerait le changeStream (vu en beta).
function coerceTs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n < 0) return 0n;
  return BigInt(Math.floor(n));
}
async function seekNs(session, targetNs, streamIdx = null) {
  if (session.kind === "mp4") {
    try {
      seekMp4(session, targetNs);
      session.eof = false;
      return 0;
    } catch {
      return -1;
    }
  }
  if (session.kind === "mp3") {
    try {
      await seekMp3(session, session.lib, session.name, targetNs);
      session.eof = false;
      return 0;
    } catch {
      return -1;
    }
  }
  if (session.kind === "avi") {
    try {
      await seekAvi(session, session.lib, session.name, targetNs);
      session.eof = false;
      return 0;
    } catch {
      return -1;
    }
  }
  if (session.kind === "ogg") {
    try {
      await seekOgg(session, session.lib, session.name, targetNs);
      session.eof = false;
      return 0;
    } catch {
      return -1;
    }
  }
  if (session.kind === "wav") {
    try {
      await seekWav(session, session.lib, session.name, targetNs);
      session.eof = false;
      return 0;
    } catch {
      return -1;
    }
  }
  if (session.kind === "ts") {
    try {
      await seekTs(session, session.lib, session.name, targetNs);
      session.eof = false;
      return 0;
    } catch {
      return -1;
    }
  }
  if (session.kind === "flac") {
    try {
      await seekFlac(session, session.lib, session.name, targetNs);
      session.eof = false;
      return 0;
    } catch {
      return -1;
    }
  }
  try {
    const cues = await ensureCues(session);
    if (!cues.length) {
      // Sans index : repart du premier cluster (dégradé, pas fatal).
      session.readPos = session.firstClusterOff;
    } else {
      // Cues are per track. Picking a subtitle cue for a video seek lands in
      // a cluster whose first video block is not a keyframe → "key frame is
      // required" and a jump to the next keyframe (Bad Apple has 20 s GOPs).
      const track = streamIdx != null && streamIdx >= 0
        ? session.tracks.find((t) => t.index === streamIdx)
        : null;
      const trackNo = track ? Number(track.number) : null;
      const trackCues = trackNo == null
        ? cues
        : cues.filter((c) => Number(c.track) === trackNo);
      const cue = pickCue(trackCues.length ? trackCues : cues, targetNs);
      session.readPos = cue ? session.segOff + BigInt(cue.clusterPos) : session.firstClusterOff;
    }
    session.eof = false;
    return 0;
  } catch {
    return -1;
  }
}

// ---- D9/D10 déjà couverts (unlink, consts) ----

// ---- SW fallback : Phase 4 (décodage logiciel WASM, libde265) ----
// Remplace les stubs : HEVC → session libde265 (frames I420 format 0 que
// libavFrameToVideoFrame sait rendre). Audio : non migré (WebCodecs suffit).
import * as SW from "../../sw-decode/src/index.js";
import { sniffMp4, openMp4, readMp4, seekMp4 } from "../../mp4-demux/src/index.js";
import { sniffMp3, openMp3, readMp3, seekMp3 } from "../../mp3-demux/src/index.js";
import { sniffAvi, openAvi, readAvi, seekAvi } from "../../avi-demux/src/index.js";
import { sniffOgg, openOgg, readOgg, seekOgg } from "../../ogg-demux/src/index.js";
import { sniffWav, openWav, readWav, seekWav } from "../../wav-demux/src/index.js";
import { sniffTs, openTs, readTs, seekTs } from "../../ts-demux/src/index.js";
import { sniffFlac, openFlac, readFlac, seekFlac } from "../../flac-demux/src/index.js";
import { id3v2Size as flacId3Size } from "../../flac-demux/src/frames.js";
import { colorFromExtradata, mergeColor } from "../../color-meta/src/index.js";

/** Couleur/HDR d'une piste vidéo : conteneur (t.color) + VUI du bitstream
 *  (repli). Idempotent ; sans effet sur l'audio. */
function enrichColor(t) {
  if (t.ffCodecType !== AVMEDIA_TYPE_VIDEO) return;
  const vui = colorFromExtradata(t.family, t.extradata ?? t.codecPrivate);
  const col = mergeColor(t.color, vui);
  if (col) t.color = col;
  else delete t.color;
}

export async function ff_init_decoder(codec_id, codecpar) {
  const name = avcodec_get_name(Number(codec_id));
  if (name !== "hevc") {
    if (name === "ac3" || name === "eac3") {
      const ctx = await SW.createEAC3Session(codecpar?.family ? codecpar : { ...codecpar, family: name });
      console.log("[sw-dec] software audio decoder enabled (WASM FFmpeg)");
      return [null, ctx, {}, {}];
    }
    if (name === "dts") {
      const ctx = await SW.createDCASession(codecpar?.family ? codecpar : { ...codecpar, family: name });
      console.log("[sw-dec] software audio decoder enabled (WASM FFmpeg)");
      return [null, ctx, {}, {}];
    }
    if (name === "truehd") {
      const ctx = await SW.createTRUEHDSession(codecpar?.family ? codecpar : { ...codecpar, family: name });
      console.log("[sw-dec] software audio decoder enabled (WASM FFmpeg)");
      return [null, ctx, {}, {}];
    }
    if (name === "pcm") {
      const cp = codecpar ?? {};
      const ctx = await SW.createPCMSession({
        channels: Number(cp.channels ?? cp.channelCount ?? 0),
        sampleRate: Number(cp.sample_rate ?? cp.sampleRate ?? 0),
        bits: Number(cp.bitsPerSample ?? 0),
        isFloat: !!cp.isFloat,
        isBigEndian: !!cp.isBigEndian,
      });
      console.log("[sw-dec] software PCM bridge enabled");
      return [null, ctx, {}, {}];
    }
    if (name === "mp4v" || name === "h263" || name === "msmpeg4v1" ||
        name === "msmpeg4v2" || name === "msmpeg4v3" || name === "mjpeg") {      // Famille MPEG-4 ASP et cousins (XVID/DIVX/H.263/DivX3/MJPEG).
      // Noms décodeurs FFmpeg (le v3 s'enregistre "msmpeg4", particularité).
      // MKV VFW : le fourcc réel est dans le BITMAPINFOHEADER (priv+16).
      const DECODERS = { mp4v: "mpeg4", msmpeg4v3: "msmpeg4" };
      let decoder = DECODERS[name] ?? name;
      try {
        const priv = codecpar?.codecPrivate ?? codecpar?.extradata;
        const cid = codecpar?.codecId ?? "";
        if (name === "mp4v" && String(cid).startsWith("V_MS/VFW") && priv?.length >= 20) {
          const fcc = String.fromCharCode(priv[16], priv[17], priv[18], priv[19]);
          if (fcc === "DIV3" || fcc === "MP43" || fcc === "MPG3") decoder = "msmpeg4v3";
          else if (fcc === "DIV4" || fcc === "MP42") decoder = "msmpeg4v2";
          else if (fcc === "DIV2" || fcc === "MP41") decoder = "msmpeg4v1";
        }
      } catch {}
      const ctx = await SW.createMP4VSession(codecpar, decoder);
      console.log(`[sw-dec] software decoder ${decoder} enabled (WASM FFmpeg)`);
      return [null, ctx, {}, {}];
    }
    if (name === "mpeg2video") {
      // MPEG-1/2 (DVD, TV, TS) : jamais supporté WebCodecs.
      const decoder = "mpeg2video";
      const ctx = await SW.createMPEG2Session(codecpar, decoder);
      console.log(`[sw-dec] software decoder ${decoder} enabled (WASM FFmpeg)`);
      return [null, ctx, {}, {}];
    }
    if (name === "aac") {
      const ctx = await SW.createAACSession(codecpar);
      console.log("[sw-dec] software AAC decoder enabled (WASM FFmpeg)");
      return [null, ctx, {}, {}];
    }
    if (name === "opus") {
      const ctx = await SW.createOpusSession(codecpar);
      console.log("[sw-dec] software Opus decoder enabled (WASM FFmpeg)");
      return [null, ctx, {}, {}];
    }
    if (name === "h264") {
      const ctx = await SW.createH264Session(codecpar);
      console.log("[sw-dec] software H.264 decoder enabled (WASM FFmpeg)");
      return [null, ctx, {}, {}];
    }
    throw new Error(`SW fallback non migré pour ${name} (Phase 4 : HEVC + (E)AC3/DTS/TrueHD + PCM + MPEG-4/H.263/MJPEG/MPEG-2 + AAC/Opus/H.264)`);
  }
  const ctx = await SW.createHEVCSession(codecpar);
  console.log("[sw-dec] libde265: HEVC software decoding enabled (WASM)");
  return [null, ctx, {}, {}];
}
export async function ff_decode_multi(ctx, _packet, _frame, packets) {
  if (!ctx?.decode) throw new Error("ff_decode_multi : contexte SW invalide");
  const out = [];
  for (const p of packets ?? []) {
    if (!p?.data || !p.data.length) continue;
    const ptsUs = p.pts == null || p.pts < 0
      ? 0
      : Math.round((Number(p.pts) * (p.time_base_num ?? 1)) / (p.time_base_den ?? 1e9) * 1e6);
    const frames = ctx.decode(p.data, ptsUs);
    for (const f of frames) out.push(f);
  }
  return out;
}
export async function ff_free_decoder(ctx) {
  ctx?.destroy?.();
  return ctx ?? null;
}
export async function avcodec_flush_buffers(ctx) {
  ctx?.reset?.();
  return ctx ?? null;
}
export async function laFrameToVideoFrame() {
  throw new Error("SW fallback libav : Phase 4 — non migré (WebCodecs uniquement pour l'instant)");
}
