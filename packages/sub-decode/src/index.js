// packages/sub-decode/src/index.js — parsers de sous-titres texte maison.
// SRT (MKV : texte verbatim), ASS (MKV : `ReadOrder,Layer,Style,…` sans
// préfixe "Dialogue:", timing du Block), tx3g/mov_text (MP4 : u16 longueur
// + texte + boîtes optionnelles ; échantillon vide = effacement).
// Sortie : texte brut (\n) — l'échappement HTML et la mise en page sont du
// ressort de l'UI (jamais de HTML ici). Styles/couleurs/positions ASS :
// ignorés v1 (texte seul, documenté).

const td = new TextDecoder("utf-8", { fatal: false });

/** Octets → texte (BOM éventuel retiré, fins de ligne normalisées, rogné). */
export function bytesToText(data) {
  let s = td.decode(data ?? new Uint8Array(0));
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return s.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "");
}

/** Retire les balises SRT (<i>, <b>, <u>, <font…>) et accolades SSA. */
export function stripSrtTags(text) {
  return String(text ?? "")
    .replace(/<[^<>]*>/g, "")
    .replace(/\{[^}]*\}/g, "");
}

/** Paquet SRT (MKV) → texte brut. */
export function parseSrtPacket(data) {
  return stripSrtTags(bytesToText(data));
}

/** Retire les overrides ASS ({\\b1}…) et convertit \N en \n. */
export function stripAssOverrides(text) {
  return String(text ?? "")
    .replace(/\{[^}]*\}/g, "")
    .replace(/\\N/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\h/g, " ");
}

/** Paquet ASS (MKV : 8 virgules d'en-tête puis texte) → texte brut.
 * Un vrai paquet ASS/SSA a toujours 8 champs avant le texte. Les paquets
 * sans en-tête sont ignorés : certains fichiers « polyglotte » (ASS + audio
 * base64, scripts shell, etc.) stockent des lignes arbitraires dans la piste
 * et les afficher produisait du binaire illisible. */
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
  // Refuse les charges binaires/contrôles qui ne sont pas du texte ASS.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(text)) return "";
  // Mode dessin ASS ({\p1}...) : ce sont des commandes vectorielles, pas du
  // texte. Sans moteur libass complet, les afficher donnerait « m 240.9
  // 151.7 b ... ». On les ignore (le rendu vectoriel reste dans #24).
  if (/^\s*\{[^}]*\\p[1-9]/.test(text)) return "";
  return stripAssOverrides(text);
}

/** Variante ASS qui conserve les styles simples (couleur, gras, italique,
 * souligné) par segment de texte. Les positions/vectoriel restent hors
 * périmètre. */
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

/** Échantillon tx3g (MP4) → texte brut, ou null si vide/effacement.
 * Layout : u16BE longueur + texte UTF-8 + boîtes (styl, …) ignorées. */
export function parseTx3gSample(data) {
  if (!data || data.length < 2) return null;
  const len = (data[0] << 8) | data[1];
  if (len === 0) return null; // échantillon vide : efface l'affichage
  if (2 + len > data.length) return null; // tronqué : ignoré (pas d'boom)
  return stripSrtTags(bytesToText(data.subarray(2, 2 + len)));
}

/** Fabrique un cue { startNs, endNs, text } depuis un paquet démuxé
 * (pts/duration en ns) + texte parsé. null si texte vide/blanc. */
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
