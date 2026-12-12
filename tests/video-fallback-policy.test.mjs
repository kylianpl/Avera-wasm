// tests/video-fallback-policy.test.mjs — decoder-stall policy.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isHeavyVideoSource,
  canAutoSoftwareFallback,
  stallWindowMs,
  packetQueueTarget,
  HEAVY_PIXEL_THRESHOLD,
  PACKET_QUEUE_DEFAULT,
  PACKET_QUEUE_HEAVY,
} from "../app/video-fallback-policy.js";

describe("video fallback policy", () => {
  it("treats 4K-class sources as heavy", () => {
    assert.equal(isHeavyVideoSource(4000, 2250), true);
    assert.equal(isHeavyVideoSource(3840, 2160), true);
    assert.equal(isHeavyVideoSource(1920, 1080), false);
    assert.equal(isHeavyVideoSource(2560, 1440), false);
    assert.ok(3840 * 2160 >= HEAVY_PIXEL_THRESHOLD);
  });

  it("treats unknown dimensions as heavy", () => {
    assert.equal(isHeavyVideoSource(undefined, undefined), true);
    assert.equal(isHeavyVideoSource(0, 1080), true);
    assert.equal(isHeavyVideoSource("x", 1080), true);
  });

  it("auto-falls back only for h264/hevc below the heavy threshold", () => {
    assert.equal(canAutoSoftwareFallback({ family: "h264", width: 1920, height: 1080 }), true);
    assert.equal(canAutoSoftwareFallback({ family: "hevc", width: 1920, height: 1080 }), true);
    assert.equal(canAutoSoftwareFallback({ family: "h264", width: 4000, height: 2250 }), false);
    assert.equal(canAutoSoftwareFallback({ family: "hevc", width: 3840, height: 2160 }), false);
    assert.equal(canAutoSoftwareFallback({ family: "vp9", width: 1920, height: 1080 }), false);
    assert.equal(canAutoSoftwareFallback({ family: "h264", width: undefined, height: undefined }), false);
  });

  it("uses a longer stall window for heavy sources", () => {
    assert.equal(stallWindowMs({ heavy: true, previousStalls: 0 }), 10000);
    assert.equal(stallWindowMs({ heavy: true, previousStalls: 1 }), 8000);
    assert.equal(stallWindowMs({ heavy: false, previousStalls: 0 }), 6000);
    assert.equal(stallWindowMs({ heavy: false, previousStalls: 1 }), 4000);
  });

  it("uses a shallow packet queue for heavy sources", () => {
    assert.equal(packetQueueTarget({ heavy: true }), PACKET_QUEUE_HEAVY);
    assert.equal(packetQueueTarget({ heavy: false }), PACKET_QUEUE_DEFAULT);
    assert.ok(PACKET_QUEUE_HEAVY < PACKET_QUEUE_DEFAULT);
    assert.equal(PACKET_QUEUE_HEAVY, 60);
    assert.equal(PACKET_QUEUE_DEFAULT, 240);
  });
});
