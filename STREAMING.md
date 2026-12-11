# Streaming source strategy

Status: decision record for issue #29. The player currently implements the
direct-Range path; the proxy adapters are future work.

## Decision

Use the least aggressive source adapter that can serve the URL.

1. **Seekable HTTP file (the normal case)**
   - `HEAD`/`Range` with 1 MiB demux blocks, coalesced reads, a bounded
     read-ahead and one sequential stream where useful.
   - `206 Partial Content` is the fast path. `ETag`/`If-Range` is a future
     hardening item.
   - Never use HLS/DASH just to read a local file.

2. **Range-hostile upstream (upstream, not our proxy)**
   - A proxy we control should make **one long GET** by default and issue a
     small number of bounded ranges only for non-faststart MP4 (`moov` tail)
     or explicit seeks.
   - Downstream, Avera should use a custom transport (WebTransport preferred,
     WebSocket fallback) with offset reads, seek, prefetch and credit/ACK
     backpressure. The proxy owns caching, retries/backoff and `429`
     handling.
   - This is not a fix for an upstream that also blocks WebTransport and
     WebSocket.

3. **HLS/DASH**
   - Segment fetchers for ABR/multi-rendition, not a workaround for a server
     that cannot serve normal requests.
   - Live/low-latency and MoQ remain out of scope for now.

## Current implementation

- `app/demux-worker.js` owns HTTP I/O: `HEAD` probe, block `Range` reads,
  optional sequential stream, retries/timeouts, and a full-body `200`
  fallback when the server ignores `Range`.
- The sequential stream uses a **bounded** `Range` window (8 MiB). An
  open-ended `bytes=N-` stream made Firefox/Necko buffer the entire rest of
  a 4 GB file in the parent process (RSS grew ~1.4 GB/s to >10 GB in
  seconds). Bounded windows keep the prefetch at 8 MiB; the next trigger
  resumes at the next block. See #32.
- `app/demo` probes a manual URL with a 2-byte `Range` request and reports
  `Range OK` vs `Range ignored` before loading.
- The stats panel exposes requests, bytes, retries and demux position.

## Planned adapters

- `RangeFileSource` (current direct path).
- `SequentialProxySource` (single GET + cache, for an upstream without Range).
- `TransportSource` (WebTransport/WebSocket proxy protocol).
- Capability object: `{ length, seekable, rangeSupport, sequential, cache }`.
- Tests: direct Range, upstream ignoring Range, non-faststart MP4, proxy
  credits/backpressure/seek/reconnect, request budget.
