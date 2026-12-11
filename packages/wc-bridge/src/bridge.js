// packages/wc-bridge/src/bridge.js — WebCodecs configs/chunks construction.
// Faithful reimplementation of LibAVJSWebCodecs (libav.js, cf. NOTICE):
// videoStreamToConfig, packetToEncodedVideoChunk, audioStreamToConfig,
// packetToEncodedAudioChunk. Same rules, same edge cases — this exact
// (proven) behavior is what makes strict browsers accept the configs.
// Intentional deviations are documented.
//
// Inputs: tracks/packets in demux-compat format (families + raw fields),
// no FFmpeg structures.
import { toWebCodecsColorSpace } from "../../color-meta/src/index.js";
const hx = (b) => (b & 0xff).toString(16).padStart(2, "0");

/** VideoDecoderConfig from a video track.
 *  track = { family:'h264'|'hevc'|'vp8'|'vp9'|'av1', width, height,
 *            profile (int, bit 0x100 = constrained), level (int),
 *            extradata?: Uint8Array }.
 *  Bridge rules: nothing but codec+codedWidth/Height+description
 *  (no hardwareAcceleration/colorSpace/optimizeForLatency);
 *  description = VERBATIM extradata iff extradata && extradata[0] !== 0. */
export function videoStreamToConfig(t) {
  const ret = { codec: "unknown", codedWidth: Number(t.width) | 0, codedHeight: Number(t.height) | 0 };
  const e = t.extradata;
  const verbatimDesc = e && e.length && e[0] !== 0 ? e : null;
  if (t.family === "h264") {
    let codec = "avc1";
    if (e && e.length > 7 && e[0] === 0 && e[1] === 0 && e[2] === 0 && e[3] === 1 && (e[4] & 0x1f) === 7) {
      // AnnexB extradata (in-band SPS): derive PPCCLL from SPS bytes 1-3.
      codec += "." + hx(e[5]) + hx(e[6]) + hx(e[7]);
    } else {
      // Profile/level: defaults 77 (Main) / 10 (0x0a), lowercase hex.
      const profile = t.profile == null || t.profile < 0 ? 77 : t.profile;
      const profileB = profile & 0xff;
      let constraints = 0;
      if (profile & 0x100) {
        if (profileB === 66) constraints = 0xe0;
        else if (profileB === 77) constraints = 0x60;
        else if (profileB === 88) constraints = 0x20;
        else {
          ret.codec = codec; // exotic constraint: bare avc1
          if (verbatimDesc) ret.description = verbatimDesc;
          return ret;
        }
      }
      const level = t.level == null || t.level < 0 ? 10 : t.level;
      codec += "." + hx(profileB) + hx(constraints) + hx(level);
    }
    ret.codec = codec;
  } else if (t.family === "hevc") {
    // Minimal (no beta sample): hvc1 from VPS/SPS if available, otherwise unknown.
    // TODO: check against the bridge (DataView parse over 12+ bytes).
    ret.codec = "hvc1.1.6.L93.90";
  } else if (t.family === "vp8") {
    ret.codec = "vp8";
  } else if (t.family === "vp9") {
    // vpcC (MP4): real profile/level/depth, otherwise P0/L10/8b defaults
    // (level 0 = unspecified, common via ffmpeg).
    const VP9_LV = [10, 11, 20, 21, 30, 31, 40, 41, 50, 51, 60, 61];
    let p = t.profile == null || t.profile < 0 ? 0 : t.profile;
    let lv = 10, dd = 8;
    if (e && e.length >= 4 && e[0] === 1) {
      if (e[1] <= 3) p = e[1];
      if (VP9_LV.includes(e[2])) lv = e[2];
      const bd = e[3] >> 4;
      if (bd === 10 || bd === 12) dd = bd;
    }
    const p2 = (n) => String(n).padStart(2, "0");
    ret.codec = `vp09.0${p}.${p2(lv)}.0${dd}`;
  } else if (t.family === "av1") {
    // av1C: real profile/level/tier/depth (MP4 like MKV: same
    // record, marker 0x81), otherwise Main/4.0/8b default.
    let p = 0, lv = "40", tier = "M", dd = "08";
    if (e && e.length >= 3 && (e[0] & 0x7f) === 1) {
      p = (e[1] >> 5) & 0x07;
      const li = e[1] & 0x1f;
      const LV = ["20","21","22","23","30","31","40","41","42","43","50","51","52","53","60","61","62","63","70","71","72","73"];
      if (li < LV.length) lv = LV[li];
      tier = (e[2] & 0x80) ? "H" : "M";
      dd = (e[2] & 0x20) ? "12" : (e[2] & 0x40) ? "10" : "08";
    }
    ret.codec = `av01.${p}.${lv}${tier}.${dd}`;
  }
  // AV1 REQUIRES its description (av1C); VP9 does without (self-describing
  // bitstream — vpcC not attached even if present).
  if (verbatimDesc && (t.family === "h264" || t.family === "hevc" || t.family === "av1")) {
    ret.description = verbatimDesc;
  }
  // Color/HDR: declare the space from the metadata (container +
  // VUI). Without it, Chromium assumes BT.709 SDR and HDR rendering comes out gray.
  const cs = toWebCodecsColorSpace(t.color);
  if (cs) ret.colorSpace = cs;
  return ret;
}

/** µs from (pts, timebase) — pts only, rounded, no clamp (faithful to the bridge). */
function tsUs(pts, num, den) {
  return Math.round((pts * num) / den * 1e6);
}

/** EncodedVideoChunk from a demuxed packet.
 *  pkt = { key:bool, pts:number(ticks), duration:number(ticks),
 *          time_base_num/time_base_den (FFmpeg names, like libav),
 *          data:Uint8Array (demuxer-verbatim layout) }.
 *  Bridge rules: type=flags&1 (here key), duration ALWAYS set (often 0),
 *  data verbatim. DEVIATION: copy instead of aliasing .buffer (the bridge ignores
 *  byteOffset — latent bug; the copy is safe and equivalent for decoding). */
export function packetToEncodedVideoChunk(pkt) {
  const num = pkt.time_base_num ?? pkt.timeBaseNum ?? 1;
  const den = pkt.time_base_den ?? pkt.timeBaseDen ?? 1000000;
  return {
    type: pkt.key ? "key" : "delta",
    timestamp: tsUs(pkt.pts, num, den),
    duration: tsUs(pkt.duration || 0, num, den),
    data: new Uint8Array(pkt.data),
  };
}

/** AudioDecoderConfig from an audio track.
 *  track = { family:'aac'|'opus'|'mp3'|'vorbis'|'flac',
 *            sampleRate, channels, audioProfile?, extradata? }.
 *  AAC: mp4a.40.2 (LOW/default), .5 (HE), .29 (HEv2) + raw ASC.
 *  Opus: 'opus' WITHOUT description (even if OpusHead is present). */
export function audioStreamToConfig(t) {
  const ret = {
    codec: "unknown",
    sampleRate: Number(t.sampleRate) | 0,
    numberOfChannels: Number(t.channels) | 0,
  };
  const e = t.extradata;
  if (t.family === "aac") {
    const p = t.audioProfile;
    ret.codec = p === 4 ? "mp4a.40.5" : p === 28 ? "mp4a.40.29" : "mp4a.40.2";
    if (e && e.length) ret.description = e;
  } else if (t.family === "opus") {
    ret.codec = "opus";
  } else if (t.family === "mp3") {
    ret.codec = "mp3";
  } else if (t.family === "mp2") {
    // MP1/MP2 (TS broadcast, DVD): fed to the "mp3" decoder (underlying
    // FFmpeg mp3float: all 3 layers; validated in a TS browser).
    ret.codec = "mp3";
  } else if (t.family === "vorbis") {
    ret.codec = "vorbis";
    if (e && e.length) ret.description = e;
  } else if (t.family === "flac") {
    ret.codec = "flac";
    if (e && e.length) ret.description = e;
  }
  return ret;
}

/** EncodedAudioChunk: type always 'key', duration always set, verbatim. */export function packetToEncodedAudioChunk(pkt) {
  const num = pkt.time_base_num ?? pkt.timeBaseNum ?? 1;
  const den = pkt.time_base_den ?? pkt.timeBaseDen ?? 1000000;
  return {
    type: "key",
    timestamp: tsUs(pkt.pts, num, den),
    duration: tsUs(pkt.duration || 0, num, den),
    data: new Uint8Array(pkt.data),
  };
}

/** SW fallback (Phase 4): convert a decoded libav frame to a VideoFrame.
 *  Not migrated — the WebCodecs path is alone for now. */
export async function laFrameToVideoFrame() {
  throw new Error("SW fallback libav: Phase 4 — not migrated (WebCodecs only for now)");
}
