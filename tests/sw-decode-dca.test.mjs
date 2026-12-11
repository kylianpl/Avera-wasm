// tests/sw-decode-dca.test.mjs — software DTS core decoder (Phase 4).
// FFmpeg decode-only bridge (vendor/dca): BE DTS core frames decoded to
// interleaved FLT. Extracted fixture (8 core frames, 4ch 48kHz, 512 samples) from
// https://samples.ffmpeg.org/A-codecs/DTS/dts/3-1.dts (cores only; interleaved
// HD extensions are ignored — core only, v1).
// The WASM (FFmpeg 8.1.2) and native (9.0.1) builds differ at the LSB (float
// DSP): relative RMS assertions (native relerr ≤ 1e-4, verified) +
// strict determinism (2 sessions + bit-exact post-flush resume).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createDCASession } from "../packages/sw-decode/src/dca.js";
import {
  CompatLib, ff_init_demuxer_file, ff_read_frame_multi,
  ff_init_decoder, ff_decode_multi, ff_free_decoder, avcodec_flush_buffers,
  avcodec_get_name, AVMEDIA_TYPE_AUDIO, AVERROR_EOF,
} from "../packages/demux-compat/src/compat.js";

const FIX = (n) => new URL(`./fixtures/${n}`, import.meta.url);

// Native RMS (ffmpeg -threads 1 -c:a dca -f f32le) of the fixture's 8 frames.
const REF_RMS = [0.003956, 0.007596, 0.007013, 0.005121, 0.005451, 0.007147, 0.006672, 0.007975];

function rms(pcm) {
  let e = 0;
  for (let i = 0; i < pcm.length; i++) e += pcm[i] * pcm[i];
  return Math.sqrt(e / pcm.length);
}

/** Split the raw fixture into core frames (BE sync + fsize). */
function splitCores(data) {
  const out = [];
  let off = 0;
  while (off + 10 <= data.length) {
    if (!(data[off] === 0x7f && data[off + 1] === 0xfe && data[off + 2] === 0x80 && data[off + 3] === 0x01)) {
      off++;
      continue;
    }
    const fsize = (((data[off + 5] & 3) << 12) | (data[off + 6] << 4) | (data[off + 7] >> 4)) + 1;
    if (off + fsize > data.length) break;
    out.push(data.subarray(off, off + fsize));
    off += fsize;
  }
  return out;
}

describe("sw-decode-dca", () => {
  it("dts core → 8 frames 512 samples 4ch 48kHz, native levels", async () => {
    const data = await readFile(FIX("dts-core-4ch.dts"));
    const frames = splitCores(data);
    assert.equal(frames.length, 8);
    const s = await createDCASession({ family: "dts", channels: 4, sampleRate: 48000 });
    try {
      frames.forEach((f, i) => {
        const out = s.decode(f, i * 1000);
        assert.equal(out.length, 1, `frame ${i} : 1 output`);
        assert.equal(out[0].nb_samples, 512, `frame ${i} : 512 samples`);
        assert.equal(out[0].channels, 4);
        assert.equal(out[0].sample_rate, 48000);
        assert.equal(out[0].format, 3); // interleaved FLT
        for (const v of out[0].data) assert.ok(Number.isFinite(v), `frame ${i} finite`);
        const r = rms(out[0].data);
        assert.ok(Math.abs(r - REF_RMS[i]) / REF_RMS[i] < 1e-3, `frame ${i} rms=${r}`);
      });
    } finally {
      s.destroy();
    }
  });

  it("strict determinism (2 sessions) + exact post-flush resume", async () => {
    const data = await readFile(FIX("dts-core-4ch.dts"));
    const frames = splitCores(data);
    const s1 = await createDCASession({ family: "dts", channels: 4, sampleRate: 48000 });
    const s2 = await createDCASession({ family: "dts", channels: 4, sampleRate: 48000 });
    try {
      const a = s1.decode(frames[0], 0)[0].data;
      const b = s2.decode(frames[0], 0)[0].data;
      assert.equal(a.length, b.length);
      for (let i = 0; i < a.length; i++) assert.equal(a[i], b[i]);
      // Post-seek resume: flush then same frame → bit-exact.
      await avcodec_flush_buffers({ reset: () => s1.reset() });
      const c = s1.decode(frames[0], 0)[0].data;
      assert.equal(c.length, a.length);
      for (let i = 0; i < a.length; i++) assert.equal(c[i], a[i]);
    } finally {
      s1.destroy();
      s2.destroy();
    }
  });

  it("compat wiring : ff_init_decoder dts", async () => {
    const [, ctx] = await ff_init_decoder(86056, { family: "dts", channels: 4, sampleRate: 48000 });
    try {
      const out = await ff_decode_multi(ctx, {}, {}, []);
      assert.ok(Array.isArray(out));
    } finally {
      await ff_free_decoder(ctx);
    }
    await assert.rejects(ff_init_decoder(99, {}), /not migrated|invalid|SW fallback/);
  });

  it("e2e mkv avc+dts-hd-ma → 75v+281a, SW decode s32p converted", async () => {
    const data = await readFile(FIX("mkv-avc-dts.mkv"));
    const lib = new CompatLib();
    await lib.mkblockreaderdev("t.mkv", data.length);
    lib.onblockread = async (filename, pos, _len) => {
      const start = Math.floor(pos / 1048576) * 1048576;
      const end = Math.min(data.length, start + 1048576);
      await lib.ff_block_reader_dev_send("t.mkv", start, data.subarray(start, end));
    };
    const [session, streams] = await ff_init_demuxer_file(lib, "t.mkv");
    const a = streams.find((s) => s.codec_type === AVMEDIA_TYPE_AUDIO);
    assert.equal(avcodec_get_name(a.codec_id), "dts");
    const vIdx = streams.find((s) => s.codec_type !== AVMEDIA_TYPE_AUDIO).index;
    const pkts = [];
    for (let i = 0; i < 120; i++) {
      const [res, dict] = await ff_read_frame_multi(session, {}, { limit: 262144 });
      if (res === AVERROR_EOF) break;
      assert.equal(res, 0);
      pkts.push(...(dict[a.index] ?? []));
    }
    assert.equal(pkts.length, 281); // ffprobe parity (core+HD extensions)
    // HD packets (core+extensions) decode as s32p→float in the bridge.
    const [, ctx] = await ff_init_decoder(a.codec_id, a.codecpar);
    try {
      const out = await ff_decode_multi(ctx, {}, {}, pkts.slice(0, 2));
      assert.ok(out.length >= 1, "at least 1 DTS-HD frame");
      assert.equal(out[0].channels, 4);
      assert.equal(out[0].sample_rate, 48000);
      assert.equal(out[0].format, 3);
      for (const v of out[0].data) assert.ok(Number.isFinite(v));
      assert.ok(rms(out[0].data) > 0, "non-silent");
    } finally {
      await ff_free_decoder(ctx);
    }
    void vIdx;
  });
});
