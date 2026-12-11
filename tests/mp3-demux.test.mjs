// tests/mp3-demux.test.mjs — in-house MP3 demuxer.
// Frozen fixtures (ffmpeg libmp3lame, 440Hz sine 48kHz stereo, 3s ;
// mp3-lame-cbr.mp3 : lame CLI 4.0 mono, real LAME tag delay=576/pad=576) :
//   mp3-cbr.mp3 : CBR 128k + ID3v2 (title) + Info frame (skipped, cf. ffprobe)
//   mp3-vbr.mp3 : VBR -q:a 4 + Xing + TOC
//   mp3-lame-cbr.mp3 : CBR 128k + LAME gapless tag (exact duration 3.0s)
//   mp3-unsync.mp3 : unsynchronized ID3v2.3 (stuffed 0xFF, stored size)
//   mp3-unsync2.mp3 : same, unstuffed size (iTunes convention)
// ffprobe counts: 126 packets each (1152 samples/frame, first pts = 0).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  CompatLib, ff_init_demuxer_file, ff_read_frame_multi, av_seek_frame,
  ff_copyout_codecpar, avcodec_get_name, AVFormatContext_duration, AV_TIME_BASE,
  AVMEDIA_TYPE_VIDEO, AVMEDIA_TYPE_AUDIO, AVERROR_EOF,
} from "../packages/demux-compat/src/compat.js";

const FIX = (n) => new URL(`./fixtures/${n}`, import.meta.url);
const FRAME_NS = 24000000; // 1152 samples @48kHz

async function openFile(path) {
  const data = await readFile(path);
  const lib = new CompatLib();
  const name = "test.mp3";
  await lib.mkblockreaderdev(name, data.length);
  lib.onblockread = async (filename, pos, _len) => {
    const start = Math.floor(pos / 1048576) * 1048576;
    const end = Math.min(data.length, start + 1048576);
    await lib.ff_block_reader_dev_send(name, start, data.subarray(start, end));
  };
  const [session, streams] = await ff_init_demuxer_file(lib, name);
  return { lib, session, streams };
}

async function readAll(session, aIdx) {
  const out = [];
  for (let i = 0; i < 50; i++) {
    const [res, dict] = await ff_read_frame_multi(session, {}, { limit: 262144 });
    if (res === AVERROR_EOF) break;
    assert.equal(res, 0);
    out.push(...(dict[aIdx] ?? []));
  }
  return out;
}

describe("mp3-demux", () => {
  it("open CBR → 1 audio track, codecpar, duration 3.024s", async () => {
    const { session, streams } = await openFile(FIX("mp3-cbr.mp3"));
    assert.equal(session.kind, "mp3");
    assert.equal(streams.length, 1);
    assert.ok(!streams.some((s) => s.codec_type === AVMEDIA_TYPE_VIDEO));
    const a = streams[0];
    assert.equal(a.codec_type, AVMEDIA_TYPE_AUDIO);
    assert.equal(avcodec_get_name(a.codec_id), "mp3");
    const cp = await ff_copyout_codecpar(a.codecpar);
    assert.equal(cp.sample_rate, 48000);
    assert.equal(cp.channels, 2);
    const dur = await AVFormatContext_duration(session);
    assert.ok(Math.abs(dur / AV_TIME_BASE - 3.024) < 0.05, `duration=${dur / AV_TIME_BASE}`);
  });

  it("read CBR → 126 packets (ffprobe parity), pts 0..3.0s, Info frame skipped", async () => {
    const { session, streams } = await openFile(FIX("mp3-cbr.mp3"));
    // ID3v2 (80B) + Info frame (384B) skipped: first packet at 464.
    assert.equal(session.mp3.index[0], 464n);
    const a = await readAll(session, 0);
    assert.equal(a.length, 126);
    assert.equal(a[0].pts, 0);
    assert.equal(a[0].dts, 0);
    assert.equal(a[0].duration, FRAME_NS);
    for (let i = 0; i < a.length; i++) {
      assert.equal(a[i].pts, i * FRAME_NS, `packet pts ${i}`);
      assert.equal(a[i].dts, a[i].pts);
      assert.ok(a[i].key);
      assert.ok(a[i].data.length > 0 && a[i].size === a[i].data.length);
      assert.equal(a[i].time_base_den, 1000000000);
    }
    assert.equal(a[125].pts, 3000000000);
    const [res] = await ff_read_frame_multi(session, {}, { limit: 262144 });
    assert.equal(res, AVERROR_EOF);
  });

  it("seek 1.5s CBR → exact frame 62, 64 packets remaining", async () => {
    const { session } = await openFile(FIX("mp3-cbr.mp3"));
    assert.equal(await av_seek_frame(session, 0, 1500000000n, 0, 0), 0);
    const a = await readAll(session, 0);
    assert.equal(a.length, 64);
    assert.equal(a[0].pts, 62 * FRAME_NS);
    for (let i = 1; i < a.length; i++) assert.equal(a[i].pts, a[0].pts + i * FRAME_NS);
  });

  it("VBR → 126 packets, Xing duration, exact seek without estimation", async () => {
    const { session, streams } = await openFile(FIX("mp3-vbr.mp3"));
    assert.equal(session.kind, "mp3");
    assert.ok(session.mp3.xing && session.mp3.xing.toc, "Xing TOC present");
    const dur = await AVFormatContext_duration(session);
    assert.ok(Math.abs(dur / AV_TIME_BASE - 3.024) < 0.05);
    const a = await readAll(session, 0);
    assert.equal(a.length, 126);
    assert.equal(a[0].pts, 0);
    assert.equal(a[125].pts, 3000000000);
    assert.equal(streams.length, 1);
  });

  it("seek VBR (variable sizes) → exact pts", async () => {
    const { session } = await openFile(FIX("mp3-vbr.mp3"));
    assert.equal(await av_seek_frame(session, 0, 2000000000n, 0, 0), 0);
    const a = await readAll(session, 0);
    const idx = Math.floor(2000000000 / FRAME_NS); // 83
    assert.equal(a[0].pts, idx * FRAME_NS);
    assert.equal(a.length, 126 - idx);
  });

  it("seek 0 → resumes at start ; seek past end → EOF", async () => {
    const { session } = await openFile(FIX("mp3-cbr.mp3"));
    await readAll(session, 0);
    assert.equal(await av_seek_frame(session, 0, 0n, 0, 0), 0);
    const [res, dict] = await ff_read_frame_multi(session, {}, { limit: 262144 });
    assert.equal(res, 0);
    assert.equal(dict[0][0].pts, 0);
    assert.equal(await av_seek_frame(session, 0, 999000000000n, 0, 0), 0);
    const [res2] = await ff_read_frame_multi(session, {}, { limit: 262144 });
    assert.equal(res2, AVERROR_EOF);
  });

  it("gapless LAME → exact duration 3.0s, exact end (ref lame --decode)", async () => {
    const { session, streams } = await openFile(FIX("mp3-lame-cbr.mp3"));
    // Real LAME 4.0 tag (lame CLI): delay=576/pad=576, mono 48kHz.
    assert.equal(session.mp3.lameDelay, 576);
    assert.equal(session.mp3.lamePad, 576);
    const cp = await ff_copyout_codecpar(streams[0].codecpar);
    assert.equal(cp.sample_rate, 48000);
    assert.equal(cp.channels, 1);
    // Duration: 126×1152 − 576 − 576 = 144000 samples = 3.0s (3.024s without trim).
    const dur = await AVFormatContext_duration(session);
    assert.equal(dur / AV_TIME_BASE, 3.0);
    const a = await readAll(session, 0);
    assert.equal(a.length, 126);
    // Clamped −576-sample shift: packet 0 at 0, packet 1 at 576 samples = 12ms.
    assert.equal(a[0].pts, 0);
    assert.equal(a[1].pts, 12000000);
    for (let i = 2; i < a.length; i++) {
      assert.equal(a[i].pts, (i * 1152 - 576) * 1000000000 / 48000);
    }
    // Last packet trimmed by padding: 576 samples = 12ms, exact end.
    assert.equal(a[125].duration, 12000000);
    assert.equal(a[125].pts + a[125].duration, 3000000000);
    // Seek consistent with the shift: 1.5s → floor((1.5×48k+576)/1152) = 63.
    assert.equal(await av_seek_frame(session, 0, 1500000000n, 0, 0), 0);
    const b = await readAll(session, 0);
    assert.equal(b[0].pts, (63 * 1152 - 576) * 1000000000 / 48000);
    assert.equal(b.length, 126 - 63);
  });

  it("unsynchronized ID3v2 → 126 packets, CBR parity (2 size conventions)", async () => {
    for (const f of ["mp3-unsync.mp3", "mp3-unsync2.mp3"]) {
      const { session } = await openFile(FIX(f));
      const a = await readAll(session, 0);
      assert.equal(a.length, 126, f);
      assert.equal(a[0].pts, 0, f);
      for (let i = 0; i < a.length; i++) assert.equal(a[i].pts, i * FRAME_NS, `${f} packet ${i}`);
      assert.equal(a[125].pts, 3000000000, f);
    }
  });
});
