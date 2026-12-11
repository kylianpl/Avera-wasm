// Matroska ASS payload helpers: zlib ContentEncoding + polyglot headers.
import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import {
  looksZlib, inflateIfZlib, inflateZlibSync, sanitizeAssHeader,
} from "../packages/sub-decode/src/ass-zlib.js";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);

test("looksZlib distinguishes zlib from plain text", () => {
  assert.equal(looksZlib(deflateSync(Buffer.from("hello"))), true);
  assert.equal(looksZlib(enc("[Script Info]\n")), false);
  assert.equal(looksZlib(new Uint8Array(0)), false);
});

test("inflateIfZlib round-trips a compressed ASS event", async () => {
  const raw = "299,20,f4,,0,0,0,,{\\p1}m 0 180 l 0 360 l 480 360 l 480 0 l 0 0{\\p0}";
  const packed = new Uint8Array(deflateSync(Buffer.from(raw)));
  const out = await inflateIfZlib(packed);
  assert.equal(dec(out), raw);
});

test("inflateZlibSync round-trips a compressed ASS event", () => {
  const raw = "300,20,f0,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}";
  const packed = new Uint8Array(deflateSync(Buffer.from(raw)));
  assert.equal(dec(inflateZlibSync(packed)), raw);
  const plain = enc(raw);
  assert.equal(inflateZlibSync(plain), plain);
});

test("inflateIfZlib passes plain data through untouched", async () => {
  const raw = enc("Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,hi");
  const out = await inflateIfZlib(raw);
  assert.equal(out, raw);
});

test("sanitizeAssHeader drops the audiov2 base64 line and keeps ASS sections", () => {
  const big = "A".repeat(20000);
  const header =
    "[Script Info]\r\n" +
    "ScriptType: v4.00+\r\n" +
    "PlayResX: 480\r\n" +
    `audiov2: ${big}\r\n` +
    "SELF_PATH=whatever\r\n" +
    "\r\n" +
    "[V4+ Styles]\r\n" +
    "Format: Name, Fontname, Fontsize\r\n" +
    "Style: f4,Arial,20\r\n" +
    "\r\n" +
    "[Events]\r\n" +
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\n" +
    "Comment: 1200,0:00:05.00,0:00:10.00,DebugText,,0,0,0,,hello\r\n";
  const out = sanitizeAssHeader(enc(header));
  const text = dec(out);
  assert.ok(out.length < header.length, "header shrank");
  assert.ok(!text.includes("audiov2:"), "audiov2 removed");
  assert.ok(!text.includes("AAAA"), "base64 removed");
  assert.ok(text.includes("[Script Info]"), "script info kept");
  assert.ok(text.includes("PlayResX: 480"), "playres kept");
  assert.ok(text.includes("[V4+ Styles]"), "styles kept");
  assert.ok(text.includes("Style: f4,Arial,20"), "style kept");
  assert.ok(text.includes("[Events]"), "events kept");
  assert.ok(text.includes("Comment: 1200"), "header events kept");
});

test("sanitizeAssHeader drops an oversized line without the audiov2 prefix", () => {
  const huge = "B".repeat(1024 * 1024 + 10);
  const header = `[Script Info]\npayload: ${huge}\n[Events]\nFormat: Layer\n`;
  const text = dec(sanitizeAssHeader(enc(header)));
  assert.ok(!text.includes("BBBB"), "oversized payload removed");
  assert.ok(text.includes("[Script Info]") && text.includes("[Events]"));
});

test("sanitizeAssHeader leaves a clean header byte-identical", () => {
  const header = "[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer\n";
  const bytes = enc(header);
  const out = sanitizeAssHeader(bytes);
  assert.equal(out, bytes);
});
