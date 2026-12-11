// Validate the AAC/Opus/H.264 WASM fallback modules load and can be opened.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createAACSession, createOpusSession, createH264Session,
} from "../packages/sw-decode/src/index.js";

test("fallback vendors: AAC, Opus, H.264 sessions open", async () => {
  const aac = await createAACSession({ channels: 2, sampleRate: 48000, extradata: new Uint8Array(0) });
  try {
    assert.ok(aac.slot >= 0);
    assert.equal(aac.channels, 2);
  } finally {
    aac.destroy();
  }
  const opus = await createOpusSession({ channels: 2, sampleRate: 48000, extradata: new Uint8Array(0) });
  try {
    assert.ok(opus.slot >= 0);
  } finally {
    opus.destroy();
  }
  const h264 = await createH264Session({ width: 16, height: 16, extradata: new Uint8Array(0) });
  try {
    assert.ok(h264.slot >= 0);
  } finally {
    h264.destroy();
  }
});
