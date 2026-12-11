// tests/sw-decode-truehd.test.mjs — software TrueHD/MLP decoder (Phase 4).
// FFmpeg decode-only bridge (vendor/truehd): TrueHD units decoded to interleaved
// FLT. Stream-copied fixture (3s, 6ch 48kHz, 40 samples/unit) from
// https://kytech.fr/sample-video-files/jellyfish-140-mbps-4k-uhd-hevc-10bit.mkv
// (the `codec_0` 6-channel case that motivated the support).
// The WASM (FFmpeg 8.1.2) and native (9.0.1) builds differ at the LSB (float
// DSP): relative RMS assertions (native relerr ≤ 1e-4, verified) +
// strict determinism (2 sessions + bit-exact post-flush resume).
// E2E: MKV demux (3599 packets, ffprobe parity) + seek + browser.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createTRUEHDSession } from "../packages/sw-decode/src/truehd.js";
import {
  CompatLib, ff_init_demuxer_file, ff_read_frame_multi, av_seek_frame,
  ff_copyout_codecpar, ff_init_decoder, ff_decode_multi, ff_free_decoder,
  avcodec_flush_buffers, avcodec_get_name,
  AVMEDIA_TYPE_AUDIO, AVERROR_EOF,
} from "../packages/demux-compat/src/compat.js";

const FIX = (n) => new URL(`./fixtures/${n}`, import.meta.url);

// Native RMS (ffmpeg -threads 1 -c:a truehd -f f32le) for a selection of units.
const REF_RMS = { 0: 0.048084, 1: 0.056844, 100: 0.078515, 1000: 0.089717, 3598: 0.064915 };

function rms(pcm) {
  let e = 0;
  for (let i = 0; i < pcm.length; i++) e += pcm[i] * pcm[i];
  return Math.sqrt(e / pcm.length);
}

async function openMka() {
  const data = await readFile(FIX("mka-truehd.mka"));
  const lib = new CompatLib();
  await lib.mkblockreaderdev("t.mka", data.length);
  lib.onblockread = async (filename, pos, _len) => {
    const start = Math.floor(pos / 1048576) * 1048576;
    const end = Math.min(data.length, start + 1048576);
    await lib.ff_block_reader_dev_send("t.mka", start, data.subarray(start, end));
  };
  const [session, streams] = await ff_init_demuxer_file(lib, "t.mka");
  return { session, streams };
}

async function readAllAudio(session, aIdx) {
  const out = [];
  for (let i = 0; i < 120; i++) {
    const [res, dict] = await ff_read_frame_multi(session, {}, { limit: 262144 });
    if (res === AVERROR_EOF) break;
    assert.equal(res, 0);
    out.push(...(dict[aIdx] ?? []));
  }
  return out;
}

describe("sw-decode-truehd", () => {
  it("demux mka → 3599 truehd packets 6ch 48kHz (ffprobe parity)", async () => {
    const { session, streams } = await openMka();
    assert.equal(session.kind, "mkv");
    assert.equal(streams.length, 1);
    const a = streams[0];
    assert.equal(a.codec_type, AVMEDIA_TYPE_AUDIO);
    assert.equal(avcodec_get_name(a.codec_id), "truehd");
    const cp = await ff_copyout_codecpar(a.codecpar);
    assert.equal(cp.sample_rate, 48000);
    assert.equal(cp.channels, 6);
    const pkts = await readAllAudio(session, 0);
    assert.equal(pkts.length, 3599);
    assert.equal(pkts[0].pts, 0);
    for (let i = 1; i < pkts.length; i++) assert.ok(pkts[i].pts >= pkts[i - 1].pts);
    const [res] = await ff_read_frame_multi(session, {}, { limit: 262144 });
    assert.equal(res, AVERROR_EOF);
  });

  it("decode → 40 samples/unit, native levels, continuous seek", async () => {
    const { session, streams } = await openMka();
    const full = await readAllAudio(session, 0);
    // SEQUENTIAL decoding from 0 (the decoder requires the major sync,
    // every 16 units: like a keyframe — jumping directly to a
    // minor unit outputs nothing until the next major sync).
    const s = await createTRUEHDSession({ family: "truehd", channels: 6, sampleRate: 48000 });
    const outs = [];
    try {
      let t = 0;
      for (const p of full) {
        const out = s.decode(p.data, t);
        assert.equal(out.length, 1);
        outs.push(out[0]);
        t += 1000;
      }
    } finally {
      s.destroy();
    }
    assert.equal(outs.length, 3599);
    for (const [i, ref] of [[0, 0], [1, 1], [100, 100], [1000, 1000], [3598, 3598]]) {
      const o = outs[i];
      assert.equal(o.nb_samples, 40, `unit ${i} : 40 samples`);
      assert.equal(o.channels, 6);
      assert.equal(o.sample_rate, 48000);
      assert.equal(o.format, 3); // interleaved FLT
      for (const v of o.data) assert.ok(Number.isFinite(v), `unit ${i} finite`);
      const r = rms(o.data);
      assert.ok(Math.abs(r - REF_RMS[ref]) / REF_RMS[ref] < 1e-3, `unit ${i} rms=${r}`);
    }
    // Seek + exact continuity to the end.
    assert.equal(await av_seek_frame(session, 0, 1500000000n, 0, 0), 0);
    const q = await readAllAudio(session, 0);
    assert.ok(q.length > 0 && q[0].pts <= 1500000000, `q0=${q[0]?.pts}`);
    assert.equal(q[q.length - 1].pts, full[full.length - 1].pts);
    const before = full.filter((p) => p.pts < q[0].pts).length;
    assert.equal(before + q.length, full.length);
  });

  it("strict determinism (2 sessions) + exact post-flush resume", async () => {
    const { session } = await openMka();
    const full = await readAllAudio(session, 0);
    const dec11 = async (s) => {
      const outs = [];
      let t = 0;
      for (const p of full.slice(0, 11)) {
        const out = s.decode(p.data, t);
        assert.equal(out.length, 1);
        outs.push(out[0].data);
        t += 1000;
      }
      return outs;
    };
    const s1 = await createTRUEHDSession({ family: "truehd", channels: 6, sampleRate: 48000 });
    const s2 = await createTRUEHDSession({ family: "truehd", channels: 6, sampleRate: 48000 });
    try {
      const a = await dec11(s1);
      const b = await dec11(s2);
      assert.equal(a.length, b.length);
      for (let i = 0; i < a.length; i++) {
        assert.equal(a[i].length, b[i].length);
        for (let k = 0; k < a[i].length; k++) assert.equal(a[i][k], b[i][k]);
      }
      // Post-seek resume: flush then restart at the major sync (unit 0).
      await avcodec_flush_buffers({ reset: () => s1.reset() });
      const c = await dec11(s1);
      assert.equal(c.length, a.length);
      for (let i = 0; i < a.length; i++) {
        for (let k = 0; k < a[i].length; k++) assert.equal(c[i][k], a[i][k]);
      }
    } finally {
      s1.destroy();
      s2.destroy();
    }
  });

  it("compat wiring : ff_init_decoder truehd", async () => {
    const [, ctx] = await ff_init_decoder(86060, { family: "truehd", channels: 6, sampleRate: 48000 });
    try {
      const out = await ff_decode_multi(ctx, {}, {}, []);
      assert.ok(Array.isArray(out));
    } finally {
      await ff_free_decoder(ctx);
    }
  });
});
