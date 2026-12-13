import { RingBuffer } from "./libs/ringbuf.js";
import {
  isHeavyVideoSource,
  canAutoSoftwareFallback,
  stallWindowMs,
  packetQueueTarget,
  PACKET_QUEUE_DEFAULT,
} from "./video-fallback-policy.js";
import * as LibAVJSWebCodecs from "../packages/wc-bridge/src/bridge.js";
import { parseSrtPacket, parseAssPacket, parseAssStyledPacket, parseTx3gSample, packetToCue, sanitizeAssHeader } from "../packages/sub-decode/src/index.js";
import { hdrMode, toWebCodecsColorSpace } from "../packages/color-meta/src/index.js";
import { LibAV } from "../packages/demux-compat/src/compat.js";
import {
  ff_copyout_codecpar as ff_copyout_codecpar_raw,
  avcodec_get_name as avcodec_get_name_raw,
  ff_error as ff_error_raw,
  ff_init_decoder as ff_init_decoder_raw,
  ff_decode_multi as ff_decode_multi_raw,
  ff_free_decoder as ff_free_decoder_raw,
  avcodec_flush_buffers as avcodec_flush_buffers_raw,
} from "../packages/demux-compat/src/compat.js";
// Note Phase 3/Slice 1: rendering lives in render-worker.js (transferable
// VideoFrames). Here: presentation decisions + dispatch (never pixels).
// Note Phase 3/Slice 2: demux lives in demux-worker.js. `this.libav` is
// a FACADE (same names/same signatures): I/O + reads over RPC, pure parts
// direct. Call sites do not change.

/** Human-readable duration for logs ([media]). */
function formatSec(seconds) {
  if (!(seconds > 0)) return "?";
  const t = Math.round(seconds);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return (h ? `${h}:` : "") + `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

class MediaWorker {
  constructor() {
    this.canvas = null; // unused (the canvas lives in render-worker)
    this.renderPort = null; // MessagePort to render-worker (frames + clear)
    this._lastSentPts = null; // pts of the head already posted (no re-post)
    this._renderDrawn = 0; // render acks (beta stats)
    this.renderer = null; // unused (rendering happens in render-worker)
    this.isPlaying = false;
    this.isSeeking = false;
    this.fileEnded = false;

    this.sharedArrayBuffer = null;
    this.ringbuffer = null;

    this.libav = null;
    this.formatContext = null;
    this.streams = null;
    this.videoStreamIndex = -1;
    this.audioStreamIndex = -1;
    this.subtitleStreamIndex = -1;
    this.subtitleCues = [];
    this._subMode = "text";
    this.packet = null;

    this.availableStreams = [];
    this.channelCount = 0;
    this.audioSampleRate = 0;
    this.videoTimeStart = null;
    this.pausedVideoTime = null;

    this.audioUseWebCodecs = false;
    this.videoUseWebCodecs = false;
    this._sabAvailable = true;
    this._hevcThreads = 0; // 0..4: libde265 pthread workers (opt-in)
    this._videoDecoderMode = "hw"; // hw | sw | wasm
    this._audioDecoderMode = "hw"; // hw | sw | wasm
    this._forceRawFrames = false;
    this.audioDisabled = false;
    this.audioConfig = null;
    this.videoConfig = null;
    this.WCAudioDecoder = null;
    this.WCVideoDecoder = null;
    this.audioDecoderMode = null;
    this.videoDecoderMode = null;

    this.AudioDecoderCodecContext = null;
    this.AudioDecoderPacket = null;
    this.AudioDecoderFrame = null;
    this.VideoDecoderCodecContext = null;
    this.VideoDecoderPacket = null;
    this.VideoDecoderFrame = null;

    // 6 s capacity / 4 s target: 4K frames saturate the worker in
    // bursts (GC, decoding); a ~2 s gap must not punch a hole in the audio.
    this.DATA_BUFFER_DURATION = 6.0;
    this.DATA_BUFFER_DECODE_TARGET_DURATION = 4.0;
    this.DECODER_QUEUE_SIZE_MAX = 24; // deep decoder queue (~1s): decoders
    // that emit in bursts get stuck when fed bit by bit
    // (observed: 3/s capped at 5, 145/s in flood). Presentation (due/stale)
    // sorts outputs; no artificial freshness gate here. This target counts
    // frames already buffered PLUS decode requests in flight, so a decoder
    // cannot run ahead of the display (see feedVideoDecoderInternal).
    this.FRAME_BUFFER_TARGET_SIZE = 5;
    // Phones/tablets have much less memory headroom: a 4K VideoFrame is
    // ~13.5 MiB, so the desktop caps (11 buffered + 4 in the decoder) can
    // exhaust a mobile tab. Use a tighter budget there.
    this._mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
    // Read-ahead target. 60 packets (~2 s of video) was too small for a
    // remote read that stalls for seconds (Bad Apple: readRpc 3.3 s, queues
    // dropped to 0, video fell 4.6 s behind audio). Normal sources use 240
    // (~4-8 s); 4K-class sources use 60 so the demux does not run far ahead
    // and starve the audio refill (seen on 4K BBB). The byte cap below still
    // bounds memory.
    this.PACKET_QUEUE_MIN_SIZE = PACKET_QUEUE_DEFAULT;
    this.PACKET_QUEUE_MAX_BYTES = 16 * 1024 * 1024;
    this.PACKET_QUEUE_BYTES_VIDEO = 0;
    this.PACKET_QUEUE_BYTES_AUDIO = 0;

    this.videoFrameBuffer = [];
    // Decode requests submitted to WebCodecs but not yet output. On Android
    // decodeQueueSize drops as soon as MediaCodec accepts the input, so it
    // does not reflect the codec's internal pipeline (2 in Blink + several
    // input/output buffers in MediaCodec). Without this, feeding runs far
    // ahead and the frame buffer overflows in bursts.
    this._videoDecodeInFlight = 0;
    this.videoFillInProgress = false;
    this.audioFillInProgress = false;
    this.queueFillInProgress = false;

    this.videoPacketQueue = [];
    this.audioPacketQueue = [];
    this.PACKET_QUEUE_BYTES_AUDIO = 0;

    this.feedAudioDecoderTimeout = null;
    this.renderRafId = null;
    this.pipelinePumpScheduled = false;
    this.generation = 0;
    this.sourceName = null; // legacy (I/O on the demux-worker side): kept, unused
    this.seekSerial = 0;
    this.audioPrerollTargetSeconds = null;
    this._waitingKeyframe = false;
    this._stallCount = 0;
    this._lastStallAt = 0;
    this._stallFallback = false;
    this._stallRecovering = false;
    this._heavyVideo = false;
    this._heavyStallNotified = false;
    this._lastDemuxStats = null;
    this.PACKET_QUEUE_MIN_SIZE = PACKET_QUEUE_DEFAULT;
    // User A/V calibration (ms): negative shows video earlier, positive later.
    this.avOffsetMs = 0;
    // Fallback FIFO for decoded samples that do not fit in
    // the ring (WebCodecs bursts / decoder ahead). They are replayed as soon as
    // the consumer frees space: no audio data is lost,
    // so no clock jump on every "Buffer full".
    this._audioOverflow = [];
    this._audioOverflowSamples = 0;
    this._audioOverflowTimer = null;
    this._audioOverflowDropped = 0;
    this._audioFrameSecs = 0.1;
    this.lastAVDifference = 0;
    this.avDriftReportInterval = null;

    this.lagMonitor = {
      lastFrameTime: 0,
      frameTimes: [],
      totalLagEvents: 0,
      reportInterval: 3000,
      lastReportTime: 0,
      lagThresholdMs: 50,
    };


    // Set up message handler
    self.onmessage = this.handleMessage.bind(this);

    // Initialize LibAV
    this.initLibAV();
  }

  // RPC client to demux-worker (Slice 2): id correlation + timeout.
  demuxCall(op, payload = {}, transfer = []) {
    const port = this.demuxPort;
    if (!port) return Promise.reject(new Error("demux not connected"));
    if (!this._demuxSeq) {
      this._demuxSeq = 0;
      this._demuxPending = new Map();
      port.onmessage = (e) => {
        const d = e.data;
        if (!d || d.id === undefined) return;
        const w = this._demuxPending.get(d.id);
        if (!w) return;
        this._demuxPending.delete(d.id);
        clearTimeout(w.timer);
        if (d.ok) w.resolve(d);
        else w.reject(new Error(d.error || op));
      };
    }
    const id = ++this._demuxSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._demuxPending.delete(id);
        reject(new Error(`demux ${op} timeout`));
      }, op === "read" ? 8000 : op === "seek" ? 10000 : 30000);
      this._demuxPending.set(id, { resolve, reject, timer });
      try {
        port.postMessage({ id, op, gen: this.demuxGen ?? 0, ...payload }, transfer);
      } catch (err) {
        this._demuxPending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  // this.libav facade: same names as libav.js. I/O + reads over RPC to
  // demux-worker; pure parts (codecpar/names/consts/errors) direct.
  buildDemuxFacade() {
    const self = this;
    const openCache = { durationTicks: -1, chapters: [] };
    self._openCache = openCache;
    return {
      onblockread: null, // not applicable (I/O on the demux-worker side)
      AV_TIME_BASE: 1000000,
      AVSEEK_FLAG_BACKWARD: 1,
      AVERROR_EOF: -541478725,
      EAGAIN: 11,
      AVMEDIA_TYPE_UNKNOWN: -1,
      AVMEDIA_TYPE_VIDEO: 0,
      AVMEDIA_TYPE_AUDIO: 1,
      AVMEDIA_TYPE_DATA: 2,
      AVMEDIA_TYPE_SUBTITLE: 3,
      AVMEDIA_TYPE_ATTACHMENT: 4,
      async mkblockreaderdev() { return 0; },
      async unlink() { return 0; },
      async ff_block_reader_dev_send() { return 0; },
      async ff_init_demuxer_file() {
        const r = await self.demuxCall("open", {
          url: self._openUrl,
          blob: self._sourceFile ?? null,
          wasm: self._wantWasm ?? true,
        });
        openCache.durationTicks = Number(r.durationNs) >= 0 ? Math.round(Number(r.durationNs) / 1000) : -1;
        openCache.chapters = r.chapters ?? [];
        openCache.sizeBytes = r.sizeBytes ?? null;
        openCache.kind = r.kind ?? null;
        self.formatContext = { url: self._openUrl };
        return [self.formatContext, r.streams];
      },
      async ff_read_frame_multi() {
        // Replaced by readDemuxPackets (quotas + generation) — direct call forbidden.
        throw new Error("ff_read_frame_multi: use readDemuxPackets");
      },
      async av_seek_frame(fc, stream, ts) {
        self.demuxGen = (self.demuxGen ?? 0) + 1;
        const r = await self.demuxCall("seek", { streamIdx: stream, ns: String(ts), gen: self.demuxGen });
        return r.res ?? 0;
      },
      async avformat_seek_file_max(fc, stream, ts) {
        self.demuxGen = (self.demuxGen ?? 0) + 1;
        const r = await self.demuxCall("seek", { streamIdx: stream, ns: String(ts), gen: self.demuxGen });
        return r.res ?? 0;
      },
      /** Seek MP4 without waiting for the reply (demux is synchronous; FIFO
       * port ordering guarantees the following reads see the cursor). */
      avformat_seek_file_nowait(fc, stream, ts) {
        self.demuxGen = (self.demuxGen ?? 0) + 1;
        try {
          self.demuxPort?.postMessage({
            id: -1, op: "seek", gen: self.demuxGen,
            streamIdx: stream, ns: String(ts),
          });
        } catch {}
        return 0;
      },
      async ff_copyout_codecpar(t) { return ff_copyout_codecpar_raw(t); },
      avcodec_get_name(id) { return avcodec_get_name_raw(id); },
      async ff_error(r) { return ff_error_raw(r); },
      async AVFormatContext_duration() { return openCache.durationTicks; },
      async AVFormatContext_metadata() { return 0; },
      async ff_copyout_dict() { return {}; },
      async ff_get_demuxer_chapters() { return openCache.chapters; },
      async av_packet_alloc() { return {}; },
      async ff_init_decoder(...a) { return ff_init_decoder_raw(...a); },
      async ff_decode_multi(...a) { return ff_decode_multi_raw(...a); },
      async ff_free_decoder(...a) { return ff_free_decoder_raw(...a); },
      async avcodec_flush_buffers(...a) { return avcodec_flush_buffers_raw(...a); },
    };
  }

  async initLibAV() {
    if (!this.libav) {
      // No more libav here: RPC facade (demux runs in demux-worker).
      this.libav = this.buildDemuxFacade();
      console.log(`[worker] demux backend: demux-worker (RPC)`);
    }
  }

  // Handle messages from main thread
  async handleMessage(e) {
    switch (e.data.type) {
      case "init":
        await this.init(e.data);
        break;
      case "reinit":
        await this.reInit(e.data);
        break;
      case "start":
        await this.startOutput();
        this.updateMediaTime(e.data.pausedVideoTime, e.data.videoTimeStart);
        break;
      case "stop":
        this.stopOutput();
        this.updateMediaTime(e.data.pausedVideoTime, e.data.videoTimeStart);
        break;
      case "updateMediaTime":
        this.updateMediaTime(e.data.pausedVideoTime, e.data.videoTimeStart);
        break;
      case "seek":
        await this.seek(e.data.seconds, e.data.videoTimeStart);
        break;
      case "changeStream":
        await this.changeStream(e.data.streamType, e.data.index);
        break;
      case "subtitle":
        await this.selectSubtitle(e.data.index);
        break;
      case "avOffset":
        this.avOffsetMs = Number(e.data.ms) || 0;
        this._lastSentPts = null; // allow re-posting under the new timing
        break;
      case "stats": {
        // Beta debug: instant counters (inaudible in prod).
        // The 1 Hz playback sampler sends `light` most ticks: reuse the last
        // demux counters instead of an RPC every second (that RPC competed
        // with the reads). Full stats still refresh the cache.
        let demux = this._lastDemuxStats;
        if (!e.data?.light) {
          try {
            demux = await this.demuxCall("stats");
            this._lastDemuxStats = demux;
          } catch {}
        }
        self.postMessage({          type: "statsReport",
          vFed: this._vFed ?? 0,
          vOut: this._vOut ?? 0,
          decInFlight: this._videoDecodeInFlight ?? 0,
          rv: {
            calls: this._rvCalls ?? 0,
            empty: this._rvEmpty ?? 0,
            skipEmpty: this._rvSkipEmpty ?? 0,
            noHead: this._rvNoHead ?? 0,
            same: this._rvSame ?? 0,
            early: this._rvEarly ?? 0,
            inFlight: this._rvInFlight ?? 0,
            posted: this._rvPosted ?? 0,
            stale: this._rvStale ?? 0,
            leadN: this._rvLeadN ?? 0,
            leadAvgMs: this._rvLeadN ? Math.round((this._rvLeadSum / this._rvLeadN) / 100) / 10 : null,
            leadMaxMs: this._rvLeadMax != null ? Math.round(this._rvLeadMax / 100) / 10 : null,
            leadMinMs: this._rvLeadMin != null ? Math.round(this._rvLeadMin / 100) / 10 : null,
            frozen: !!this._clockFrozen,
          },
          vQ: this.videoPacketQueue.length,
          vQBytes: this.PACKET_QUEUE_BYTES_VIDEO,
          vQTarget: this.PACKET_QUEUE_MIN_SIZE,
          heavySource: !!this._heavyVideo,
          vBuf: this.videoFrameBuffer.length,
          vBuf0Ts: (() => { try { return this.videoFrameBuffer.length ? this.videoFrameBuffer[0].timestamp : null; } catch { return null; } })(),
          vClockMs: (() => { try { return Math.round(this.currentVideoTime()); } catch { return null; } })(),
          decQ: (() => { try { return this.WCVideoDecoder?.decodeQueueSize ?? null; } catch { return null; } })(),
          decState: this.WCVideoDecoder?.state ?? null,
          aFed: this._aFed ?? 0,
          aOut: this._aOut ?? 0,
          aQ: this.audioPacketQueue.length,
          aQBytes: this.PACKET_QUEUE_BYTES_AUDIO,
          avDriftMs: Number.isFinite(this.lastAVDifference)
            ? Math.round(this.lastAVDifference)
            : null,
          jsHeap: (() => {
            try { return performance.memory?.usedJSHeapSize ?? null; } catch { return null; }
          })(),
          fileEnded: this.fileEnded,
          playing: this.isPlaying,
          renderDrawn: this._renderDrawn ?? 0,
          posted: this._posted ?? 0,
          inFlightFrames: this._framesInFlight ?? 0,
          staleDropped: this._staleDropped ?? 0,
          demuxPos: this._demuxPos ?? null,
          lateDropped: this._lateDropped ?? 0,
          frameMax: this.frameBufferMax(),
          aRefillMs: Math.round(this._aRefillMs ?? 0),
          readRpcMs: Math.round(this._readRpcMs ?? 0),
          readRpcs: this._readRpcs ?? 0,
          aFillAgo: this._aFillAt ? Math.round(performance.now() - this._aFillAt) : null,
          ringMin: this._ringMin == null ? null : this._ringMin,
          staleClock: this._staleClockUpdates ?? 0,
          subIdx: this.subtitleStreamIndex ?? -1,
          subPkts: this._subPkts ?? 0,
          subCues: this._subProgress?.size ?? 0,
          vDec: this.videoDecoderMode ?? null,
          vDecMode: this.videoDecoderRequested ?? this._videoDecoderMode ?? null,
          vDecAccel: this.videoConfig?.hardwareAcceleration ?? null,
          aDec: this.audioUseWebCodecs ? "webcodecs" : (this.audioDecoderMode === "wasm" ? "wasm" : null),
          aDecMode: this.audioDecoderMode ?? null,
          ringSecs: (() => { try {
            return this.ringbuffer ? (this.ringbuffer.capacity() - this.ringbuffer.available_write()) / (this.channelCount * this.audioSampleRate) : null;
          } catch { return null; } })(),
          demux,
        });
        break;
      }
      default:
        console.warn("Unknown message type:", e.data.type);
    }
  }

  // Initialize worker with canvas and video
  async init(data) {
    if (data && data.wasm !== undefined) this._wantWasm = !!data.wasm;
    if (data && data.forceSW !== undefined) this._forceSW = !!data.forceSW;
    if (data && data.forceFallback !== undefined) this._forceFallback = !!data.forceFallback;
    if (data && data.avOffset !== undefined) this.avOffsetMs = Number(data.avOffset) || 0;
    if (data && data.sabAvailable !== undefined) this._sabAvailable = !!data.sabAvailable;
    if (data && data.hevcThreads !== undefined) this._hevcThreads = Number(data.hevcThreads) || 0;
    if (data && data.videoDecoderMode !== undefined) this._videoDecoderMode = String(data.videoDecoderMode);
    if (data && data.audioDecoderMode !== undefined) this._audioDecoderMode = String(data.audioDecoderMode);
    if (data && data.demuxPort) this.demuxPort = data.demuxPort;
    if (data && data.renderPort) {
      this.renderPort = data.renderPort;
      this.renderPort.onmessage = (e) => {
        if (e.data && e.data.type === "drawn") {
          this._renderDrawn = (this._renderDrawn ?? 0) + 1;
          this._framesInFlight = Math.max(0, (this._framesInFlight ?? 0) - 1);
        }
      };
    }
    // (canvas ignored: belongs to render-worker; renderers
    // size themselves per frame.)
    await this.playerInit(data.video, data?.file ?? null);
  }

  // (createRenderer removed in Slice 1: see render-worker.js pickRenderer.)

  async reInit(data) {
    this.generation++;
    this.seekSerial++;
    if (data && data.wasm !== undefined && !!data.wasm !== !!this._wantWasm) {
      this._wantWasm = !!data.wasm;
      this.libav = null; // force re-init (parse backend change)
    }
    if (data && data.forceSW !== undefined) this._forceSW = !!data.forceSW;
    if (data && data.forceFallback !== undefined) this._forceFallback = !!data.forceFallback;
    if (data && data.sabAvailable !== undefined) this._sabAvailable = !!data.sabAvailable;
    if (data && data.hevcThreads !== undefined) this._hevcThreads = Number(data.hevcThreads) || 0;
    if (data && data.videoDecoderMode !== undefined) this._videoDecoderMode = String(data.videoDecoderMode);
    if (data && data.audioDecoderMode !== undefined) this._audioDecoderMode = String(data.audioDecoderMode);
    this.cancelRenderLoop();
    this.isPlaying = false;
    self.postMessage({ type: "videoStatus", isPlaying: false });
    self.postMessage({ type: "buffering", buffering: true });
    await this.cleanupSource();
    await this.cleanupAudio();
    await this.cleanupVideo();
    this.isSeeking = false;
    this.audioStreamIndex = -1;
    this.videoStreamIndex = -1;

    this.availableStreams = [];
    this.channelCount = 0;
    this.audioSampleRate = 0;
    this.videoTimeStart = null;
    this.pausedVideoTime = null;

    this.videoFillInProgress = false;
    this.audioFillInProgress = false;
    this.queueFillInProgress = false;

    this.formatContext = null;
    this.fileEnded = false;
    this._waitingKeyframe = false;
    this._stallCount = 0;
    this._lastStallAt = 0;
    this._stallFallback = false;
    this._stallRecovering = false;
    this._heavyVideo = false;
    this._heavyStallNotified = false;
    this._lastDemuxStats = null;
    this.PACKET_QUEUE_MIN_SIZE = PACKET_QUEUE_DEFAULT;
    this.clearPacketQueues();
    this.audioPrerollTargetSeconds = null;
    this.pausedVideoTime = 0;
    this.videoTimeStart = performance.now();
    this.postRenderClear(); // render-worker forgets its image (main clear goes through self, ignored)

    await this.playerInit(data.video, data?.file ?? null);
    if (this.formatContext) {
      await this.showInitialFrame();
    }
  }

  async playerInit(videoURL, sourceFile = null) {
    const generation = ++this.generation;
    try {
      await this.initLibAV();
      await this.openSeekableSource(videoURL, generation, sourceFile);
      if (generation !== this.generation) return;
      [this.formatContext, this.streams] =
        await this.libav.ff_init_demuxer_file(this.sourceName);

      this.availableStreams = {
        video: [],
        audio: [],
        subtitle: [],
        other: [],
      };
      const streamMeta = (streamInfo) => {
        const cp = streamInfo.codecpar ?? {};
        return {
          language: cp.lang ?? cp.language ?? streamInfo.metadata?.language ?? null,
          title: streamInfo.metadata?.title ?? cp.name ?? cp.title ?? null,
          bitRate: cp.bit_rate ?? cp.bitRate ?? null,
        };
      };
      for (const streamInfo of this.streams) {
        if (streamInfo.codec_type == LibAV.AVMEDIA_TYPE_VIDEO) {
          var codecpar = await this.libav.ff_copyout_codecpar(
            streamInfo.codecpar,
          );
          if (this.videoStreamIndex == -1) {
            this.videoStreamIndex = streamInfo.index;
            // (Canvas sizing: render-worker, per frame.)
          }
          this.availableStreams.video.push({
            index: streamInfo.index,
            type: "video",
            codec: await this.libav.avcodec_get_name(streamInfo.codec_id),
            metadata: streamInfo.metadata,
            ...streamMeta(streamInfo),
            selected: this.videoStreamIndex == streamInfo.index,
            width: codecpar.width,
            height: codecpar.height,
          });
        } else if (streamInfo.codec_type == LibAV.AVMEDIA_TYPE_AUDIO) {
          var codecpar = await this.libav.ff_copyout_codecpar(
            streamInfo.codecpar,
          );
          if (this.audioStreamIndex == -1) {
            this.audioStreamIndex = streamInfo.index;
          }
          this.availableStreams.audio.push({
            index: streamInfo.index,
            type: "audio",
            codec: await this.libav.avcodec_get_name(streamInfo.codec_id),
            metadata: streamInfo.metadata,
            ...streamMeta(streamInfo),
            selected: this.audioStreamIndex == streamInfo.index,
            channelCount: codecpar.channels,
            sampleRate: codecpar.sample_rate,
          });
        } else if (streamInfo.codec_type == LibAV.AVMEDIA_TYPE_SUBTITLE) {
          this.availableStreams.subtitle.push({
            index: streamInfo.index,
            type: "subtitle",
            codec: await this.libav.avcodec_get_name(streamInfo.codec_id),
            metadata: streamInfo.metadata,
            ...streamMeta(streamInfo),
          });
        } else if (streamInfo.codec_type == LibAV.AVMEDIA_TYPE_ATTACHMENT) {
          this.availableStreams.other.push({
            index: streamInfo.index,
            type: "attachment",
            metadata: streamInfo.metadata,
          });
        } else if (streamInfo.codec_type == LibAV.AVMEDIA_TYPE_DATA) {
          this.availableStreams.other.push({
            index: streamInfo.index,
            type: "data",
            metadata: streamInfo.metadata,
          });
        } else if (streamInfo.codec_type == LibAV.AVMEDIA_TYPE_UNKNOWN) {
          this.availableStreams.other.push({
            index: streamInfo.index,
            type: "unknown",
            metadata: streamInfo.metadata,
          });
        }
      }

      if (!this._sabAvailable && this.audioStreamIndex !== -1) {
        console.warn("[audio] SharedArrayBuffer unavailable → video-only mode (audio disabled)");
        this.audioStreamIndex = -1;
        this.audioDisabled = true;
        for (const a of this.availableStreams.audio) a.selected = false;
        self.postMessage({
          type: "audioUnavailable",
          message: "SharedArrayBuffer unavailable; audio disabled",
        });
      }

      // Notify main thread that initialization is complete
      const duration =
        (await this.libav.AVFormatContext_duration(this.formatContext)) /
        this.libav.AV_TIME_BASE;

      const metadata = await this.libav.ff_copyout_dict(
        await this.libav.AVFormatContext_metadata(this.formatContext),
      );
      const chapters = await this.libav.ff_get_demuxer_chapters(
        this.formatContext,
      );
      const mediaInfo = {
        url: this._openUrl ?? null,
        sizeBytes: this._openCache?.sizeBytes ?? null,
        kind: this._openCache?.kind ?? null,
        duration,
      };
      const chapterList = (chapters ?? [])
        .map((c) => {
          // Raw MKV chapters use startNs/endNs (ns); the compat facade may
          // expose start/end in microseconds. Normalize both to seconds.
          const start = c.startNs != null
            ? Number(c.startNs) / 1e9
            : Number(c.start ?? 0) / 1e6;
          const end = c.endNs != null && Number(c.endNs) >= 0
            ? Number(c.endNs) / 1e9
            : (c.end != null && Number(c.end) >= 0 ? Number(c.end) / 1e6 : null);
          return {
            start,
            end,
            title: c.title ?? c.metadata?.title ?? "",
          };
        })
        .filter((c) => Number.isFinite(c.start) && c.start >= 0);
      // Apply the read-ahead policy before the first refill: 4K-class
      // sources use a shallow packet queue (see video-fallback-policy.js).
      this.applyPacketQueuePolicy();
      self.postMessage({
        type: "initFinished",
        availableStreams: this.availableStreams,
        duration: duration,
        mediaInfo,
        metadata,
        audioDisabled: !!this.audioDisabled,
        chapters: chapterList,
      });
      // Diagnostic: source + bitrate (readable without inspecting the workers).
      try {
        const sizeTxt = mediaInfo.sizeBytes
          ? `${(mediaInfo.sizeBytes / 1048576).toFixed(1)} MiB`
          : "size ?";
        const mbps = mediaInfo.sizeBytes && duration > 0
          ? ` · ${((mediaInfo.sizeBytes * 8) / duration / 1e6).toFixed(1)} Mb/s`
          : "";
        console.info(`[media] ${mediaInfo.url}`);
        console.info(`[media] ${sizeTxt} · ${mediaInfo.kind ?? "?"} · ${formatSec(duration)}${mbps}`);
        for (const v of this.availableStreams.video) {
          console.info(`[media] video #${v.index} ${v.codec} ${v.width}x${v.height}${v.selected ? " (selected)" : ""}`);
        }
        for (const a of this.availableStreams.audio) {
          console.info(`[media] audio #${a.index} ${a.codec} ${a.channelCount}ch ${a.sampleRate}Hz${a.selected ? " (selected)" : ""}`);
        }
        console.info("[debug] on-demand stats: __averaDebug.stats() · periodic: ?debug=1");
      } catch {}
      console.log(
        "%cFile information:",
        "font-weight: bold; font-size: x-large;",
      );
      console.log("Duration:\n", duration);
      console.log("Available streams:\n", this.availableStreams);
      console.log("Container Metadata:\n", metadata);
      console.log("Chapters:\n", chapters);

      // Audio
      if (this.audioStreamIndex != -1 && !this.audioDisabled) {
        // Setup audio buffer. A codec/build without a decoder must not abort
        // the whole media (Safari 17 has no AudioDecoder; AAC/Opus SW fallback
        // is not migrated yet): continue in video-only mode with a notice.
        try {
          await this.setupAudioDecoder();
        } catch (audioError) {
          console.warn("[audio] setup failed → video-only mode:", audioError);
          this.audioDisabled = true;
          this.audioStreamIndex = -1;
          for (const a of this.availableStreams.audio) a.selected = false;
          self.postMessage({
            type: "audioUnavailable",
            message: String(audioError?.message ?? audioError),
          });
        }
      }
      // Video
      if (this.videoStreamIndex != -1) {
        await this.setupVideoDecoder();
      }
      // (No canvas here: render-worker sizes itself per frame.)
    } catch (error) {
      console.error("Error initializing media:", error);
      self.postMessage({ type: "error", message: error.message });
    }
  }

  async openSeekableSource(videoURL, generation, sourceFile = null) {
    await this.cleanupSource();
    // I/O lives in demux-worker: here we only retain the (resolved) URL
    // and, for a local file, the Blob/File to slice directly.
    this._openUrl = new URL(videoURL, self.location.href).href;
    this._sourceFile = sourceFile ?? null;
    this.sourceName = `source-${generation}`;
  }

  async cleanupSource() {
    // Close on the demux-worker side (best-effort) + reset the local token.
    try {
      this.demuxGen = (this.demuxGen ?? 0) + 1;
      await this.demuxCall("close", { gen: this.demuxGen });
    } catch {
      // Already gone after a failed init/reinit.
    }
    this.formatContext = null;
    this.sourceName = null;
    this._sourceFile = null;
    // Subtitle scan in progress: nothing more to do on the old source.
    try { this._subScan?.terminate(); } catch {}
    this._subScan = null;
    this._subScanToken = (this._subScanToken ?? 0) + 1;
    this.subtitleCues = [];
    this.subtitleStreamIndex = -1;
    this._subMode = "text";
    self.postMessage({ type: "subtitleMode", mode: "text" });
    this._subParser = null;
    this._subProgress = new Map();
    this._subProgressLogged = false;
    this._subPktLogged = false;
    this._subPkts = 0;
    if (this._subProgressTimer) {
      clearTimeout(this._subProgressTimer);
      this._subProgressTimer = null;
    }
  }

  streamTimestamp(seconds, streamIndex) {
    if (streamIndex === -1) return Math.floor(seconds * this.libav.AV_TIME_BASE);
    const stream = this.streams[streamIndex];
    return Math.max(
      0,
      Math.floor(seconds * stream.time_base_den / stream.time_base_num),
    );
  }

  packetTimeSeconds(packet) {
    if (!packet || packet.pts == null || packet.pts < 0) return null;
    return (packet.pts * packet.time_base_num) / packet.time_base_den;
  }

  frameTimeSeconds(frame) {
    if (frame instanceof VideoFrame || frame instanceof AudioData) {
      return frame.timestamp == null ? null : frame.timestamp / 1000000;
    }
    if (!frame || frame.pts == null || frame.pts < 0) return null;
    if (frame.time_base_num && frame.time_base_den) {
      return (frame.pts * frame.time_base_num) / frame.time_base_den;
    }
    return null;
  }

  frameDurationSeconds(frame) {
    if (frame instanceof AudioData) {
      return frame.duration != null
        ? frame.duration / 1000000
        : frame.numberOfFrames / frame.sampleRate;
    }
    if (frame && frame.nb_samples && frame.sample_rate) {
      return frame.nb_samples / frame.sample_rate;
    }
    return 0;
  }

  audioBufferSeconds() {
    if (!this.ringbuffer || !this.channelCount || !this.audioSampleRate) return 0;
    const usedBufferElements =
      this.ringbuffer.capacity() - this.ringbuffer.available_write();
    return usedBufferElements / (this.channelCount * this.audioSampleRate);
  }

  drainAudioRingBuffer() {
    if (this.ringbuffer) {
      this.ringbuffer.pop(new Float32Array(this.ringbuffer.available_read()));
    }
    this.clearAudioOverflow();
  }

  clearAudioOverflow() {
    this._audioOverflow = [];
    this._audioOverflowSamples = 0;
    if (this._audioOverflowTimer) {
      clearTimeout(this._audioOverflowTimer);
      this._audioOverflowTimer = null;
    }
  }

  // Append interleaved samples that did not fit in the ring. Bounded to one
  // ring worth of audio; if it ever overflows (consumer stalled), drop the
  // oldest chunk rather than growing without limit.
  pushAudioOverflow(interleaved) {
    if (!interleaved?.length) return;
    this._audioOverflow.push(interleaved);
    this._audioOverflowSamples += interleaved.length;
    const maxSamples =
      this.DATA_BUFFER_DURATION * this.audioSampleRate * this.channelCount;
    while (this._audioOverflowSamples > maxSamples && this._audioOverflow.length > 1) {
      const dropped = this._audioOverflow.shift();
      this._audioOverflowSamples -= dropped.length;
      this._audioOverflowDropped += dropped.length;
    }
    this.scheduleAudioOverflowFlush();
  }

  // Move as much overflow as possible back into the ring, preserving order.
  flushAudioOverflow() {
    if (!this.ringbuffer || !this._audioOverflow.length) return;
    while (this._audioOverflow.length) {
      const chunk = this._audioOverflow[0];
      const wrote = this.ringbuffer.push(chunk);
      if (wrote <= 0) break;
      this._audioOverflowSamples -= wrote;
      if (wrote < chunk.length) {
        this._audioOverflow[0] = chunk.subarray(wrote);
        break;
      }
      this._audioOverflow.shift();
    }
  }

  scheduleAudioOverflowFlush() {
    if (this._audioOverflowTimer || !this._audioOverflowSamples) return;
    this._audioOverflowTimer = setTimeout(() => {
      this._audioOverflowTimer = null;
      this.flushAudioOverflow();
      if (this._audioOverflowSamples) this.scheduleAudioOverflowFlush();
      else this.schedulePipelinePump();
    }, 50);
  }

  closeVideoFrames() {
    this.videoFrameBuffer.forEach((frame) => frame.close());
    this.videoFrameBuffer = [];
    this._videoDecodeInFlight = 0;
    this.postRenderClear();
  }

  async resetDecodersForSeek() {
    this._videoDecodeInFlight = 0;
    if (this.WCVideoDecoder && this.WCVideoDecoder.state === "configured") {
      this.WCVideoDecoder.reset();
      if (this.videoConfig) this.WCVideoDecoder.configure(this.videoConfig);
    } else if (this.VideoDecoderCodecContext) {
      await this.libav.avcodec_flush_buffers(this.VideoDecoderCodecContext);
    }
    if (this.WCAudioDecoder && this.WCAudioDecoder.state === "configured") {
      this.WCAudioDecoder.reset();
      if (this.audioConfig) this.WCAudioDecoder.configure(this.audioConfig);
    } else if (this.AudioDecoderCodecContext) {
      await this.libav.avcodec_flush_buffers(this.AudioDecoderCodecContext);
    }
    if (this.feedAudioDecoderTimeout) {
      clearTimeout(this.feedAudioDecoderTimeout);
      this.feedAudioDecoderTimeout = null;
    }
    this.videoFillInProgress = false;
    this.audioFillInProgress = false;
    this.queueFillInProgress = false;
  }

  async resetPipelineForSeek() {
    this.cancelRenderLoop();
    await this.resetDecodersForSeek();
    this.clearPacketQueues();
    this.closeVideoFrames();
    this.drainAudioRingBuffer();
    this.fileEnded = false;
  }

  async refillUntilPacketsAvailable(queue, serial, timeoutMs = 1500, opts = null) {
    const start = performance.now();
    while (queue.length === 0 && !this.fileEnded && serial === this.seekSerial) {
      await this.readDemuxPackets(256 * 1024, serial, opts);
      if (queue.length > 0 || this.fileEnded) break;
      if (performance.now() - start > timeoutMs) return false;
      await new Promise((r) => setTimeout(r, 5));
    }
    return queue.length > 0;
  }

  async prerollVideoTo(targetSeconds, serial) {
    if (this.videoStreamIndex === -1) return targetSeconds;
    const targetUs = targetSeconds * 1000000;
    const start = performance.now();
    let previousFrame = null;
    // Without _priming, feedVideoDecoder drops everything during isSeeking: the loop
    // ran idle for 2 s (freeze + spam) without choosing a frame.
    const wasPriming = this._priming;
    this._priming = true;
    try {
    while (serial === this.seekSerial && performance.now() - start < 2000) {
      while (this.videoFrameBuffer.length > 0) {
        const frame = this.videoFrameBuffer[0];
        if (frame.timestamp <= targetUs) {
          if (previousFrame) previousFrame.close();
          previousFrame = this.videoFrameBuffer.shift();
          continue;
        }

        const previousDelta = previousFrame
          ? Math.abs(previousFrame.timestamp - targetUs)
          : Number.POSITIVE_INFINITY;
        const nextDelta = Math.abs(frame.timestamp - targetUs);
        if (previousFrame && previousDelta <= nextDelta) {
          this.videoFrameBuffer.unshift(previousFrame);
          return previousFrame.timestamp / 1000000;
        }

        if (previousFrame) previousFrame.close();
        return frame.timestamp / 1000000;
      }

      await this.feedVideoDecoder();
      await new Promise((r) => setTimeout(r, 5));
      if (this.fileEnded) break;
    }

    if (previousFrame) {
      this.videoFrameBuffer.unshift(previousFrame);
      return previousFrame.timestamp / 1000000;
    }
    return targetSeconds;
    } finally {
      this._priming = wasPriming;
    }
  }

  async primeAudioBuffer(serial, targetSeconds = 0.45) {
    if (this.audioStreamIndex === -1 || !this.ringbuffer) return;
    // This is the ONLY moment we feed the decoders during a seek:
    // the _priming lever allows it (otherwise feed* drops everything in isSeeking).
    const wasPriming = this._priming;
    this._priming = true;
    try {
      const start = performance.now();
      while (
        serial === this.seekSerial &&
        !this.fileEnded &&
        this.audioBufferSeconds() < targetSeconds &&
        performance.now() - start < 2000
      ) {
        await this.feedAudioDecoder();
        if (this.audioBufferSeconds() >= targetSeconds) break;
        await this.refillUntilPacketsAvailable(this.audioPacketQueue, serial, 250);
        await new Promise((r) => setTimeout(r, 5));
      }
    } finally {
      this._priming = wasPriming;
    }
  }

  async showInitialFrame() {
    if (this.videoStreamIndex === -1) return;
    const serial = this.seekSerial;
    const wasPriming = this._priming;
    this._priming = true;
    try {
      await this.refillUntilPacketsAvailable(this.videoPacketQueue, serial, 1000);
      await this.feedVideoDecoder();
      const start = performance.now();
      while (this.videoFrameBuffer.length === 0 && performance.now() - start < 1000) {
        await this.feedVideoDecoder();
        await new Promise((r) => setTimeout(r, 5));
      }
    } finally {
      this._priming = wasPriming;
    }
    if (this.videoFrameBuffer.length > 0) {
      this.pausedVideoTime = this.videoFrameBuffer[0].timestamp / 1000;
      this.renderVideo();
    }
  }

  async seek(seconds, videoTimeStart) {
    const serial = ++this.seekSerial;
    self.postMessage({ type: "buffering", buffering: true });
    if (!this.formatContext) {
      console.warn("Format context not initialized");
      self.postMessage({ type: "buffering", buffering: false });
      return;
    }

    this.isSeeking = true;
    this._clockFrozen = false;
    await this.resetPipelineForSeek();
    var seekStream =
      this.videoStreamIndex != -1
        ? this.videoStreamIndex
        : this.audioStreamIndex != -1
          ? this.audioStreamIndex
          : -1;
    const timestamp = this.streamTimestamp(seconds, seekStream);

    let ret = await this.libav.av_seek_frame(
      this.formatContext,
      seekStream,
      timestamp,
      0,
      this.libav.AVSEEK_FLAG_BACKWARD,
    );
    if (ret < 0) {
      // Some demuxers behave better with avformat_seek_file's bounded helper.
      ret = await this.libav.avformat_seek_file_max(
        this.formatContext,
        seekStream,
        timestamp,
        0,
        this.libav.AVSEEK_FLAG_BACKWARD,
      );
    }
    if (ret < 0) {
      console.error("Error seeking:", await this.libav.ff_error(ret));
      this.isSeeking = false;
      self.postMessage({ type: "buffering", buffering: false });
      return;
    }

    if (serial !== this.seekSerial) return;
    this.clearPacketQueues();
    this.closeVideoFrames();
    this.drainAudioRingBuffer();
    // Subtitle cues are absolute: keep the map across seeks. Clearing it
    // made an SRT cue that was already collected vanish after a seek, and the
    // new read could take longer than the UI update. The overlay clears its
    // DOM immediately (subtitleSeek) and repopulates from the valid cue.
    self.postMessage({ type: "subtitleSeek", time: seconds });
    this.fileEnded = false;
    this.audioPrerollTargetSeconds = this.audioStreamIndex !== -1 ? seconds : null;

    this.pausedVideoTime = seconds * 1000;
    this.videoTimeStart = performance.now();
    this.isSeeking = false;

    var queue =
      this.audioStreamIndex != -1
        ? this.audioPacketQueue
        : this.videoPacketQueue; // audio is more accurate because of more data
    let hasPackets = await this.refillUntilPacketsAvailable(queue, serial, 4000);
    if (!hasPackets && serial === this.seekSerial) {
      hasPackets = await this.refillUntilPacketsAvailable(queue, serial, 4000);
    }
    if (!hasPackets || serial !== this.seekSerial) {
      // Never leave the player frozen after a failed remote seek: re-anchor
      // and restart feeds/render loop, even without packets.
      console.warn("No packets available after seek — resuming");
      this.audioPrerollTargetSeconds = null;
      this.pausedVideoTime = seconds * 1000;
      this.videoTimeStart = performance.now();
      this._clockFrozen = false;
      this._playStartedAt = performance.now();
      self.postMessage({ type: "offsetMediaTime", mediaTime: seconds });
      self.postMessage({ type: "buffering", buffering: false });
      if (this.isPlaying) {
        this.startAudioRefillTimer();
        this.schedulePipelinePump();
      }
      this.scheduleRenderLoop();
      return;
    }
    let packet = queue[0];
    const time = this.packetTimeSeconds(packet) ?? seconds;

    console.log(
      "seeked to",
      time,
      "seconds (asked for",
      seconds,
      ")\ntimestamp from",
      this.audioStreamIndex != -1 ? "audio" : "video",
    );

    const displayTime = await this.prerollVideoTo(seconds, serial);
    if (serial !== this.seekSerial) return;
    console.log(
      "displaying seek frame at",
      displayTime,
      "seconds (delta",
      displayTime - seconds,
      ")",
    );
    this.pausedVideoTime = displayTime * 1000;
    this.videoTimeStart = performance.now();
    this.audioPrerollTargetSeconds = this.audioStreamIndex !== -1 ? displayTime : null;
    await this.primeAudioBuffer(serial);
    if (serial !== this.seekSerial) return;
    this.pausedVideoTime = displayTime * 1000;
    this.videoTimeStart = performance.now();
    self.postMessage({ type: "offsetMediaTime", mediaTime: displayTime });
    self.postMessage({ type: "buffering", buffering: false });
    this._clockFrozen = false;
    this.schedulePipelinePump();
    this.scheduleRenderLoop();
  }

  async changeStream(streamType, streamIndex) {
    if (streamType === "audio" && (this.audioDisabled || !this._sabAvailable)) {
      self.postMessage({
        type: "audioUnavailable",
        message: this._sabAvailable ? "audio decoder unavailable" : "SharedArrayBuffer unavailable",
      });
      return;
    }
    const tSwitch = performance.now();
    console.log(`Changing ${streamType} stream to index ${streamIndex}`);
    const serial = ++this.seekSerial;
    self.postMessage({ type: "buffering", buffering: true });
    this.isSeeking = true;
    this.cancelRenderLoop();

    // Reset (not flush) the other decoder: a flush hangs forever on a
    // stuck decoder, and the position jumps anyway (seek backward) so
    // in-flight frames are stale. Mirror of resetDecodersForSeek.
    if (streamType === "audio" && this.WCVideoDecoder) {
      try {
        if (this.WCVideoDecoder.state == "configured") {
          this.WCVideoDecoder.reset();
          if (this.videoConfig) this.WCVideoDecoder.configure(this.videoConfig);
        }
      } catch (e) { console.warn("video reset on audio switch:", e); }
    } else if (streamType === "video") {
      try {
        if (this.WCAudioDecoder && this.WCAudioDecoder.state == "configured") {
          this.WCAudioDecoder.reset();
          if (this.audioConfig) this.WCAudioDecoder.configure(this.audioConfig);
        } else if (this.AudioDecoderCodecContext) {
          await this.libav.avcodec_flush_buffers(this.AudioDecoderCodecContext);
        }
      } catch (e) { console.warn("audio reset on video switch:", e); }
      if (this.feedAudioDecoderTimeout) {
        clearTimeout(this.feedAudioDecoderTimeout);
        this.feedAudioDecoderTimeout = null;
      }
    }

    const currentTime = this.currentVideoTime() / 1000;
    // Freeze the clock during the operation (slow SW AC-3 decoder): otherwise
    // wall time advances and the re-anchor produces an audible jump backward.
    this.pausedVideoTime = currentTime * 1000;
    this.videoTimeStart = performance.now();
    this._playStartedAt = performance.now(); // no drift alert during the switch
    // Freeze the clock: otherwise wall time keeps running during buffering
    // and the video ends up seconds ahead of the audio.
    this._clockFrozen = true;
    if (this.feedAudioDecoderTimeout) {
      clearTimeout(this.feedAudioDecoderTimeout);
      this.feedAudioDecoderTimeout = null;
    }

    if (streamType === "audio") {
      this.audioStreamIndex = streamIndex;
      await this.cleanupAudio();
      await this.setupAudioDecoder();
    } else if (streamType === "video") {
      this.videoStreamIndex = streamIndex;
      await this.cleanupVideo();
      await this.setupVideoDecoder();
      // (Canvas sizing: render-worker, per frame.)
    } else {
      console.warn(`Unknown stream type: ${streamType}`);
      this.isSeeking = false;
      return;
    }

    // Update stream selection in availableStreams
    if (this.availableStreams[streamType]) {
      for (const stream of this.availableStreams[streamType]) {
        stream.selected = stream.index === streamIndex;
      }
    }

    // Reset fileEnded so refill can read new packets
    this.fileEnded = false;

    // Seek demuxer to current playback position
    let seekStream =
      this.videoStreamIndex != -1
        ? this.videoStreamIndex
        : this.audioStreamIndex;
    let seekRes = 0;
    if (seekStream != -1 && this.formatContext) {
      let timebase =
        this.streams[seekStream].time_base_den /
        this.streams[seekStream].time_base_num;
      let timestamp = currentTime * timebase;
      if (this._openCache?.kind === "mp4" && streamType === "audio") {
        seekRes = this.libav.avformat_seek_file_nowait(
          this.formatContext, seekStream, timestamp,
        );
      } else {
        seekRes = await this.libav.avformat_seek_file_max(
          this.formatContext,
          seekStream,
          timestamp,
          0,
          0,
        );
      }
      if (seekRes < 0) {
        console.error(
          "Error seeking during stream change:",
          await this.libav.ff_error(seekRes),
        );
      }
    }

    // Clear old data and refill from seeked position
    this.clearPacketQueues();
    this.videoFrameBuffer.forEach((frame) => frame.close());
    this.videoFrameBuffer = [];
    this._videoDecodeInFlight = 0;
    this.postRenderClear();
    if (this.ringbuffer) {
      this.ringbuffer.pop(new Float32Array(this.ringbuffer.available_read()));
    }

    var queue =
      this.audioStreamIndex != -1
        ? this.audioPacketQueue
        : this.videoPacketQueue;
    // A single short wait: if the read RPC is slow (demux saturated by
    // 4K), we do not block the UI for 5 more seconds — we resume, and
    // pumping will fill the audio as soon as packets arrive.
    const hasPackets = await this.refillUntilPacketsAvailable(
      queue, serial, 1500, streamType === "audio" ? { audioFirst: true } : null,
    );
    if (serial !== this.seekSerial) return;
    if (!hasPackets || queue.length == 0) {
      // NEVER leave the render loop stopped (otherwise the image freezes until
      // a pause). We resume, even without audio priming.
      console.warn("No packets available after stream change — resuming without priming");
      this.isSeeking = false;
      this.audioPrerollTargetSeconds = null;
      this._clockFrozen = false;
      this.pausedVideoTime = currentTime * 1000;
      this.videoTimeStart = performance.now();
      this._playStartedAt = performance.now();
      this._skipVideoBeforeUs = currentTime * 1e6 - 50000;
      self.postMessage({ type: "offsetMediaTime", mediaTime: currentTime });
      self.postMessage({ type: "buffering", buffering: false });
      if (this.isPlaying) {
        this.startAudioRefillTimer();
        this.schedulePipelinePump();
      }
      this.scheduleRenderLoop();
      return;
    }

    // Resume: for an AUDIO-only change, NO video preroll (decoding
    // the 4K GOP up to the position took seconds). We anchor on
    // currentTime; video realigns through presentation. For a video
    // change, preroll like a seek (chooses displayTime).
    let displayTime = currentTime;
    if (streamType !== "audio") {
      displayTime = await this.prerollVideoTo(currentTime, serial);
      if (serial !== this.seekSerial) return;
    }
    this._clockFrozen = false;
    this.pausedVideoTime = displayTime * 1000;
    this.videoTimeStart = performance.now();
    this._playStartedAt = performance.now(); // drift grace after switch
    // After a switch, video re-decodes from the keyframe (frames
    // late). Displaying them "as fast as possible" produced a fast-forward;
    // they are skipped without presentation until the first on-time frame.
    this._skipVideoBeforeUs = displayTime * 1e6 - 50000;
    if (this.isPlaying) {
      this.videoTimeStart = performance.now();
    }
    this.audioPrerollTargetSeconds = this.audioStreamIndex !== -1 ? displayTime : null;
    await this.primeAudioBuffer(serial);
    if (serial !== this.seekSerial) return;

    // Do not start audio before video has an on-time frame:
    // otherwise you hear audio alone, then video catches up at high speed.
    if (this.videoStreamIndex !== -1 && this._skipVideoBeforeUs != null) {
      const skip = this._skipVideoBeforeUs;
      const deadline = performance.now() + 800;
      const hasDue = () => this.videoFrameBuffer.some((f) => {
        try { return f.timestamp >= skip; } catch { return false; }
      });
      const wasPriming = this._priming;
      this._priming = true;
      try {
        while (serial === this.seekSerial && performance.now() < deadline && !hasDue()) {
          // Discard the pre-switch backlog to let the rest in.
          while (this.videoFrameBuffer.length > 0) {
            let old = false;
            try { old = this.videoFrameBuffer[0].timestamp < skip; } catch {}
            if (!old || this.videoFrameBuffer.length === 1) break;
            const f = this.videoFrameBuffer.shift();
            try { f.close(); } catch {}
          }
          await this.feedVideoDecoder();
          await new Promise((r) => setTimeout(r, 5));
        }
      } finally {
        this._priming = wasPriming;
      }
    }
    if (serial !== this.seekSerial) return;
    this.isSeeking = false;
    // Offset BEFORE resuming: the AudioContext is still suspended, so the offset
    // is computed from its frozen currentTime (otherwise race → drift).
    self.postMessage({ type: "offsetMediaTime", mediaTime: displayTime });
    self.postMessage({ type: "buffering", buffering: false });

    // Restart decoder feeds (cleanupAudio stopped the refill timer)
    if (this.isPlaying) {
      this.startAudioRefillTimer();
      this.schedulePipelinePump();
    }
    this.scheduleRenderLoop();
    console.info(
      `[stream] ${streamType} → ${streamIndex} ready in ${Math.round(performance.now() - tSwitch)} ms`,
    );
  }

  // Subtitle selection: full scan on a dedicated session (A/V cursors
  // untouched), decoding into absolute cues (seek has nothing to redo).
  // Light and seek-free: no buffering, no decoder reset.
  subCueKey(c) {
    return `${c.startNs}:${c.endNs}:${c.text}`;
  }

  postSubProgress(force = false) {
    if (!this._subParser) return;
    const now = performance.now();
    if (!force && now - (this._subProgressPostedAt ?? 0) < 500) {
      if (!this._subProgressTimer) {
        this._subProgressTimer = setTimeout(() => {
          this._subProgressTimer = null;
          this.postSubProgress(true);
        }, 500);
      }
      return;
    }
    this._subProgressPostedAt = now;
    const cues = [...this._subProgress.values()].sort((a, b) => a.startNs - b.startNs);
    this.subtitleCues = cues;
    if (!this._subProgressLogged && cues.length) {
      this._subProgressLogged = true;
      console.info(`[sub] progressive: ${cues.length} cue(s) collected so far`);
    }
    self.postMessage({ type: "subtitleCuesProgress", cues });
  }

  async selectSubtitle(streamIndex) {
    this.subtitleStreamIndex = streamIndex;
    this.subtitleCues = [];
    this._subFullScan = false;
    this._subParser = null;
    this._subProgress = new Map();
    this._subProgressPostedAt = 0;
    if (this._subProgressTimer) {
      clearTimeout(this._subProgressTimer);
      this._subProgressTimer = null;
    }
    // A previous scan (or a track change) cancels the previous one.
    try { this._subScan?.terminate(); } catch {}
    this._subScan = null;
    if (streamIndex === -1 || streamIndex == null) {
      this._subMode = "text";
      self.postMessage({ type: "subtitleMode", mode: "text" });
      self.postMessage({ type: "subtitleCues", cues: [] });
      return;
    }
    const st = this.streams[streamIndex];
    const family = st?.codecpar?.family ?? "";
    const vs = this.availableStreams?.video?.find((v) => v.selected) ?? this.availableStreams?.video?.[0];
    const advanced = family === "ass" || family === "pgs" || family === "vobsub";
    let parse = null;
    if (advanced) {
      this._subMode = family === "ass" ? "ass" : "bitmap";
      this._subParser = null;
      this._subFamily = family;
      const rawHeader = st.codecpar?.extradata ?? st.codecpar?.codecPrivate ?? null;
      const header = family === "ass" ? sanitizeAssHeader(rawHeader) : rawHeader;
      // ASS commonly embeds its fonts in Matroska attachments (JK Gothic M for
      // Japanese karaoke, Open Sans for Latin). Feed them to libass so glyphs
      // and karaoke styles match the authoring file.
      let fontData = [];
      if (family === "ass") {
        try {
          const r = await this.demuxCall("attachments");
          fontData = (r.attachments ?? []).map((a) => ({
            name: a.name || "font.ttf",
            data: a.data,
          }));
        } catch (e) {
          console.warn("[sub] attachments:", e?.message ?? e);
        }
      }
      self.postMessage({
        type: "subtitleMode",
        mode: this._subMode,
        family,
        header,
        fontData,
        width: family === "ass"
          ? (Number(vs?.width ?? 0) || 1920)
          : (Number(st.codecpar?.width ?? 0) || 1920),
        height: family === "ass"
          ? (Number(vs?.height ?? 0) || 1080)
          : (Number(st.codecpar?.height ?? 0) || 1080),
      });
      self.postMessage({ type: "subtitleCues", cues: [] });
      console.info(`[sub] ${family} → ${this._subMode} renderer`);
    } else {
      this._subMode = "text";
      self.postMessage({ type: "subtitleMode", mode: "text" });
      parse = family === "srt" ? parseSrtPacket
        : family === "ass" ? parseAssStyledPacket
        : family === "tx3g" ? parseTx3gSample : null;
      if (!parse) {
        console.warn(`[sub] unsupported family: ${family || "?"} (text only v1)`);
        self.postMessage({ type: "subtitleCues", cues: [] });
        return;
      }
      this._subParser = parse;
      this._subFamily = family;
    }

    // Windowed scan around the current position in a dedicated worker. The
    // old full-file scan downloaded the whole source (minutes on large/remote
    // files) just to list cues; playback reads already feed the live track.
    // The window gives the current subtitles immediately, and seeks are
    // refilled by the normal demux.
    const sizeBytes = Number(this._openCache?.sizeBytes ?? 0);
    // Advanced tracks are fed by the playback demux itself. On a large source
    // a second scan session would download the (sometimes huge) ASS header
    // again; skip it and let the live reads stream the chunks.
    if (advanced && sizeBytes > 200 * 1024 * 1024) {
      console.info("[sub] advanced subtitles: progressive chunks only");
      return;
    }
    const nowNs = Math.max(0, this.currentVideoTime()) * 1e6;
    const startNs = Math.max(0, nowNs - 5 * 1e9);
    const endNs = nowNs + 120 * 1e9;
    console.info(
      `[sub] windowed scan ${(sizeBytes / 1048576) | 0} MiB around ${(startNs / 1e9).toFixed(0)}s`,
    );

    // Scan in a DEDICATED WORKER: the playback demux is never blocked
    // (doing it here serialized the RPC mutex for seconds → audio
    // starved, drift, stall — seen on a 24 min episode).
    try {
      const worker = new Worker(new URL("./sub-scan-worker.js", import.meta.url), { type: "module" });
      this._subScan = worker;
      const token = (this._subScanToken = (this._subScanToken ?? 0) + 1);
      worker.onmessage = (e) => {
        const d = e.data;
        if (token !== this._subScanToken || this._subScan !== worker) return;
        if (d?.type === "cues") {
          this._subFullScan = true;
          if (this._subMode === "ass" || this._subMode === "bitmap") {
            const chunks = [];
            for (const p of d.packets ?? []) {
              const tbN = Number(p.time_base_num ?? 1);
              const tbD = Number(p.time_base_den ?? 1000000000);
              const ticksToMs = (v) => Number(v ?? 0) * tbN / tbD * 1000;
              chunks.push({ data: p.data, startMs: ticksToMs(p.pts), durationMs: ticksToMs(p.duration) });
            }
            if (chunks.length) {
              const transfer = chunks
                .map((c) => c.data?.buffer)
                .filter((b) => b instanceof ArrayBuffer);
              self.postMessage({ type: "subtitleChunks", chunks }, transfer);
            }
            console.log(`[sub] track ${streamIndex} (${family}): ${chunks.length} bitmap/ASS chunks`);
          } else {
            const cues = [];
            for (const p of d.packets ?? []) {
              const c = packetToCue(p, parse(p.data));
              if (c) cues.push(c);
            }
            cues.sort((a, b) => a.startNs - b.startNs);
            this.subtitleCues = cues;
            this._subProgress = new Map(cues.map((c) => [this.subCueKey(c), c]));
            console.log(`[sub] track ${streamIndex} (${family}): ${cues.length} cues in ${d.ms} ms`);
            self.postMessage({ type: "subtitleCues", cues });
          }
        } else if (d?.type === "error") {
          console.warn("[sub] scan failed:", d.error);
          self.postMessage({ type: "subtitleCues", cues: [] });
        }
        try { worker.terminate(); } catch {}
        if (this._subScan === worker) this._subScan = null;
      };
      worker.onerror = (err) => {
        console.warn("[sub] scan worker:", err?.message ?? err);
        if (token === this._subScanToken) self.postMessage({ type: "subtitleCues", cues: [] });
        try { worker.terminate(); } catch {}
        if (this._subScan === worker) this._subScan = null;
      };
      worker.postMessage({
        type: "start", url: this._openUrl, trackIdx: streamIndex,
        startNs, endNs,
      });
    } catch (e) {
      console.warn("[sub] scan failed:", e?.message ?? e);
      self.postMessage({ type: "subtitleCues", cues: [] });
    }
  }

  async cleanupAudio() {
    this.stopAudioRefillTimer();
    if (this.WCAudioDecoder) {
      if (this.WCAudioDecoder.state == "configured")
        this.WCAudioDecoder.close();
      this.WCAudioDecoder = null;
    }
    this.audioUseWebCodecs = false;
    this.audioConfig = null;
    if (this.AudioDecoderCodecContext) {
      await this.libav.ff_free_decoder(
        this.AudioDecoderCodecContext,
        this.AudioDecoderPacket,
        this.AudioDecoderFrame,
      );
      this.AudioDecoderCodecContext = null;
      this.AudioDecoderPacket = null;
      this.AudioDecoderFrame = null;
    }
    if (this.feedAudioDecoderTimeout) {
      clearTimeout(this.feedAudioDecoderTimeout);
      this.feedAudioDecoderTimeout = null;
    }

    this.audioPacketQueue = [];

    if (this.ringbuffer) {
      this.ringbuffer.pop(new Float32Array(this.ringbuffer.available_read()));
    }
  }

  async setupAudioDecoder() {
    if (!this._sabAvailable) throw new Error("SharedArrayBuffer unavailable");
    // Try to setup WebCodecs AudioDecoder, fallback to libav if not supported
    this.audioUseWebCodecs = false;
    var codecpar = await this.libav.ff_copyout_codecpar(
      this.streams[this.audioStreamIndex].codecpar,
    );
    this.audioSampleRate = codecpar.sample_rate;
    this.channelCount = codecpar.channels;

    let sampleCountIn500ms =
      this.DATA_BUFFER_DURATION * this.audioSampleRate * this.channelCount;
    this.sharedArrayBuffer = RingBuffer.getStorageForCapacity(
      sampleCountIn500ms,
      Float32Array,
    );
    this.ringbuffer = new RingBuffer(this.sharedArrayBuffer, Float32Array);

    const audioConfig = await LibAVJSWebCodecs.audioStreamToConfig(
      this.streams[this.audioStreamIndex].codecpar,
    );
    this.audioConfig = audioConfig;
    // Safari < 18.7 and some builds have no AudioDecoder at all; do not let a
    // ReferenceError abort media init — use the LibAV.js audio fallback.
    let audioWebCodecsSupported = false;
    if (typeof AudioDecoder !== "undefined") {
      try {
        audioWebCodecsSupported = (await AudioDecoder.isConfigSupported(audioConfig)).supported;
      } catch (e) {
        console.warn("[audio] AudioDecoder.isConfigSupported failed:", e?.message ?? e);
      }
    } else {
      console.info("[audio] AudioDecoder unavailable → LibAV.js fallback");
    }
    const requestedAudioMode = this._audioDecoderMode === "sw" ? "sw" :
      this._audioDecoderMode === "wasm" ? "wasm" : "hw";
    const wasmAudioCodec = /^(mp4a|opus|ac-3|ec-3|dts|pcm)/i.test(audioConfig.codec || "");
    const forceFallbackAudio = wasmAudioCodec &&
      (requestedAudioMode === "wasm" || this._forceFallback);
    if (requestedAudioMode === "wasm" && !wasmAudioCodec) {
      console.warn(
        `[audio] ${audioConfig.codec}: no WASM decoder, using WebCodecs`,
      );
    }
    if (audioWebCodecsSupported && !forceFallbackAudio) {
      const effectiveAudioMode = requestedAudioMode === "wasm" ? "hw" : requestedAudioMode;
      this.audioUseWebCodecs = true;
      this.audioDecoderMode = `webcodecs-${effectiveAudioMode}`;
      console.info(`[audio] → WebCodecs (${effectiveAudioMode === "sw" ? "software requested" : "HW preferred"})`);
      this.WCAudioDecoder = new AudioDecoder({
        output: this.bufferAudioSamples.bind(this),
        error: (e) => {
          if (e.name == "NotSupportedError") {
            console.warn(
              "Falling back to libav audio decoding due to NotSupportedError, should not happen normally.",
            );
            this.setupFallbackAudioDecoder();
          } else {
            console.error("AudioDecoder error:", e);
          }
        },
      });
      this.WCAudioDecoder.configure(audioConfig);
    } else {
      this.audioDecoderMode = "wasm";
      if (forceFallbackAudio) {
        console.log(`[audio] WASM decoder selected (${requestedAudioMode === "wasm" ? "user choice" : "?fallback=1"})`);
      }
      await this.setupFallbackAudioDecoder();
    }
    self.postMessage({
      type: "audioConfig",
      channelCount: this.channelCount,
      sampleRate: this.audioSampleRate,
      sharedArrayBuffer: this.sharedArrayBuffer,
    });
  }

  async setupFallbackAudioDecoder() {
    this.audioUseWebCodecs = false;
    this.audioDecoderMode = "wasm";
    this._audioDebugCount = 0;
    this._audioDecodeWarn = 0;
    if (this.WCAudioDecoder) {
      if (this.WCAudioDecoder.state == "configured")
        this.WCAudioDecoder.close();
      this.WCAudioDecoder = null;
    }
    const streamInfo = this.streams[this.audioStreamIndex];
    [
      ,
      this.AudioDecoderCodecContext,
      this.AudioDecoderPacket,
      this.AudioDecoderFrame,
    ] = await this.libav.ff_init_decoder(
      streamInfo.codec_id,
      streamInfo.codecpar,
    );
    console.log(
      `[audio] libav decoder init: codec=${streamInfo.codec_id} idx=${this.audioStreamIndex}`,
      `ch=${this.channelCount} sr=${this.audioSampleRate}`,
    );
  }

  async cleanupVideo() {
    if (this.WCVideoDecoder) {
      if (this.WCVideoDecoder.state == "configured")
        this.WCVideoDecoder.close();
      this.WCVideoDecoder = null;
    }
    if (this.VideoDecoderCodecContext) {
      await this.libav.ff_free_decoder(
        this.VideoDecoderCodecContext,
        this.VideoDecoderPacket,
        this.VideoDecoderFrame,
      );
      this.VideoDecoderCodecContext = null;
      this.VideoDecoderPacket = null;
      this.VideoDecoderFrame = null;
    }
    this.videoUseWebCodecs = false;
    this.videoConfig = null;
    this.videoPacketQueue = [];
    this.PACKET_QUEUE_BYTES_VIDEO = 0;
    this.videoFrameBuffer.forEach((frame) => frame.close());
    this.videoFrameBuffer = [];
    this._videoDecodeInFlight = 0;
    this.postRenderClear();
  }

  /** Color/HDR state of the current video stream → render worker (tone mapping).
   *  Read from codecpar.color (container + VUI, cf. demux-compat). */
  sendColorState() {
    const c = this.streams?.[this.videoStreamIndex]?.codecpar?.color ?? null;
    const state = {
      mode: hdrMode(c),
      bt2020: c?.primaries === "bt2020" || String(c?.matrix ?? "").startsWith("bt2020"),
      peak: 203,
      maxCLL: c?.maxCLL ?? 0,
    };
    try { this.renderPort?.postMessage({ type: "color", state }); } catch {}
    if (state.mode !== "sdr") {
      console.log(`[hdr] stream ${state.mode}${state.bt2020 ? " BT.2020" : ""} → SDR tone mapping (${state.peak} nits)`);
    }
  }

  applyPacketQueuePolicy() {
    const vs = this.availableStreams?.video?.find((v) => v.selected)
      ?? this.availableStreams?.video?.[0];
    this._heavyVideo = isHeavyVideoSource(vs?.width, vs?.height);
    this.PACKET_QUEUE_MIN_SIZE = packetQueueTarget({ heavy: this._heavyVideo });
    // Keep the decoder closer to the clock on 4K: a deep decoder queue +
    // buffer overflowed the 12-frame cap and dropped ~12-15 frames/s on
    // Chrome even when the renderer was idle.
    this.FRAME_BUFFER_TARGET_SIZE = this._heavyVideo ? 4 : 5;
  }

  announceVideoDecoder(mode, videoConfig, vs, requestedMode = null) {
    this.videoDecoderMode = mode;
    this.videoDecoderRequested = requestedMode ?? this._videoDecoderMode;
    self.postMessage({
      type: "videoDecoderMode",
      mode,
      requestedMode: this.videoDecoderRequested,
      hardwareAcceleration: videoConfig?.hardwareAcceleration ?? null,
      codec: videoConfig?.codec ?? null,
      width: vs?.width ?? null,
      height: vs?.height ?? null,
      softwareForced: this.videoDecoderRequested === "sw",
    });
  }

  async setupVideoDecoder() {
    this.videoUseWebCodecs = false;
    let videoConfig = await LibAVJSWebCodecs.videoStreamToConfig(
      this.streams[this.videoStreamIndex].codecpar,
    );
    const requestedVideoMode = this._videoDecoderMode === "wasm" ? "wasm" :
      this._videoDecoderMode === "sw" ? "sw" :
      this._forceSW ? "sw" : "hw";
    if (requestedVideoMode === "sw") {
      // Firefox bug #2054811 workaround (VA-API stretching on padded H264,
      // fixed in branch 157): force the browser's software decoder.
      // https://bugzilla.mozilla.org/show_bug.cgi?id=2054811
      videoConfig = { ...videoConfig, hardwareAcceleration: "prefer-software" };
    } else if (requestedVideoMode === "hw") {
      videoConfig = { ...videoConfig, hardwareAcceleration: "prefer-hardware" };
    }
    this.sendColorState();
    let webCodecsSupported = false;
    try {
      webCodecsSupported = (await VideoDecoder.isConfigSupported(videoConfig)).supported;
    } catch (e) {
      console.warn("WebCodecs video config not supported, using LibAV.js fallback:", e);
    }
    // "prefer-hardware" is only a hint; if the browser rejects it, retry the
    // neutral config before giving up on WebCodecs.
    if (!webCodecsSupported && requestedVideoMode === "hw") {
      try {
        const neutral = { ...videoConfig, hardwareAcceleration: "no-preference" };
        if ((await VideoDecoder.isConfigSupported(neutral)).supported) {
          videoConfig = neutral;
          webCodecsSupported = true;
        }
      } catch {}
    }
    this.videoConfig = videoConfig;
    const vs = this.availableStreams.video.find(
      (v) => v.index === this.videoStreamIndex,
    );
    // 4K-class sources are too heavy for the WASM software decoders and for
    // a deep packet queue: never switch them to software automatically, and
    // keep the read-ahead shallow (see video-fallback-policy.js).
    this.applyPacketQueuePolicy();
    const wasmVideoCodec =
      /^(avc1|avc3|hvc1|hev1|mp4v|h263|mjpeg|mpeg2video)/i.test(videoConfig.codec || "");
    const forceFallbackVideo = wasmVideoCodec &&
      (requestedVideoMode === "wasm" || this._forceFallback);
    if (requestedVideoMode === "wasm" && !wasmVideoCodec) {
      console.warn(
        `[video] ${videoConfig.codec}: no WASM decoder, using WebCodecs`,
      );
    }
    if (webCodecsSupported && !forceFallbackVideo) {
      this.videoUseWebCodecs = true;
      this.WCVideoDecoder = new VideoDecoder({
        output: this.bufferVideoFrame.bind(this),
        error: (e) => console.error("VideoDecoder error:", e),
      });
      const effectiveMode = requestedVideoMode === "wasm" ? "hw" : requestedVideoMode;
      this.WCVideoDecoder.configure(videoConfig);
      this.announceVideoDecoder("webcodecs", videoConfig, vs, effectiveMode);
      console.info(
        `[video] ${videoConfig.codec} ${vs?.width ?? "?"}x${vs?.height ?? "?"}` +
          ` → WebCodecs (${effectiveMode === "sw" ? "software requested" : "HW preferred"}),` +
          ` frame max ${this.frameBufferMax()}, decQ max ${this.decoderQueueMax()},` +
          ` queue ${this.PACKET_QUEUE_MIN_SIZE}`,
      );
      if (this._heavyVideo && effectiveMode !== "sw") {
        console.warn(
          `[video] source ${vs?.width}x${vs?.height}: heavy decode + upload` +
            " — late frames will be dropped (audio stays in sync)",
        );
      }
    } else {
      if (forceFallbackVideo) {
        console.log(`[video] WASM decoder selected (${requestedVideoMode === "wasm" ? "user choice" : "?fallback=1"})`);
      }
      console.warn(
        `[video] ${videoConfig.codec} → WASM software decoder (${requestedVideoMode === "wasm" ? "user choice" : "WebCodecs unavailable"})`,
      );
      await this.setupFallbackVideoDecoder();
      this.announceVideoDecoder("wasm", videoConfig, vs, "wasm");
    }
  }

  async setupFallbackVideoDecoder() {
    this.videoUseWebCodecs = false;
    if (this.WCVideoDecoder) {
      if (this.WCVideoDecoder.state == "configured") this.WCVideoDecoder.close();
      this.WCVideoDecoder = null;
    }
    [
      ,
      this.VideoDecoderCodecContext,
      this.VideoDecoderPacket,
      this.VideoDecoderFrame,
    ] = await this.libav.ff_init_decoder(
      this.streams[this.videoStreamIndex].codec_id,
      this.streams[this.videoStreamIndex].codecpar,
      { threads: this._hevcThreads },
    );
    console.log("Using LibAV.js video decoder fallback");
  }

  clampByte(value) {
    return value < 0 ? 0 : value > 255 ? 255 : value;
  }

  frameTimestampUs(frame) {
    if (frame.pts == null || frame.pts < 0) return 0;
    const stream = this.streams[this.videoStreamIndex];
    const timeBaseNum = (frame.time_base_num && frame.time_base_den) ? frame.time_base_num : (stream?.time_base_num || 1);
    const timeBaseDen = (frame.time_base_num && frame.time_base_den) ? frame.time_base_den : (stream?.time_base_den || 1000000);
    return Math.round((frame.pts * timeBaseNum * 1000000) / timeBaseDen);
  }

  packetTimestampUs(packet) {
    const seconds = this.packetTimeSeconds(packet);
    return seconds == null ? 0 : Math.round(seconds * 1000000);
  }

  planeSample(frame, plane, x, y, fallbackStride) {
    if (frame.layout) {
      const layout = frame.layout[plane];
      return frame.data[layout.offset + y * layout.stride + x];
    }

    const data = frame.data[plane];
    if (Array.isArray(data[0])) return data[y][x];
    const stride = fallbackStride;
    return data[y * stride + x];
  }

  chromaSampleBilinear(frame, plane, cx, cy, chromaWidth, chromaHeight, fallbackStride) {
    const x0 = Math.floor(cx);
    const y0 = Math.floor(cy);
    const x1 = Math.min(x0 + 1, chromaWidth - 1);
    const y1 = Math.min(y0 + 1, chromaHeight - 1);
    const fx = cx - x0;
    const fy = cy - y0;

    const s00 = this.planeSample(frame, plane, x0, y0, fallbackStride);
    const s10 = this.planeSample(frame, plane, x1, y0, fallbackStride);
    const s01 = this.planeSample(frame, plane, x0, y1, fallbackStride);
    const s11 = this.planeSample(frame, plane, x1, y1, fallbackStride);

    const top = (1 - fx) * s00 + fx * s10;
    const bot = (1 - fx) * s01 + fx * s11;
    return (1 - fy) * top + fy * bot;
  }

  async libavNv12FrameToRgbaVideoFrame(frame) {
    const width = frame.width;
    const height = frame.height;
    const rgba = new Uint8Array(width * height * 4);
    const chromaWidth = Math.ceil(width / 2);
    const chromaHeight = Math.ceil(height / 2);

    let lumaOffset = 0, lumaStride = width;
    let uvOffset = 0, uvStride = width * 2;
    if (frame.layout) {
      lumaOffset = frame.layout[0].offset;
      lumaStride = frame.layout[0].stride;
      uvOffset = frame.layout[1].offset;
      uvStride = frame.layout[1].stride;
    }

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const yy = frame.data[lumaOffset + y * lumaStride + x];
        const cx = x * 0.5;
        const cy = y * 0.5;
        const ux0 = Math.floor(cx);
        const uy0 = Math.floor(cy);
        const ux1 = Math.min(ux0 + 1, chromaWidth - 1);
        const uy1 = Math.min(uy0 + 1, chromaHeight - 1);
        const fx = cx - ux0;
        const fy = cy - uy0;

        const u00 = frame.data[uvOffset + uy0 * uvStride + ux0 * 2];
        const v00 = frame.data[uvOffset + uy0 * uvStride + ux0 * 2 + 1];
        const u10 = frame.data[uvOffset + uy0 * uvStride + ux1 * 2];
        const v10 = frame.data[uvOffset + uy0 * uvStride + ux1 * 2 + 1];
        const u01 = frame.data[uvOffset + uy1 * uvStride + ux0 * 2];
        const v01 = frame.data[uvOffset + uy1 * uvStride + ux0 * 2 + 1];
        const u11 = frame.data[uvOffset + uy1 * uvStride + ux1 * 2];
        const v11 = frame.data[uvOffset + uy1 * uvStride + ux1 * 2 + 1];

        const uTop = (1 - fx) * u00 + fx * u10;
        const uBot = (1 - fx) * u01 + fx * u11;
        const uu = (1 - fy) * uTop + fy * uBot;
        const vTop = (1 - fx) * v00 + fx * v10;
        const vBot = (1 - fx) * v01 + fx * v11;
        const vv = (1 - fy) * vTop + fy * vBot;

        const c = yy - 16;
        const d = uu - 128;
        const e = vv - 128;
        const out = (y * width + x) * 4;
        rgba[out] = this.clampByte((298 * c + 409 * e + 128) >> 8);
        rgba[out + 1] = this.clampByte((298 * c - 100 * d - 208 * e + 128) >> 8);
        rgba[out + 2] = this.clampByte((298 * c + 516 * d + 128) >> 8);
        rgba[out + 3] = 255;
      }
    }

    const clamped = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length);
    const imageData = new ImageData(clamped, width, height);
    return this.imageDataToVideoFrame(imageData, this.frameTimestampUs(frame));
  }

  async libavYuv420FrameToRgbaVideoFrame(frame) {
    const width = frame.width;
    const height = frame.height;
    const rgba = new Uint8Array(width * height * 4);
    const chromaWidth = Math.ceil(width / 2);
    const chromaHeight = Math.ceil(height / 2);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const yy = this.planeSample(frame, 0, x, y, width);
        const cx = x * 0.5;
        const cy = y * 0.5;
        const uu = this.chromaSampleBilinear(frame, 1, cx, cy, chromaWidth, chromaHeight, chromaWidth);
        const vv = this.chromaSampleBilinear(frame, 2, cx, cy, chromaWidth, chromaHeight, chromaWidth);
        const c = yy - 16;
        const d = uu - 128;
        const e = vv - 128;
        const out = (y * width + x) * 4;
        rgba[out] = this.clampByte((298 * c + 409 * e + 128) >> 8);
        rgba[out + 1] = this.clampByte((298 * c - 100 * d - 208 * e + 128) >> 8);
        rgba[out + 2] = this.clampByte((298 * c + 516 * d + 128) >> 8);
        rgba[out + 3] = 255;
      }
    }

    const clamped = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length);
    const imageData = new ImageData(clamped, width, height);
    return this.imageDataToVideoFrame(imageData, this.frameTimestampUs(frame));
  }

  /** WebCodecs colorSpace of the current video stream (null if SDR/unknown). */
  currentVideoColor() {
    const c = this.streams?.[this.videoStreamIndex]?.codecpar?.color ?? null;
    if (!c || hdrMode(c) === "sdr") return null;
    return toWebCodecsColorSpace(c);
  }

  async libavFrameToVideoFrame(frame) {
    if (frame.format == null) {
      console.warn("libav frame has no format, skipping");
      return null;
    }

    if (frame.format === 0) {
      return await this.libavI420FrameToVideoFrame(frame);
    }

    if (frame.format === 23) {
      return await this.libavNv12FrameToVideoFrame(frame);
    }

    if (typeof VideoFrame === "undefined" || this._forceRawFrames) {
      if (frame.format === 23) return await this.libavNv12FrameToRgbaVideoFrame(frame);
      if (frame.format === 0) return await this.libavYuv420FrameToRgbaVideoFrame(frame);
      console.warn("Raw/VideoFrame fallback unavailable for software frame format", frame.format);
      return null;
    }
    try {
      const yuv = LibAVJSWebCodecs.laFrameToVideoFrame(frame);
      const ts = yuv.timestamp;
      const bitmap = await createImageBitmap(yuv);
      yuv.close();
      return { bitmap, timestamp: ts, displayWidth: bitmap.width, displayHeight: bitmap.height, close() { bitmap.close() } };
    } catch (e) {
      console.warn("Bridge conversion failed for format", frame.format, "- trying manual fallback:", e);
      if (frame.format === 23) return await this.libavNv12FrameToRgbaVideoFrame(frame);
      if (frame.format === 0) return await this.libavYuv420FrameToRgbaVideoFrame(frame);
      return null;
    }
  }

  copyPlane(dst, dstOff, dstStride, src, srcOff, srcStride, width, rows, label) {
    if (srcStride === dstStride) {
      const len = dstStride * rows;
      dst.set(src.subarray(srcOff, srcOff + len), dstOff);
    } else {
      for (let y = 0; y < rows; y++) {
        const sOff = srcOff + y * srcStride;
        const dOff = dstOff + y * dstStride;
        for (let x = 0; x < width; x++) {
          dst[dOff + x] = src[sOff + x];
        }
      }
    }
  }

  async libavI420FrameToVideoFrame(frame) {
    if (typeof VideoFrame === "undefined" || this._forceRawFrames) {
      return await this.libavYuv420FrameToRgbaVideoFrame(frame);
    }
    const width = frame.width;
    const height = frame.height;
    const uvW = Math.ceil(width / 2);
    const uvH = Math.ceil(height / 2);
    const ySize = width * height;
    const uvSize = uvW * uvH;
    const cleanData = new Uint8Array(ySize + uvSize * 2);

    const l0 = frame.layout[0];
    const l1 = frame.layout[1];
    const l2 = frame.layout[2];

    this.copyPlane(cleanData, 0, width,
      frame.data, l0.offset, l0.stride, width, height);
    this.copyPlane(cleanData, ySize, uvW,
      frame.data, l1.offset, l1.stride, uvW, uvH);
    this.copyPlane(cleanData, ySize + uvSize, uvW,
      frame.data, l2.offset, l2.stride, uvW, uvH);

    const ts = this.frameTimestampUs(frame);
    const color = this.currentVideoColor();
    const vf = new VideoFrame(cleanData, {
      format: "I420",
      codedWidth: width,
      codedHeight: height,
      timestamp: ts,
      layout: [
        { offset: 0, stride: width },
        { offset: ySize, stride: uvW },
        { offset: ySize + uvSize, stride: uvW },
      ],
      ...(color ? { colorSpace: color } : {}),
    });
    if (color) {
      // HDR: keep the VideoFrame (createImageBitmap would convert it
      // to SDR 8-bit without tone mapping) — the WebGL renderer maps it itself.
      return { source: vf, timestamp: ts, displayWidth: width, displayHeight: height, close() { try { vf.close(); } catch {} } };
    }
    const bitmap = await createImageBitmap(vf);
    vf.close();
    return { bitmap, timestamp: ts, displayWidth: width, displayHeight: height, close() { bitmap.close() } };
  }

  async libavNv12FrameToVideoFrame(frame) {
    if (typeof VideoFrame === "undefined" || this._forceRawFrames) {
      return await this.libavNv12FrameToRgbaVideoFrame(frame);
    }
    const width = frame.width;
    const height = frame.height;
    const uvW = Math.ceil(width / 2) * 2;
    const uvH = Math.ceil(height / 2);
    const ySize = width * height;
    const uvSize = uvW * uvH;
    const cleanData = new Uint8Array(ySize + uvSize);

    const l0 = frame.layout[0];
    const l1 = frame.layout[1];

    this.copyPlane(cleanData, 0, width,
      frame.data, l0.offset, l0.stride, width, height);
    this.copyPlane(cleanData, ySize, uvW,
      frame.data, l1.offset, l1.stride, uvW, uvH);

    const ts = this.frameTimestampUs(frame);
    const color = this.currentVideoColor();
    const vf = new VideoFrame(cleanData, {
      format: "NV12",
      codedWidth: width,
      codedHeight: height,
      timestamp: ts,
      layout: [
        { offset: 0, stride: width },
        { offset: ySize, stride: uvW },
      ],
      ...(color ? { colorSpace: color } : {}),
    });
    if (color) {
      return { source: vf, timestamp: ts, displayWidth: width, displayHeight: height, close() { try { vf.close(); } catch {} } };
    }
    const bitmap = await createImageBitmap(vf);
    vf.close();
    return { bitmap, timestamp: ts, displayWidth: width, displayHeight: height, close() { bitmap.close() } };
  }

  rawFrameFromImageData(imageData, timestamp) {
    return {
      source: {
        kind: "rgba",
        data: imageData.data,
        width: imageData.width,
        height: imageData.height,
      },
      timestamp,
      displayWidth: imageData.width,
      displayHeight: imageData.height,
      close() {},
    };
  }

  async imageDataToVideoFrame(imageData, timestamp) {
    if (typeof VideoFrame === "undefined" || typeof createImageBitmap !== "function") {
      return this.rawFrameFromImageData(imageData, timestamp);
    }
    const bitmap = await createImageBitmap(imageData);
    return { bitmap, timestamp, displayWidth: bitmap.width, displayHeight: bitmap.height, close() { bitmap.close(); } };
  }

  // Communication with main thread

  async startOutput() {
    if (this.isPlaying) return;

    // "Fast" start (just loaded, or re-init): pre-fill the audio
    // ring BEFORE starting the clock, otherwise the worklet reads an empty ring
    // → silence + partial read for ~0.5s → the counter advances over silence
    // and video starts ahead (small permanent offset).
    if (
      this.audioStreamIndex !== -1 &&
      this.ringbuffer &&
      this.audioBufferSeconds() < 0.3
    ) {
      const serial = this.seekSerial;
      await this.primeAudioBuffer(serial, 0.45);
      if (serial !== this.seekSerial) return; // seek arrived during priming
    }

    this.isPlaying = true;
    this._clockFrozen = false;
    this._ringMin = null;
    this._slowWarned = false;
    this._slowCheckAt = performance.now();
    this._playStartedAt = performance.now();
    // A pause of 10+ s must not look like a decoder stall on resume: the
    // watchdog compares against the last decoder output, which is stale.
    this._lastVOutT = performance.now();
    this.startAudioRefillTimer();
    // Use the first buffered frame's timestamp as the reference time,
    // so the stale check works even when frames start at non-zero pts.
    if (this.videoFrameBuffer.length > 0 && this.pausedVideoTime === 0) {
      this.pausedVideoTime = this.videoFrameBuffer[0].timestamp / 1000;
    }
    this.videoTimeStart = performance.now();
    self.postMessage({ type: "videoStatus", isPlaying: this.isPlaying });
    // Re-anchor the audio clock on the actual start (frames + primed ring).
    // Without this, if the AudioContext started on click (user gesture) during
    // priming (~0.5 s), its counter advances over silence: video appears
    // 0.5 s behind and all its frames are dropped as "stale".
    try {
      self.postMessage({
        type: "offsetMediaTime",
        mediaTime: (this.pausedVideoTime ?? 0) / 1000,
      });
    } catch {}
    this.scheduleRenderLoop();
    this.schedulePipelinePump();
  }

  stopOutput() {
    if (!this.isPlaying) return;

    this.isPlaying = false;
    this._clockFrozen = false;
    this.stopAudioRefillTimer();
    this.pausedVideoTime =
      this.pausedVideoTime + (performance.now() - this.videoTimeStart);
    this.cancelRenderLoop();
    self.postMessage({ type: "videoStatus", isPlaying: this.isPlaying });
  }

  scheduleRenderLoop() {
    if (this.renderRafId !== null || !this.isPlaying || this.isSeeking) return;
    this.renderRafId = self.requestAnimationFrame(() => {
      this.renderRafId = null;
      this.renderVideoLoop();
    });
  }

  cancelRenderLoop() {
    if (this.renderRafId !== null) {
      self.cancelAnimationFrame(this.renderRafId);
      this.renderRafId = null;
    }
  }

  /** Audio refill independent of the video frame rate (4K60: pumping
   * triggered by each frame must not delay the audio ring). */
  startAudioRefillTimer() {
    if (this._audioTimer || this.audioStreamIndex === -1) return;
    this._audioTimer = setInterval(() => {
      if (!this.isPlaying || this.isSeeking) return;
      void this.feedAudioDecoder();
      // Watchdog: a hung read RPC must not freeze the pump forever.
      if (
        this.pipelinePumpScheduled &&
        performance.now() - (this._pumpStartedAt ?? 0) > 10000
      ) {
        console.warn("[pump] unblocking after 10 s (hung RPC/I-O)");
        this.pipelinePumpScheduled = false;
        this.queueFillInProgress = false;
        this.videoFillInProgress = false;
        this.audioFillInProgress = false;
        this._pumpStartedAt = performance.now();
        this.schedulePipelinePump();
      }
      // Diagnostic: ring dip = starvation (audio offset/audible).
      try {
        const ring = this.audioBufferSeconds();
        if (ring < (this._ringMin ?? Infinity)) this._ringMin = ring;
        if (ring < 0.3) {
          const now = performance.now();
          if (now - (this._lowRingWarnAt ?? 0) > 2000) {
            this._lowRingWarnAt = now;
            console.warn(
              `[audio] low ring ${ring.toFixed(2)}s` +
                ` (aQ=${this.audioPacketQueue.length},` +
                ` fill=${this.audioFillInProgress ? "busy" : "idle"},` +
                ` refill=${Math.round(this._aRefillMs ?? 0)}ms,` +
                ` decQ=${this.WCAudioDecoder?.decodeQueueSize ?? "-"})`,
            );
          }
        }
      } catch {}
    }, 100);
  }

  stopAudioRefillTimer() {
    if (this._audioTimer) {
      clearInterval(this._audioTimer);
      this._audioTimer = null;
    }
  }

  async pumpPipeline() {
    if (!this.formatContext || this.isSeeking) return;
    // Epoch fencing: if a seek happened during the awaits below,
    // we bail out (otherwise the old and new streams mix: pre-seek packets
    // fed to a reset decoder → "needs a key chunk" + positions
    // landing anywhere — seen in beta especially without pause).
    const ep = this.seekSerial;
    // Audio and video in parallel: a slow audio refill (demux RPC) must
    // not delay video decoding → late frames → bursty drops.
    const jobs = [];
    if (this.audioStreamIndex !== -1) jobs.push(this.feedAudioDecoder());
    if (this.videoStreamIndex !== -1) jobs.push(this.feedVideoDecoder());
    await Promise.allSettled(jobs);
    if (ep !== this.seekSerial) return;
  }

  schedulePipelinePump() {
    if (this.pipelinePumpScheduled || this.isSeeking) return;
    this.pipelinePumpScheduled = true;
    this._pumpStartedAt = performance.now();
    // Macrotask (not microtask): a burst of decoder outputs must
    // not starve timers (audio refill, RPC) — seen on 4K60.
    setTimeout(async () => {
      this.pipelinePumpScheduled = false;
      await this.pumpPipeline();
    }, 0);
  }

  // Time management

  updateMediaTime(pausedVideoTime, videoTimeStart) {
    if (this._clockFrozen) return;
    // Stale message: if the worker was saturated (large frame, GC), a
    // burst of old updates would move the clock backward → dropped frames and
    // transient A/V drift. We keep the last fresh state.
    // Date.now() is shared between page/worker (unlike performance.now()).
    const ageMs = Date.now() - videoTimeStart;
    if (this.isPlaying && ageMs > 750) {
      this._staleClockUpdates = (this._staleClockUpdates ?? 0) + 1;
      return;
    }
    const audioTimeMs = pausedVideoTime * 1000;
    this.lastAVDifference = audioTimeMs - this.currentVideoTime();
    // No alert during the first second (the clock is not yet
    // re-anchored on audio priming → false positive at -0.5 s).
    const warming = performance.now() - (this._playStartedAt ?? 0) < 1500;
    if (!warming && Math.abs(this.lastAVDifference) > 100) {
      self.postMessage({
        type: "avDrift",
        driftMs: this.lastAVDifference,
      });
    }
    this.pausedVideoTime = audioTimeMs;
    // Local "now" anchor, re-based by the message age: insensitive
    // to the distinct page/worker performance.now() origins.
    this.videoTimeStart = performance.now() - Math.max(0, ageMs);
  }

  currentVideoTime() {
    if (this._clockFrozen) return this.pausedVideoTime ?? 0;
    if (this.isPlaying) {
      return this.pausedVideoTime + (performance.now() - this.videoTimeStart);
    } else if (this.pausedVideoTime !== null) {
      return this.pausedVideoTime;
    } else {
      return 0;
    }
  }

  packetByteSize(packet) {
    return packet?.size || packet?.data?.byteLength || packet?.data?.length || 0;
  }

  enqueuePacket(type, packet) {
    if (type === "video") {
      this.videoPacketQueue.push(packet);
      this.PACKET_QUEUE_BYTES_VIDEO += this.packetByteSize(packet);
    } else {
      this.audioPacketQueue.push(packet);
      this.PACKET_QUEUE_BYTES_AUDIO += this.packetByteSize(packet);
    }
  }

  dequeuePacket(type) {
    const queue = type === "video" ? this.videoPacketQueue : this.audioPacketQueue;
    const packet = queue.shift();
    if (packet) {
      if (type === "video") {
        this.PACKET_QUEUE_BYTES_VIDEO = Math.max(
          0,
          this.PACKET_QUEUE_BYTES_VIDEO - this.packetByteSize(packet),
        );
      } else {
        this.PACKET_QUEUE_BYTES_AUDIO = Math.max(
          0,
          this.PACKET_QUEUE_BYTES_AUDIO - this.packetByteSize(packet),
        );
      }
    }
    return packet;
  }

  clearPacketQueues() {
    this.videoPacketQueue = [];
    this.audioPacketQueue = [];
    this.PACKET_QUEUE_BYTES_VIDEO = 0;
    this.PACKET_QUEUE_BYTES_AUDIO = 0;
  }

  needsMorePackets(type) {
    // Original thresholds only (60 packets / 16MB). Tried twice
    // to throttle the demux (cap at present, then oldest-gate): worse
    // every time — this decoder needs a sustained stream and dies starved (fatal
    // EncodingError after ~10s of starvation, irreversible). The demux follows ONLY
    // these counters; presentation (due/stale on a healthy clock) sorts.
    if (type === "video") {
      return this.videoStreamIndex !== -1 &&
        this.videoPacketQueue.length < this.PACKET_QUEUE_MIN_SIZE &&
        this.PACKET_QUEUE_BYTES_VIDEO < this.PACKET_QUEUE_MAX_BYTES;
    }
    return this.audioStreamIndex !== -1 &&
      this.audioPacketQueue.length < this.PACKET_QUEUE_MIN_SIZE &&
      this.PACKET_QUEUE_BYTES_AUDIO < this.PACKET_QUEUE_MAX_BYTES;
  }

  async refillFrameQueues(want = null) {
    // Video step 1/4: fill videoPacketQueue with demuxed packets
    // Audio step 1/4: fill audioPacketQueue with demuxed packets
    if (this.isSeeking) this._warnSeekFeed("refill");
    if (this.queueFillInProgress || this.fileEnded) {
      return;
    }

    this.queueFillInProgress = true;
    try {
      await this.refillFrameQueuesInternal(want);
    } finally {
      this.queueFillInProgress = false;
    }
  }
  async refillFrameQueuesInternal(want = null) {
    // Video step 1/4: fill videoPacketQueue with demuxed packets
    // Audio step 1/4: fill audioPacketQueue with demuxed packets
    // `want`: fill ONLY the requested queue. Without this, audio waited
    // for the video queue to reach 60 packets (4K: several slow RPCs) →
    // 1-2 s refill → ring drained. The read RPC returns both queues,
    // so nothing is lost.
    const ep = this.seekSerial; // epoch fencing (cf. pumpPipeline)
    const need = (t) => (want == null || want === t) && this.needsMorePackets(t);
    if (!need("video") && !need("audio")) {
      return;
    }
    if (!this.packet) {
      this.packet = await this.libav.av_packet_alloc();
    }
    if (!this.formatContext) {
      console.warn("Format context not initialized");
      return;
    }
    while (need("video") || need("audio")) {
      const gotPackets = await this.readDemuxPackets(512 * 1024);
      if (ep !== this.seekSerial) return; // seek in the meantime: abort
      if (this.fileEnded) return;
      if (!gotPackets) break;
    }
  }

  async readDemuxPackets(limit, serial = this.seekSerial, opts = null) {
    if (!this.packet) {
      this.packet = await this.libav.av_packet_alloc();
    }
    if (!this.formatContext) return;
    // Fills over RPC: demux returns everything it parses (bounded ~2MB/RPC),
    // we enqueue (needsMorePackets thresholds bound decode-side staging).
    // Generation: ignore stale replies (seek in the meantime).
    const gen = this.demuxGen ?? 0;
    const ep = this.seekSerial;
    let r;
    const tRpc = performance.now();
    try {
      r = await this.demuxCall("read", {
        gen,
        videoIdx: this.videoStreamIndex,
        audioIdx: this.audioStreamIndex,
        audioFirst: !!(opts && opts.audioFirst),
        subIdx: this.subtitleStreamIndex >= 0 &&
          (this._subParser || this._subMode === "ass" || this._subMode === "bitmap")
          ? this.subtitleStreamIndex : -1,
      });
      this._readRpcMs = performance.now() - tRpc;
      this._readRpcs = (this._readRpcs ?? 0) + 1;
    } catch (e) {
      console.error("Error reading frame:", e?.message ?? e);
      return false;
    }
    if (ep !== this.seekSerial || serial !== this.seekSerial) return false; // stale: drop, continue
    if (r.gen !== gen) return true; // stale (seek in the meantime): ignore, continue
    if (r.pos != null) this._demuxPos = r.pos; // beta debug (ghost EOF tracing)
    if (r.subtitles?.length) {
      this._subPkts = (this._subPkts ?? 0) + r.subtitles.length;
      if (!this._subPktLogged) {
        this._subPktLogged = true;
        console.info(`[sub] progressive packets flowing (${r.subtitles.length} in first batch)`);
      }
    }
    if (r.eof) this.fileEnded = true;
    let gotPackets = false;
    for (const packet of r.video ?? []) {
      this.enqueuePacket("video", packet);
      gotPackets = true;
    }
    for (const packet of r.audio ?? []) {
      this.enqueuePacket("audio", packet);
      gotPackets = true;
    }
    if (r.subtitles?.length && this.subtitleStreamIndex >= 0 &&
        (this._subMode === "ass" || this._subMode === "bitmap")) {
      const chunks = [];
      for (const packet of r.subtitles) {
        const tbN = Number(packet.time_base_num ?? 1);
        const tbD = Number(packet.time_base_den ?? 1000000000);
        const ticksToMs = (v) => Number(v ?? 0) * tbN / tbD * 1000;
        chunks.push({
          data: packet.data,
          startMs: ticksToMs(packet.pts),
          durationMs: ticksToMs(packet.duration),
        });
      }
      if (chunks.length) {
        const transfer = chunks
          .map((c) => c.data?.buffer)
          .filter((b) => b instanceof ArrayBuffer);
        self.postMessage({ type: "subtitleChunks", chunks }, transfer);
      }
    } else if (r.subtitles?.length && this._subParser && this.subtitleStreamIndex >= 0) {
      let added = false;
      for (const packet of r.subtitles) {
        let cue = null;
        try { cue = packetToCue(packet, this._subParser(packet.data)); } catch {}
        if (!cue) continue;
        const k = this.subCueKey(cue);
        if (!this._subProgress.has(k)) {
          this._subProgress.set(k, cue);
          added = true;
        }
      }
      if (added) this.postSubProgress();
    }
    return gotPackets;
  }

  _warnSeekFeed(what) {
    const now = performance.now();
    this._seekFeedWarns = this._seekFeedWarns ?? {};
    if (now - (this._seekFeedWarns[what] ?? 0) > 1000) {
      this._seekFeedWarns[what] = now;
      console.warn(`feed ${what} called while seeking (dropped)`);
    }
  }

  async feedVideoDecoder() {
    // Video step 2/4: send the demuxed video packets to the video decoder
    if (this.isSeeking && !this._priming) {
      this._warnSeekFeed("video");
      return;
    }
    if (this.videoFillInProgress) return;
    this.videoFillInProgress = true;
    await this.feedVideoDecoderInternal();
    this.videoFillInProgress = false;
  }

  async feedVideoDecoderInternal() {
    try {
      // (epoch fencing: see pumpPipeline — a seek between two awaits
      // invalidates everything after it)
      const ep = this.seekSerial;
      if (!this.formatContext) {
        console.warn("Format context not initialized");
        return;
      }
      if (this.videoStreamIndex === -1) {
        return;
      }
      if (this.videoUseWebCodecs && !this.WCVideoDecoder) {
        return;
      }
      if (!this.videoUseWebCodecs && !this.VideoDecoderCodecContext) {
        return;
      }
      if (
        this.videoFrameBuffer.length + (this._videoDecodeInFlight ?? 0) >=
        this.FRAME_BUFFER_TARGET_SIZE
      ) {
        return;
      }
      if (
        this.videoPacketQueue.length === 0 ||
        (this.audioStreamIndex !== -1 && this.audioPacketQueue.length === 0)
      ) {
        await this.refillFrameQueues("video");
        if (ep !== this.seekSerial) return; // seek in the meantime: stale packets
      }
      let packet = null;
      while (
        this.videoFrameBuffer.length + (this._videoDecodeInFlight ?? 0) <
        this.FRAME_BUFFER_TARGET_SIZE
      ) {
        if (
          this.videoUseWebCodecs &&
          this.WCVideoDecoder &&
          this.WCVideoDecoder.decodeQueueSize >= this.decoderQueueMax()
        ) {
          break;
        }
        if (this.videoPacketQueue.length === 0) {
          await this.refillFrameQueues("video");
          if (ep !== this.seekSerial) return; // seek in the meantime: stale packets
          if (this.videoPacketQueue.length === 0) {
            break;
          }
        }
        packet = this.dequeuePacket("video");
        if (this._waitingKeyframe) {
          // After a decoder reset the bitstream must restart on a keyframe.
          // Drop deltas (the audio clock keeps running) until the next one.
          if (!packet.key) continue;
          this._waitingKeyframe = false;
          console.info("[video] keyframe after stall — resuming");
        }
        if (this.videoUseWebCodecs && this.WCVideoDecoder) {
          if (this.WCVideoDecoder.state !== "configured") break;
          const chunk = LibAVJSWebCodecs.packetToEncodedVideoChunk(
            packet,
            this.streams[this.videoStreamIndex],
          );
          this._vFed = (this._vFed ?? 0) + 1;
          this._videoDecodeInFlight = (this._videoDecodeInFlight ?? 0) + 1;
          try {
            this.WCVideoDecoder.decode(new EncodedVideoChunk(chunk));
          } catch (e) {
            this._videoDecodeInFlight = Math.max(0, this._videoDecodeInFlight - 1);
            throw e;
          }
        } else {
          this._vFed = (this._vFed ?? 0) + 1;
          const frames = await this.libav.ff_decode_multi(
            this.VideoDecoderCodecContext,
            this.VideoDecoderPacket,
            this.VideoDecoderFrame,
            [packet],
          );
          for (const frame of frames) {
            const timestamp = this.frameTimestampUs(frame) || this.packetTimestampUs(packet);
            const videoFrame = await this.libavFrameToVideoFrame(frame);
            if (videoFrame) this.bufferVideoFrame(videoFrame);
          }
        }
      }
    } catch (e) {
      console.error("Error decoding video data:", e);
    }
  }

  /**
   * A wedged WebCodecs hardware decoder used to freeze the picture forever
   * (4K H.264 on some drivers, seen on Helium/Chromium). Reset it once and
   * wait for the next keyframe; if it stalls again, smaller sources switch
   * to the WASM H.264 / HEVC decoder. 4K-class sources keep hardware
   * decoding: WASM would be much slower and turn a stall into stutter.
   */
  async recoverVideoStall() {
    if (this._stallRecovering || this.isSeeking) return;
    this._stallRecovering = true;
    try {
      const now = performance.now();
      if (!this._lastStallAt || now - this._lastStallAt > 60000) this._stallCount = 0;
      this._lastStallAt = now;
      this._stallCount = (this._stallCount ?? 0) + 1;
      this._waitingKeyframe = true;
      this._lastSentPts = null;
      this.videoFrameBuffer.forEach((f) => { try { f.close(); } catch {} });
      this.videoFrameBuffer = [];
      this._videoDecodeInFlight = 0;

      const vs = this.availableStreams.video.find((v) => v.index === this.videoStreamIndex);
      const family = this.streams?.[this.videoStreamIndex]?.codecpar?.family;
      // 4K-class sources cannot run in WASM software decoding: a stall there
      // would turn into permanent stutter. Keep the hardware decoder and
      // reset it; the user can still force software explicitly (?fallback=1).
      const heavy = !!this._heavyVideo;
      const canSoftware = canAutoSoftwareFallback({
        family,
        width: vs?.width,
        height: vs?.height,
      });
      if (this._stallCount >= 2 && canSoftware && this.videoUseWebCodecs && !this._stallFallback) {
        this._stallFallback = true;
        console.warn(`[video] repeated stall (${family}) → WASM software decoder`);
        try {
          await this.setupFallbackVideoDecoder();
          this.announceVideoDecoder("wasm", this.videoConfig, vs);
        } catch (e) {
          console.warn("[video] software fallback failed:", e?.message ?? e);
        }
      } else {
        if (heavy && this._stallCount >= 2 && !this._heavyStallNotified) {
          this._heavyStallNotified = true;
          self.postMessage({
            type: "videoStallNotice",
            width: vs?.width ?? null,
            height: vs?.height ?? null,
            attempts: this._stallCount,
          });
        }
        if (this.WCVideoDecoder) {
          try {
            if (this.WCVideoDecoder.state === "configured") this.WCVideoDecoder.reset();
            this.WCVideoDecoder.configure(this.videoConfig);
          } catch (e) {
            console.warn("[video] reset failed:", e?.message ?? e);
          }
        } else if (this.VideoDecoderCodecContext) {
          try { await this.libav.avcodec_flush_buffers(this.VideoDecoderCodecContext); } catch {}
        }
      }
      this.schedulePipelinePump();
    } finally {
      this._stallRecovering = false;
    }
  }

  /** Approximate size of a decoded frame (YUV420 8-bit). */
  frameBytes() {
    const st = this.streams?.[this.videoStreamIndex];
    const w = Number(st?.codecpar?.width ?? 0);
    const h = Number(st?.codecpar?.height ?? 0);
    return w > 0 && h > 0 ? w * h * 1.5 : 0;
  }

  /** Hard memory cap of the frame buffer (4K = 13.5 MiB/frame).
   *
   * This is a safety valve, not the primary backpressure: feeding is bounded
   * by `videoFrameBuffer.length + _videoDecodeInFlight < target`, so normal
   * occupancy is target-minus-in-flight (2-3 frames). The cap only has to
   * absorb one render slot: mobile 80 MiB = 6 frames (target 5 + 1), desktop
   * 320 MiB keeps headroom for unusual decoder bursts without crashing a
   * phone tab. */
  frameBufferMax() {
    const b = this.frameBytes();
    if (!b) return this.FRAME_BUFFER_TARGET_SIZE + 8;
    const budget = this._mobile ? 80 : 320;
    return Math.max(
      this.FRAME_BUFFER_TARGET_SIZE,
      Math.min(24, Math.floor((budget * 1024 * 1024) / b)),
    );
  }

  /** WebCodecs decoder depth (4K → 4 desktop / 3 mobile, 1080p → 12).
   * A deep decoder lets ~1 s out ahead → buffer full. */
  decoderQueueMax() {
    const b = this.frameBytes();
    if (!b) return 12;
    const budget = this._mobile ? 48 : 64;
    const min = this._heavyVideo ? 3 : (this._mobile ? 3 : 4);
    return Math.max(
      min,
      Math.min(12, Math.floor((budget * 1024 * 1024) / b)),
    );
  }

  bufferVideoFrame(frame) {
    // Video step 3/4: add decoded video frame to the frame buffer
    if (this.isSeeking && !this._priming)
      console.warn(
        "bufferVideoFrame called while seeking (output of video decoder)",
      );
    this._vOut = (this._vOut ?? 0) + 1;
    if ((this._videoDecodeInFlight ?? 0) > 0) this._videoDecodeInFlight--;
    this._lastVOutT = performance.now();
    // No hard drop on input: when the software 4K decoder is slower
    // than real time, ALL frames are late and dropping them
    // here froze the picture for good. Presentation sorts (stale) and the
    // memory cap bounds consumption.
    this.videoFrameBuffer.push(frame);
    // Hard memory cap. We drop from the END (future frames): dropping the
    // head discarded frames not yet presented (short flashes lost,
    // video ~1 s ahead when the decoder emits in bursts).
    const max = this.frameBufferMax();
    while (this.videoFrameBuffer.length > max) {
      const f = this.videoFrameBuffer.pop();
      try { f.close(); } catch {}
      this._lateDropped = (this._lateDropped ?? 0) + 1;
    }
    this.schedulePipelinePump();
  }

  renderVideoLoop() {
    if (!this.isPlaying || this.isSeeking) return;
    // Watchdog: silent decoder with pending work (queue not
    // empty, nothing out for 10s even though it already started) → reset
    // + reconfigure + empty queues (stale anyway). Without this, a
    // stuck decoder freezes the picture forever (seen in beta).
    try {
      // First stall: 6 s (reset + next keyframe). Subsequent stalls: 4 s so
      // a wedged hardware decoder reaches the software fallback quickly.
      // 4K-class sources get a longer window and keep hardware decoding, so
      // a slow burst is not mistaken for a wedged decoder.
      const stallWindow = stallWindowMs({
        heavy: this._heavyVideo,
        previousStalls: this._stallCount ?? 0,
      });
      const stalled = (this._vOut ?? 0) > 0 &&
        performance.now() - (this._lastVOutT ?? 0) > stallWindow &&
        (this.videoPacketQueue.length > 0 || (this.videoFrameBuffer?.length ?? 0) > 0);
      if (stalled) {
        console.warn(`[decode] video stall ${Math.round(stallWindow / 1000)}s — recovering`);
        this._lastVOutT = performance.now(); // 10s reprieve before next report
        void this.recoverVideoStall();
      }
    } catch {}
    const now = performance.now();
    // One-time alert: if a large share of frames never reaches the screen
    // (source too heavy for this browser/hardware), say so clearly.
    if (!this._slowWarned && this.isPlaying && (this._vOut ?? 0) > 120 &&
        now - (this._slowCheckAt ?? 0) > 5000) {
      const dropped = (this._lateDropped ?? 0) + (this._staleDropped ?? 0);
      const ratio = dropped / Math.max(1, this._vOut);
      if (ratio > 0.4) {
        this._slowWarned = true;
        console.warn(
          `[video] ${Math.round(ratio * 100)}% of frames are not displayed` +
            " (decode/render too slow for this source) — audio stays master;" +
            " enable hardware decoding or use a lighter source if possible",
        );
      }
      this._slowCheckAt = now;
    }
    const lm = this.lagMonitor;

    let frameTime = 0;
    if (lm.lastFrameTime > 0) {
      frameTime = now - lm.lastFrameTime;
      lm.frameTimes.push(frameTime);
      if (frameTime > lm.lagThresholdMs) {
        lm.totalLagEvents++;
      }
    }
    lm.lastFrameTime = now;

    if (now - lm.lastReportTime >= lm.reportInterval) {
      if (lm.frameTimes.length > 0) {
        const avg = lm.frameTimes.reduce((a, b) => a + b, 0) / lm.frameTimes.length;
        const fps = 1000 / avg;
        self.postMessage({
          type: "workerLagReport",
          fps: Math.round(fps),
          avgFrameTime: Math.round(avg * 10) / 10,
          totalLagEvents: lm.totalLagEvents,
          lastFrameTime: Math.round(frameTime),
        });
      }
      lm.frameTimes = [];
      lm.lastReportTime = now;
    }

    this.renderVideo();
    this.schedulePipelinePump();
    this.scheduleRenderLoop();
  }

  renderVideo() {
    this._rvCalls = (this._rvCalls ?? 0) + 1;
    if (this.videoFrameBuffer.length == 0) { this._rvEmpty = (this._rvEmpty ?? 0) + 1; return; }
    const currentTime = this.currentVideoTime() * 1000 -
      (this.avOffsetMs || 0) * 1000;
    // Post-switch catch-up: drop frames older than the resume point
    // WITHOUT displaying them (avoids fast-forward), then resume.
    if (this._skipVideoBeforeUs != null) {
      while (
        this.videoFrameBuffer.length > 0 &&
        this.videoFrameBuffer[0].timestamp < this._skipVideoBeforeUs
      ) {
        const f = this.videoFrameBuffer.shift();
        try { f.close(); } catch {}
      }
      if (
        this.videoFrameBuffer.length > 0 &&
        this.videoFrameBuffer[0].timestamp >= this._skipVideoBeforeUs
      ) {
        this._skipVideoBeforeUs = null;
      }
      if (this.videoFrameBuffer.length === 0) { this._rvSkipEmpty = (this._rvSkipEmpty ?? 0) + 1; return; }
    }
    // Staleness tolerance in MICROSECONDS (frame.timestamp is in µs,
    // currentTime too: currentVideoTime() is in ms × 1000). The old
    // value 16.67 meant 16.67 µs, not 16.67 ms: almost all frames
    // were "stale" and dropped (short flashes invisible, ~50 % drops).
    const VSYNC_INTERVAL = 50 * 1000;
    while (
      this.videoFrameBuffer.length > 1 &&
      this.videoFrameBuffer[0].timestamp < currentTime - VSYNC_INTERVAL
    ) {
      let staleFrame = this.videoFrameBuffer.shift();
      try { staleFrame.close(); } catch {}
      this._staleDropped = (this._staleDropped ?? 0) + 1;
      this._rvStale = (this._rvStale ?? 0) + 1;
    }

    // Send to the render worker (zero-copy transfer) ONLY if the head has
    // changed: the renderer redisplays its image in a loop via its own rAF
    // (required in WebGL without preserveDrawingBuffer). Same pixels as before.
    // Note: after transfer the local handle is neutralized — reading
    // .timestamp is guarded (unreadable = already displayed = we do not re-post).
    const head = this.videoFrameBuffer[0];
    if (!head || !this.renderPort) { this._rvNoHead = (this._rvNoHead ?? 0) + 1; return; }
    let pts = null;
    try { pts = head.timestamp; } catch { this._rvNoHead = (this._rvNoHead ?? 0) + 1; return; }
    if (pts === this._lastSentPts) { this._rvSame = (this._rvSame ?? 0) + 1; return; }
    // On-time presentation: do NOT send a frame early. The decoder
    // emits up to ~1 s ahead (queue + burst); posting it immediately
    // made video play ahead of audio (visible flashes ~1 s too
    // early, A/V drift not caught by the internal clock).
    // Allow up to one frame of lead: a 2 ms window is narrower than the
    // rAF interval (6.9 ms at 144 Hz), so the renderer missed due frames,
    // the buffer filled and the 12-frame cap dropped ~9-15 fps.
    if (pts > currentTime + 16000) {
      this._rvEarly = (this._rvEarly ?? 0) + 1;
      const lead = pts - currentTime;
      this._rvLeadN = (this._rvLeadN ?? 0) + 1;
      this._rvLeadSum = (this._rvLeadSum ?? 0) + lead;
      this._rvLeadMax = Math.max(this._rvLeadMax ?? 0, lead);
      this._rvLeadMin = Math.min(this._rvLeadMin ?? Infinity, lead);
      return;
    } // µs (lead 16 ms)
    // Backpressure: one 4K frame = 13.5 MiB. Without a cap, if the renderer
    // draws slower than we post, the MessagePort accumulates everything
    // (+750 MiB/s observed until crash): we keep ≤2 frames in flight.
    if ((this._framesInFlight ?? 0) > 2) { this._rvInFlight = (this._rvInFlight ?? 0) + 1; return; }
    this._lastSentPts = pts;
    try {
      // Payload without functions: SW wrappers carry close() (not
      // cloneable via postMessage — swallowed DataCloneError = black image for
      // ALL software decoding). We only send what the renderer uses.
      const source = head.source || head.bitmap || head;
      const payload = {
        type: "frame",
        frame: {
          source,
          timestamp: head.timestamp,
          displayWidth: head.displayWidth,
          displayHeight: head.displayHeight,
        },
      };
      const xfer = [];
      if (typeof VideoFrame !== "undefined" && source instanceof VideoFrame) xfer.push(source);
      else if (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap) xfer.push(source);
      else if (source && source.kind === "rgba" && source.data?.buffer) xfer.push(source.data.buffer);
      this.renderPort.postMessage(payload, xfer);
      this._posted = (this._posted ?? 0) + 1;
      this._rvPosted = (this._rvPosted ?? 0) + 1;
      this._framesInFlight = (this._framesInFlight ?? 0) + 1;
      // The head is gone (transferred): advance it immediately so
      // the next one becomes head and is presented at ITS time.
      this.videoFrameBuffer.shift();
    } catch {
      this._lastSentPts = null;
      // A failed post must not leave the head (and its VideoFrame) dangling.
      const bad = this.videoFrameBuffer.shift();
      try { (bad?.source || bad?.bitmap || bad)?.close?.(); } catch {}
    }
  }

  /** Tells the render worker to forget its image (seek/track-change). */
  postRenderClear() {
    this._lastSentPts = null; // the next head (same pts) must be sent again
    this._skipVideoBeforeUs = null;
    this._framesInFlight = 0; // late acks must not block
    this._playStartedAt = performance.now(); // grace after seek (drift)
    try { this.renderPort?.postMessage({ type: "clear" }); } catch {}
  }

  async feedAudioDecoder() {
    // Audio step 2/3: send the demuxed audio packets to the audio decoder
    if (this.isSeeking && !this._priming) {
      this._warnSeekFeed("audio");
      return;
    }
    if (this.audioFillInProgress) return;
    this.audioFillInProgress = true;
    try {
      await this.feedAudioDecoderInternal();
    } finally {
      this.audioFillInProgress = false;
    }
  }

  async feedAudioDecoderInternal() {
    // Audio step 2/3: send the demuxed audio packets to the audio decoder
    // Based on https://github.com/w3c/webcodecs/blob/724b7d620519450c0c9630ab4eb97fe555f9007b/samples/lib/audio_renderer.js#L83
    const ep = this.seekSerial; // epoch fencing (cf. pumpPipeline)
    if (this.audioStreamIndex === -1 || !this.ringbuffer) return;
    if (this.audioUseWebCodecs && !this.WCAudioDecoder) return;
    if (!this.audioUseWebCodecs && !this.AudioDecoderCodecContext) return;
    if (
      this.audioUseWebCodecs &&
      this.WCAudioDecoder.decodeQueueSize >= this.DECODER_QUEUE_SIZE_MAX
    ) {
      // Decoder is saturated, wait for it to drain
      return;
    }
    let usedBufferElements =
      this.ringbuffer.capacity() - this.ringbuffer.available_write();
    let usedBufferSecs =
      usedBufferElements / (this.channelCount * this.audioSampleRate);
    // Account for chunks already queued in the decoder: they will be emitted
    // asynchronously and must not overflow the ring.
    const queuedSecs = this.audioUseWebCodecs && this.WCAudioDecoder
      ? this.WCAudioDecoder.decodeQueueSize * this._audioFrameSecs
      : 0;
    if (usedBufferSecs + queuedSecs >= this.DATA_BUFFER_DECODE_TARGET_DURATION) {
      // Buffer is sufficiently full, wait before decoding more
      if (this.isPlaying) {
        this.feedAudioDecoderTimeout = setTimeout(
          this.feedAudioDecoder.bind(this),
          (1000 * usedBufferSecs) / 2,
        );
      }
      return;
    }

    try {
      while (
        usedBufferSecs + (this.audioUseWebCodecs && this.WCAudioDecoder
          ? this.WCAudioDecoder.decodeQueueSize * this._audioFrameSecs
          : 0) < this.DATA_BUFFER_DECODE_TARGET_DURATION &&
        (!this.audioUseWebCodecs ||
          (this.WCAudioDecoder &&
            this.WCAudioDecoder.decodeQueueSize < this.DECODER_QUEUE_SIZE_MAX))
      ) {
        if (this.audioPacketQueue.length === 0) {
          const tR = performance.now();
          await this.refillFrameQueues("audio");
          this._aRefillMs = performance.now() - tR;
          if (ep !== this.seekSerial) return; // seek in the meantime: stale packets
          if (this.audioPacketQueue.length === 0) {
            // End of track or starvation: do not flood the console (pumping
            // calls this function in a loop).
            const now = performance.now();
            this._audioEmptyCount = (this._audioEmptyCount ?? 0) + 1;
            if (now - (this._audioEmptyWarnAt ?? 0) > 2000) {
              console.warn(
                `No more audio packets available (${this._audioEmptyCount} times)`,
              );
              this._audioEmptyWarnAt = now;
              this._audioEmptyCount = 0;
            }
            break;
          }
        }
        let packet = this.dequeuePacket("audio");
        if (packet == undefined) {
          break;
        }
        if (this.audioUseWebCodecs && this.WCAudioDecoder) {
          const chunk = LibAVJSWebCodecs.packetToEncodedAudioChunk(
            packet,
            this.streams[this.audioStreamIndex],
          );
          if (!this.WCAudioDecoder) return;
          this._aFed = (this._aFed ?? 0) + 1;
          if (this.WCAudioDecoder.state !== "configured") break;
          this.WCAudioDecoder.decode(new EncodedAudioChunk(chunk));
        } else {
          if (!this.AudioDecoderCodecContext) return;
          this._aFed = (this._aFed ?? 0) + 1;
          var frames = await this.libav.ff_decode_multi(
            this.AudioDecoderCodecContext,
            this.AudioDecoderPacket,
            this.AudioDecoderFrame,
            [packet],
            false,
          );
          if (!frames || frames.length === 0) {
            if ((this._audioDecodeWarn || 0) < 5) {
              console.warn(
                `[audio] ff_decode_multi returned ${frames?.length} frames, pts=${packet.pts} dts=${packet.dts} size=${packet.size}`,
              );
              this._audioDecodeWarn = (this._audioDecodeWarn || 0) + 1;
            }
          }
          if (frames) {
            for (const frame of frames) {
              this.bufferAudioSamples(frame);
            }
          }
        }
        usedBufferElements =
          this.ringbuffer.capacity() - this.ringbuffer.available_write();
        usedBufferSecs =
          usedBufferElements / (this.channelCount * this.audioSampleRate);
      }
    } catch (e) {
      console.error("Error decoding audio data:", e);
    }
  }

  convertSampleToFloat32Array(data) {
    let samples;
    switch (data.constructor.name) {
      case "Uint8Array":
        samples = Float32Array.from(data, (x) => (x - 128) / 128);
        break;
      case "Uint16Array":
        samples = Float32Array.from(data, (x) => (x - 32768) / 32768);
        break;
      case "Uint32Array":
        samples = Float32Array.from(data, (x) => (x - 2147483648) / 2147483648);
        break;
      case "Int8Array":
        samples = Float32Array.from(data, (x) => x / 128);
        break;
      case "Int16Array":
        samples = Float32Array.from(data, (x) => x / 32768);
        break;
      case "Int32Array":
        samples = Float32Array.from(data, (x) => x / 2147483648);
        break;
      case "Float32Array":
        samples = data;
        break;
      default:
        throw `Unsupported audio sample format: ${data.constructor.name}`;
    }
    return samples;
  }

  bufferAudioSamples(data) {
    // Audio step 3/3: buffer decoded audio data into the ring buffer
    // this gets called from the audio decoder output callback (when a frame is decoded)
    // the ring buffer is then read by the AudioWorkletProcessor
    this._aOut = (this._aOut ?? 0) + 1;

    // based on https://github.com/w3c/webcodecs/blob/724b7d620519450c0c9630ab4eb97fe555f9007b/samples/lib/audio_renderer.js#L168
    if (this.isSeeking && !this._priming)
      console.warn(
        "bufferAudioSamples called while seeking (output of audio decoder)",
      );
    const isAudioData = data instanceof AudioData;
    const frameNumber = isAudioData ? data.numberOfFrames : data.nb_samples;
    if (!isAudioData && (this._audioDebugCount || 0) < 3) {
      const planar = data.data instanceof Array;
      const el = planar ? data.data[0] : data.data;
      const formatName = planar ? "planar" : "interleaved";
      const typeName = el?.constructor?.name ?? "unknown";
      const chLayout = data.ch_layout_nb_channels ?? "?";
      const fmtNames = {3:"FLT",8:"FLTP",1:"S16",7:"S32P"};
      const fmtName = fmtNames[data.format] ?? `fmt=${data.format}`;
      console.log(
        `[audio] libav frame: nb_samples=${data.nb_samples}`,
        `sr=${data.sample_rate} ch=${data.channels} ch_layout=${chLayout}`,
        `${formatName} ${typeName} ${fmtName}`,
      );
      this._audioDebugCount = (this._audioDebugCount || 0) + 1;
    }
    if (this.audioPrerollTargetSeconds !== null) {
      const frameTime = this.frameTimeSeconds(data);
      const frameEnd = frameTime == null
        ? null
        : frameTime + this.frameDurationSeconds(data);
      if (frameEnd !== null && frameEnd < this.audioPrerollTargetSeconds) {
        if (isAudioData) data.close();
        this.schedulePipelinePump();
        return;
      }
      this.audioPrerollTargetSeconds = null;
    }
    if (!this._planarBuffers || this._planarBuffers.length !== this.channelCount ||
        (this._planarFrameNumber || 0) < frameNumber) {
      this._planarBuffers = new Array(this.channelCount);
      this._planarFrameNumber = frameNumber;
      for (var i = 0; i < this.channelCount; i++) {
        this._planarBuffers[i] = new Float32Array(frameNumber);
      }
    }
    const planarBuffers = this._planarBuffers;
    let samples;
    if (!isAudioData) {
      if (data.data instanceof Array) {
        // LibAV frame with planar data
        samples = Array(this.channelCount);
        for (let i = 0; i < data.data.length; i++) {
          samples[i] = this.convertSampleToFloat32Array(data.data[i]);
        }
      } else {
        // LibAV frame with interleaved data
        samples = this.convertSampleToFloat32Array(data.data);
      }
    }

    // Write to temporary planar arrays, and interleave into the ring buffer.
    for (var i = 0; i < this.channelCount; i++) {
      if (i >= (isAudioData ? data.numberOfChannels : data.channels)) break;
      if (isAudioData) {
        data.copyTo(planarBuffers[i], {
          planeIndex: i,
          format: "f32-planar",
        });
      } else {
        // LibAV frame
        if (samples instanceof Array) {
          // planar data
          planarBuffers[i].set(samples[i].subarray(0, frameNumber));
        } else {
          // interleaved data (sample-interleaved: ch0_s0, ch1_s0, ..., ch0_s1, ch1_s1, ...)
          for (let j = 0; j < frameNumber; j++) {
            planarBuffers[i][j] = samples[j * this.channelCount + i];
          }
        }
      }
    }
    // Replay any samples that were left over from a previous burst before
    // appending this frame, so ordering stays correct.
    this.flushAudioOverflow();

    // Write the data to the ring buffer. Because it wraps around, there is
    // potentially two copyTo to do.
    const totalSamples = frameNumber * this.channelCount;
    let wrote = this.ringbuffer.writeCallback(
      totalSamples,
      (first_part, second_part) => {
        this.interleave(planarBuffers, 0, first_part.length, first_part, 0);
        this.interleave(
          planarBuffers,
          first_part.length,
          second_part.length,
          second_part,
          0,
        );
      },
    );

    // A short write means a WebCodecs burst (or a decoder running ahead)
    // produced more audio than the ring could hold. Keep the remainder in the
    // overflow FIFO instead of dropping it: dropping shifts the media clock and
    // is audible as a jump/click.
    if (wrote != totalSamples) {
      const remain = new Float32Array(totalSamples - wrote);
      this.interleave(planarBuffers, wrote, remain.length, remain, 0);
      this.pushAudioOverflow(remain);
      if (!this._audioShortWarned) {
        this._audioShortWarned = true;
        console.warn(
          `[audio] ring short write ${wrote}/${totalSamples}; buffering overflow`,
        );
      }
    }
    this._audioFrameSecs = frameNumber / this.audioSampleRate;
    if (isAudioData) data.close();

    // Logging maxBufferHealth below shows we currently max around 73%, so we're
    // safe from the assert above *for now*. We should add an overflow buffer
    // just to be safe.
    this._aFillAt = performance.now();
    this._aFills = (this._aFills ?? 0) + 1;
    // let bufferHealth = this.bufferHealth();
    // if (!('maxBufferHealth' in this))
    //   this.maxBufferHealth = 0;
    // if (bufferHealth > this.maxBufferHealth) {
    //   this.maxBufferHealth = bufferHealth;
    //   console.log(`new maxBufferHealth:${this.maxBufferHealth}`);
    // }
    //
    this.schedulePipelinePump();
  }

  interleave(
    inputs,
    inputOffset,
    inputSamplesToCopy,
    output,
    outputSampleOffset,
  ) {
    // Based on https://github.com/w3c/webcodecs/blob/724b7d620519450c0c9630ab4eb97fe555f9007b/samples/lib/audio_renderer.js#L151
    if (inputs.length * inputs[0].length < output.length) {
      throw `not enough space in destination (${inputs.length * inputs[0].length} < ${output.length}})`;
    }
    let channelCount = inputs.length;
    let outIdx = outputSampleOffset;
    let inputIdx = Math.floor(inputOffset / channelCount);
    var channel = inputOffset % channelCount;
    for (var i = 0; i < inputSamplesToCopy; i++) {
      output[outIdx++] = inputs[channel][inputIdx];
      if (++channel == inputs.length) {
        channel = 0;
        inputIdx++;
      }
    }
  }
}

// Create and initialize the worker when the script loads
new MediaWorker();
