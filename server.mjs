// server.mjs — avera-wasm static root + Range + COOP/COEP (SAB required).
// Usage: node server.mjs --port 8899
//   TLS: node server.mjs --port 8455 --tls --cert <crt> --key <key>
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync, statSync, createReadStream } from "node:fs";
import { mkdir, writeFile, appendFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { extname, join, normalize, sep } from "node:path";

const argv = (k, d) => {
  const i = process.argv.indexOf(k);
  return i < 0 ? d : (process.argv[i + 1] ?? d);
};
const port = Number(argv("--port", 8899));
const useTls = argv("--tls", null) !== null;
const ROOT = new URL(".", import.meta.url).pathname;
const BENCH_DIR = process.env.BENCHMARK_DIR || join(ROOT, "benchmarks");
const PLAYBACK_DIR = process.env.PLAYBACK_DIR || join(ROOT, "playback");
const lastBenchPost = new Map(); // IP -> timestamp (basic spam guard)
const lastPlaybackPost = new Map();
const MIME = {
  ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html",
  ".json": "application/json", ".mkv": "video/x-matroska", ".webm": "video/webm",
  ".mp4": "video/mp4", ".m4v": "video/x-m4v", ".mov": "video/quicktime",
  ".m4a": "audio/mp4", ".m4s": "video/iso.segment", ".mp3": "audio/mpeg",
  ".avi": "video/x-msvideo", ".ac3": "audio/ac3", ".ec3": "audio/eac3",
  ".wasm": "application/wasm", ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

const handler = async (req, res) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Accept-Ranges", "bytes");
  try {
    const url = new URL(req.url, "http://x");
    // Benchmark reports: append-only JSON files, explicit consent on the page.
    if (req.method === "POST" && url.pathname === "/api/benchmark") {
      const ip = req.socket.remoteAddress ?? "unknown";
      let total = 0;
      const chunks = [];
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 1024 * 1024) {
          res.writeHead(413, { "Content-Type": "text/plain" }).end("report too large");
          return;
        }
        chunks.push(chunk);
      }
      let data = null;
      try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
      if (!data || typeof data !== "object" || data.schema !== 1) {
        res.writeHead(400, { "Content-Type": "text/plain" }).end("not a benchmark report");
        return;
      }
      if (Date.now() - (lastBenchPost.get(ip) ?? 0) < 5000) {
        res.writeHead(429, { "Content-Type": "text/plain" }).end("too many reports");
        return;
      }
      lastBenchPost.set(ip, Date.now());
      await mkdir(BENCH_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const file = join(BENCH_DIR, `${stamp}-${randomUUID()}.json`);
      await writeFile(
        file,
        JSON.stringify({ receivedAt: new Date().toISOString(), report: data }, null, 2) + "\n",
        { mode: 0o600 },
      );
      console.log(`[benchmark] stored ${file}`);
      res.writeHead(201, { "Content-Type": "application/json" })
        .end(JSON.stringify({ ok: true }));
      return;
    }
    // Playback reports: live batches (NDJSON) + final text/JSON.
    if (req.method === "POST" && url.pathname === "/api/playback") {
      const ip = req.socket.remoteAddress ?? "unknown";
      let total = 0;
      const chunks = [];
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 8 * 1024 * 1024) {
          res.writeHead(413, { "Content-Type": "text/plain" }).end("report too large");
          return;
        }
        chunks.push(chunk);
      }
      let data = null;
      try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
      const id = String(data?.playbackId ?? "");
      if (!data || typeof data !== "object" || data.schema !== 1 ||
          !/^[A-Za-z0-9_-]{8,64}$/.test(id) ||
          (data.type !== "live" && data.type !== "final")) {
        res.writeHead(400, { "Content-Type": "text/plain" }).end("not a playback report");
        return;
      }
      if (Date.now() - (lastPlaybackPost.get(ip) ?? 0) < 1000) {
        res.writeHead(429, { "Content-Type": "text/plain" }).end("too many reports");
        return;
      }
      lastPlaybackPost.set(ip, Date.now());
      await mkdir(PLAYBACK_DIR, { recursive: true });
      const record = JSON.stringify({ receivedAt: new Date().toISOString(), report: data });
      if (data.type === "live") {
        const file = join(PLAYBACK_DIR, `${id}.jsonl`);
        await appendFile(file, record + "\n", { mode: 0o600 });
        console.log(`[playback] live ${id} → ${file}`);
      } else {
        const file = join(PLAYBACK_DIR, `${id}.final.json`);
        await writeFile(file, record + "\n", { mode: 0o600 });
        console.log(`[playback] final ${id} → ${file}`);
      }
      res.writeHead(202, { "Content-Type": "application/json" })
        .end(JSON.stringify({ ok: true }));
      return;
    }
    let p = normalize(join(ROOT, decodeURIComponent(url.pathname)));
    if (!p.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    let st = null;
    try { st = statSync(p); } catch {}
    if (st?.isDirectory()) p = join(p, "index.html");
    try { st = statSync(p); } catch { res.writeHead(404).end("nope"); return; }
    if (!st.isFile()) { res.writeHead(404).end("nope"); return; }
    const mime = MIME[extname(p)] ?? "application/octet-stream";
    const total = st.size;
    if (req.method === "HEAD") {
      res.writeHead(200, { "Content-Type": mime, "Content-Length": total }).end();
      return;
    }
    const h = req.headers.range;
    if (!h) {
      res.writeHead(200, { "Content-Type": mime, "Content-Length": total });
      createReadStream(p).on("error", () => { try { res.destroy(); } catch {} }).pipe(res);
      return;
    }
    const m = h.match(/bytes=(\d*)-(\d*)/);
    if (!m) { res.writeHead(416, { "Content-Range": `bytes */${total}` }).end(); return; }
    const start = m[1] === "" ? Math.max(0, total - Number(m[2] || 0)) : Number(m[1]);
    const end = m[2] === "" ? total - 1 : Math.min(total - 1, Number(m[2]));
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || end < start) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` }).end();
      return;
    }
    res.writeHead(206, {
      "Content-Type": mime,
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Content-Length": end - start + 1,
    });
    createReadStream(p, { start, end }).on("error", () => { try { res.destroy(); } catch {} }).pipe(res);
  } catch (e) {
    res.writeHead(500).end(String(e?.message ?? e));
  }
};
void sep;
const server = useTls
  ? createHttpsServer({ key: readFileSync(argv("--key", "")), cert: readFileSync(argv("--cert", "")) }, handler)
  : createServer(handler);
server.listen(port, () => console.log(`[avera-wasm] ${useTls ? "https" : "http"}://127.0.0.1:${port}`));
