// Validate libass and bitmap subtitle decoders with the committed fixtures.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  CompatLib, ff_init_demuxer_file, ff_read_frame_multi, AVERROR_EOF,
} from "../packages/demux-compat/src/compat.js";
import {
  createLibassRenderer, createBitmapSubtitleSession,
} from "../packages/sw-decode/src/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = (n) => join(root, "tests", "fixtures", n);

async function openMedia(path) {
  const data = await readFile(path);
  const lib = new CompatLib();
  await lib.mkblockreaderdev("x", data.length);
  lib.onblockread = async (n, p) => {
    const start = Math.floor(p / 1048576) * 1048576;
    await lib.ff_block_reader_dev_send(n, start, data.subarray(start, Math.min(data.length, start + 1048576)));
  };
  const [session, streams] = await ff_init_demuxer_file(lib, "x");
  return { session, streams };
}

async function subtitlePackets(path, family) {
  const { session, streams } = await openMedia(path);
  const sub = streams.find((s) => s.codec_type === 3 && (!family || s.codecpar.family === family));
  const packets = [];
  for (let i = 0; i < 60; i++) {
    const [res, dict] = await ff_read_frame_multi(session, {}, { limit: 262144 });
    if (res === AVERROR_EOF) break;
    packets.push(...(dict[sub.index] ?? []));
  }
  return { packets, sub, streams };
}

test("libass: renders a positioned ASS event", async () => {
  const font = await readFile(FIX("../../app/fonts/LiberationSans-Regular.ttf"));
  const r = await createLibassRenderer(320, 180);
  try {
    r.addFont("LiberationSans-Regular.ttf", font);
    r.setFonts();
    r.header(new TextEncoder().encode(
      "[Script Info]\nScriptType: v4.00+\nPlayResX: 320\nPlayResY: 180\n\n" +
      "[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n" +
      "Style: Default,Liberation Sans,24,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1\n\n" +
      "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n",
    ));
    r.chunk("0,0,Default,,0,0,0,,{\\pos(100,50)}Hello libass", 1000, 3000);
    const f = r.render(1500);
    assert.ok(f?.data, "frame rendered");
    let ink = 0;
    for (let i = 3; i < f.data.length; i += 4) if (f.data[i]) ink++;
    assert.ok(ink > 20, `visible pixels: ${ink}`);
  } finally {
    r.destroy();
  }
});

for (const [name, family] of [["mkv-pgs.mkv", "pgs"], ["mkv-vobsub.mkv", "vobsub"]]) {
  test(`bitmap ${family}: decodes a cue`, async () => {
    const { packets, sub } = await subtitlePackets(FIX(name), family);
    assert.ok(packets.length > 0, `${name}: packets`);
    const dec = await createBitmapSubtitleSession({
      family,
      width: Number(sub.codecpar.width ?? 1280),
      height: Number(sub.codecpar.height ?? 720),
    });
    try {
      let bmp = null;
      for (const p of packets) {
        bmp = await dec.decode(p.data);
        if (bmp) break;
      }
      assert.ok(bmp && bmp.w > 0 && bmp.h > 0, `${name}: bitmap`);
      let ink = 0;
      for (let i = 3; i < bmp.data.length; i += 4) if (bmp.data[i]) ink++;
      assert.ok(ink > 20, `${name}: visible pixels: ${ink}`);
    } finally {
      dec.destroy();
    }
  });
}
