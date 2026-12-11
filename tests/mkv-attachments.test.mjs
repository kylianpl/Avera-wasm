// Matroska Attachments parser (embedded ASS fonts).
import test from "node:test";
import assert from "node:assert/strict";
import { parseAttachments } from "../packages/mkv-demux/src/ebml.js";

const enc = (s) => new TextEncoder().encode(s);

function idBytes(id) {
  if (id > 0xffffff) return [(id >>> 24) & 255, (id >>> 16) & 255, (id >>> 8) & 255, id & 255];
  if (id > 0xffff) return [(id >>> 16) & 255, (id >>> 8) & 255, id & 255];
  return [(id >>> 8) & 255, id & 255];
}
function sizeVint(n) {
  if (n < 0x7f) return [0x80 | n];
  if (n < 0x3fff) return [0x40 | (n >> 8), n & 255];
  return [0x20 | (n >> 16), (n >> 8) & 255, n & 255];
}
function elem(id, payload) {
  return new Uint8Array([...idBytes(id), ...sizeVint(payload.length), ...payload]);
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

test("parseAttachments returns embedded font name, mime and bytes", () => {
  const font = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  const attached = concat(
    elem(0x466e, enc("JK Gothic M.ttf")),      // FileName
    elem(0x4660, enc("application/x-truetype-font")), // FileMimeType
    elem(0x465c, font),                       // FileData
    elem(0x46ae, new Uint8Array([1])),        // FileUID
  );
  const payload = concat(elem(0x61a7, attached)); // AttachedFile
  const out = parseAttachments(payload);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, "JK Gothic M.ttf");
  assert.equal(out[0].mime, "application/x-truetype-font");
  assert.deepEqual(Array.from(out[0].data), Array.from(font));
  assert.equal(out[0].uid, 1n);
});

test("parseAttachments keeps several attachments and skips unrelated elements", () => {
  const mk = (name, bytes) => elem(0x61a7, concat(
    elem(0x466e, enc(name)),
    elem(0x4660, enc("application/x-truetype-font")),
    elem(0x465c, new Uint8Array(bytes)),
  ));
  const payload = concat(
    elem(0x467e, enc("description")),
    mk("a.ttf", [1, 2, 3]),
    mk("b.ttf", [4, 5]),
  );
  const out = parseAttachments(payload);
  assert.deepEqual(out.map((a) => a.name), ["a.ttf", "b.ttf"]);
  assert.deepEqual(Array.from(out[1].data), [4, 5]);
});
