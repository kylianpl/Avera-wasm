// packages/sub-decode/src/index.js — home-grown text subtitle parsers.
// SRT (MKV: verbatim text), ASS (MKV: `ReadOrder,Layer,Style,…` without
// the "Dialogue:" prefix, Block timing), tx3g/mov_text (MP4: u16 length
// + text + optional boxes; empty sample = clear).
// Output: plain text (\n) — HTML escaping and layout are the
// UI's job (never HTML here). ASS styles/colors/positions:
// ignored in v1 (text only, documented).

const td = new TextDecoder("utf-8", { fatal: false });

/** Bytes → text (possible BOM stripped, line endings normalized, trimmed). */
export function bytesToText(data) {
  let s = td.decode(data ?? new Uint8Array(0));
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return s.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "");
}

/** Strip SRT tags (<i>, <b>, <u>, <font…>) and SSA braces. */
export function stripSrtTags(text) {
  return String(text ?? "")
    .replace(/<[^<>]*>/g, "")
    .replace(/\{[^}]*\}/g, "");
}

/** SRT packet (MKV) → plain text. */
export function parseSrtPacket(data) {
  return stripSrtTags(bytesToText(data));
}

/** Strip ASS overrides ({\\b1}…) and convert \N to \n. */
export function stripAssOverrides(text) {
  return String(text ?? "")
    .replace(/\{[^}]*\}/g, "")
    .replace(/\\N/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\h/g, " ");
}

/** ASS packet (MKV: 8 header commas then text) → plain text.
 * A real ASS/SSA packet always has 8 fields before the text. Packets
 * without a header are ignored: some "polyglot" files (ASS + base64 audio,
 * shell scripts, etc.) store arbitrary lines in the track
 * and displaying them produced unreadable binary. */
export function parseAssPacket(data) {
  const raw = bytesToText(data);
  let commas = 0, cut = -1;
  for (let i = 0; i < raw.length && commas < 8; i++) {
    if (raw[i] === ",") {
      commas++;
      if (commas === 8) cut = i + 1;
    }
  }
  if (cut < 0) return "";
  const text = raw.slice(cut);
  // Reject binary/control payloads that are not ASS text.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(text)) return "";
  // ASS drawing mode ({\p1}...): these are vector commands, not
  // text. Without a full libass engine, displaying them would give "m 240.9
  // 151.7 b ...". We ignore them (vector rendering remains in #24).
  if (/^\s*\{[^}]*\\p[1-9]/.test(text)) return "";
  return stripAssOverrides(text);
}

/** ASS variant that keeps simple styles (color, bold, italic,
 * underline) per text segment. Positions/vector rendering remain out of
 * scope. */
export function parseAssStyledPacket(data) {
  const raw = bytesToText(data);
  let commas = 0, cut = -1;
  for (let i = 0; i < raw.length && commas < 8; i++) {
    if (raw[i] === ",") {
      commas++;
      if (commas === 8) cut = i + 1;
    }
  }
  if (cut < 0) return "";
  const rawText = raw.slice(cut);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(rawText)) return "";
  if (/\\p[1-9]/.test(rawText)) return "";

  const runs = [];
  let buf = "";
  let style = {};
  const flush = () => {
    if (!buf) return;
    runs.push({ text: buf, style: { ...style } });
    buf = "";
  };
  const applyTags = (tags) => {
    for (const m of tags.matchAll(/\\1?c&H([0-9a-fA-F]{6,8})&/g)) {
      const hex = m[1].slice(-6);
      const b = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const r = parseInt(hex.slice(4, 6), 16);
      style.color = `rgb(${r}, ${g}, ${b})`;
    }
    if (/\\b1(?!\d)/.test(tags)) style.bold = true;
    if (/\\b0(?!\d)/.test(tags)) style.bold = false;
    if (/\\i1(?!\d)/.test(tags)) style.italic = true;
    if (/\\i0(?!\d)/.test(tags)) style.italic = false;
    if (/\\u1(?!\d)/.test(tags)) style.underline = true;
    if (/\\u0(?!\d)/.test(tags)) style.underline = false;
    const fs = tags.match(/\\fs(\d+)/);
    if (fs) style.fontSize = Number(fs[1]);
    const an = tags.match(/\\an([1-9])/);
    if (an) style.align = Number(an[1]);
  };
  for (const part of rawText.split(/(\{[^}]*\})/)) {
    if (!part) continue;
    if (part.startsWith("{") && part.endsWith("}")) {
      flush();
      applyTags(part.slice(1, -1));
    } else {
      buf += part
        .replace(/\\N/g, "\n")
        .replace(/\\n/g, "\n")
        .replace(/\\h/g, " ");
    }
  }
  flush();
  const text = runs.map((r) => r.text).join("").trim();
  if (!text) return "";
  return { text, style: runs[0]?.style ?? {}, runs };
}

/** tx3g sample (MP4) → plain text, or null if empty/clear.
 * Layout: u16BE length + UTF-8 text + boxes (styl, …) ignored. */
export function parseTx3gSample(data) {
  if (!data || data.length < 2) return null;
  const len = (data[0] << 8) | data[1];
  if (len === 0) return null; // empty sample: clears the display
  if (2 + len > data.length) return null; // truncated: ignored (no boom)
  return stripSrtTags(bytesToText(data.subarray(2, 2 + len)));
}

/** Build a cue { startNs, endNs, text } from a demuxed packet
 * (pts/duration in ns) + parsed text. null if the text is empty/blank. */
export function packetToCue(pkt, parsed) {
  const text = typeof parsed === "object" && parsed !== null ? parsed.text : parsed;
  const t = String(text ?? "").trim();
  if (!t) return null;
  const start = Math.max(0, Number(pkt.pts) || 0);
  const end = start + Math.max(0, Number(pkt.duration) || 0);
  if (!(end > start)) return null;
  const cue = { startNs: start, endNs: end, text: t };
  const style = typeof parsed === "object" && parsed !== null ? parsed.style : null;
  if (style && Object.keys(style).length) cue.style = style;
  if (typeof parsed === "object" && parsed?.runs?.length) cue.runs = parsed.runs;
  return cue;
}

export { sanitizeAssHeader, inflateIfZlib, looksZlib } from "./ass-zlib.js";
