# avera-collector

Tiny report collector for AVera Player. One static Go binary, no runtime to
install or update on the server, no database, no external dependency. It
implements the same two endpoints as the local `server.mjs` fallback:

```
POST /api/benchmark   → reports/benchmarks/<timestamp>-<id>.json
POST /api/playback    → reports/playback/<playbackId>.jsonl     (live)
                        reports/playback/<playbackId>.final.json (final)
GET  /healthz         → ok
```

The player only sends after an explicit consent checkbox. Reports contain
technical counters/text, remote media paths are masked, and there are no
cookies or credentials. The collector never stores the client IP; it only
uses it for a small in-memory rate limit.

## Build

The binary is a single static executable (about 6–7 MB). Go is only needed
to build, not to run:

```sh
cd tools/collector
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o avera-collector .
```

Cross-compile on your workstation for the server:

```sh
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 \
  go build -trimpath -ldflags="-s -w" -o avera-collector .
```

Copy `avera-collector` to the server and run it:

```sh
install -m 755 avera-collector /usr/local/bin/avera-collector
install -d -o avera -g avera -m 750 /var/lib/avera/reports
sudo -u avera /usr/local/bin/avera-collector \
  -addr 127.0.0.1:8460 -dir /var/lib/avera/reports
```

`AVERA_COLLECTOR_ADDR` and `AVERA_REPORT_DIR` are equivalent to the flags.
The collector listens on localhost HTTP only; put Caddy/nginx in front for TLS.

## systemd

```ini
# /etc/systemd/system/avera-collector.service
[Unit]
Description=AVera report collector
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=avera
Group=avera
ExecStart=/usr/local/bin/avera-collector -addr 127.0.0.1:8460 -dir /var/lib/avera/reports
Restart=on-failure
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/avera/reports

[Install]
WantedBy=multi-user.target
```

```sh
systemctl daemon-reload
systemctl enable --now avera-collector
```

## Caddy

Proxy both endpoints to the collector; the static app stays on Caddy:

```caddyfile
handle /api/benchmark {
    reverse_proxy 127.0.0.1:8460
}
handle /api/playback {
    reverse_proxy 127.0.0.1:8460
}
```

No CORS is needed because the player calls `/api/...` on its own origin. If
you configure an absolute endpoint in `app/report-config.js`, that server must
allow CORS (and you are responsible for its rate limiting).

## Data layout

```
/var/lib/avera/reports/
  benchmarks/
    20261212T154621.303203188Z-b4c39ccc04a3.json
  playback/
    <playbackId>.jsonl        # one JSON line per live batch (10 s)
    <playbackId>.final.json   # full snapshot + full text report
```

- Files are created mode `0600`.
- Body limits: 1 MiB (benchmark), 8 MiB (playback final + history).
- Rate limits: 5 s per IP for benchmarks, 1 s for playback batches.
- The final report embeds the full 1 Hz history and a spreadsheet-friendly
  text table (`report.text`), so it can be correlated with a benchmark run
  (`benchmarkRunId` / `lastPlaybackReportId` / `testLabel`).

## Why live batches + a final report?

- The client keeps a 2 h rolling history (1 sample/s) in memory; that is a
  few MB at most. Live batches every 10 s are appended to NDJSON, so a crash
  or a closed tab does not lose the whole session.
- The final POST carries the full text + JSON snapshot for analysis. No
  WebSocket and no long-lived connection: plain `fetch` POSTs are enough and
  keep the client/server simple.
- If you prefer end-only, the player works that way too: the "Send playback
  report" button sends the full report without enabling live mode. The server
  accepts both.

## Other options

- **PHP-FPM script**: fine if the host already runs PHP; no Go toolchain.
  Implement the two POST paths, validate `schema`/`playbackId`, append/write
  JSON files, and proxy them in Caddy/nginx. Same data layout.
- **Serverless function** (Cloudflare Workers, Deno Deploy, etc.): no server
  to maintain, but the reports leave your infrastructure and you need a
  storage backend.
- **Node.js app**: works (the repo's `server.mjs` implements both endpoints),
  but that is exactly the runtime you wanted to avoid updating.
- **Caddy-only**: Caddy cannot write request bodies to files by itself; use
  the collector or a plugin.

The Go binary is the recommended production option: one file, no runtime
updates, and the same limits/validation as the local dev server.
