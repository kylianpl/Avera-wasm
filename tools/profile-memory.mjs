// tools/profile-memory.mjs — sample browser RSS while playing a source.
//
// Usage (Playwright is optional, same resolution as the E2E harness):
//   PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs \
//   node tools/profile-memory.mjs \
//     --browser=firefox \
//     --url='http://127.0.0.1:8899/app/index.html?src=/media/sample.mkv' \
//     --seconds=120 --limit-mb=4000 --out=/tmp/avera-memory.csv
//
// It launches a browser, waits for the player, starts playback muted, then
// samples the RSS of every descendant of this process (browser + content/
// GPU/RDD processes) once a second. If the total exceeds --limit-mb the whole
// tree is killed, so a runaway leak cannot take the host down.
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);

const browserName = String(args.browser ?? "firefox");
const url = String(args.url ?? "http://127.0.0.1:8899/app/index.html?src=/media/sample.mkv");
const seconds = Number(args.seconds ?? 60);
const limitMb = Number(args.limitMb ?? args["limit-mb"] ?? 4000);
const out = String(args.out ?? "/tmp/avera-memory.csv");
const pw = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const launcher = browserName === "chromium" ? pw.chromium : pw.firefox;

const executablePath =
  args.executable ||
  (browserName === "chromium"
    ? "/usr/sbin/chromium"
    : "/root/.cache/ms-playwright/firefox-1572/firefox/firefox");

function table() {
  const txt = execFileSync("ps", ["-eo", "pid=,ppid=,rss=,comm="], { encoding: "utf8" });
  const rows = new Map();
  for (const line of txt.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (m) rows.set(Number(m[1]), { ppid: Number(m[2]), rss: Number(m[3]), comm: m[4] });
  }
  return rows;
}

function descendants(root, rows) {
  const out = [];
  const stack = [root];
  const seen = new Set([root]);
  while (stack.length) {
    const pid = stack.pop();
    for (const [child, row] of rows) {
      if (row.ppid !== pid || seen.has(child)) continue;
      seen.add(child);
      out.push(child);
      stack.push(child);
    }
  }
  return out;
}

function sample() {
  const rows = table();
  const ids = descendants(process.pid, rows);
  let total = 0;
  const parts = [];
  for (const pid of ids) {
    const row = rows.get(pid);
    total += row.rss;
    if (row.rss > 100 * 1024) parts.push(`${row.comm}:${Math.round(row.rss / 1024)}`);
  }
  return { totalMb: Math.round(total / 1024), parts: parts.join("|") };
}

writeFileSync(out, "t,total_mb,top\n");
const started = Date.now();
let max = 0;
let dead = false;
const sampler = setInterval(() => {
  if (dead) return;
  try {
    const { totalMb, parts } = sample();
    max = Math.max(max, totalMb);
    appendFileSync(out, `${((Date.now() - started) / 1000).toFixed(1)},${totalMb},${parts}\n`);
    if (totalMb > limitMb) {
      console.error(`[profile] RSS ${totalMb} MB > ${limitMb} MB — killing browser tree`);
      dead = true;
      const rows = table();
      for (const pid of descendants(process.pid, rows).reverse()) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
      process.exit(2);
    }
  } catch {}
}, 1000);

try {
  const browser = await launcher.launch({
    executablePath,
    headless: args.headed ? false : true,
    args: browserName === "chromium" ? ["--no-sandbox"] : [],
  });
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(url, { waitUntil: "load", timeout: 90000 });
  await page.waitForFunction(() => !document.getElementById("playStopButton").disabled, null, {
    timeout: 180000,
  });
  await page.evaluate(() => {
    const v = document.getElementById("volumeControl");
    if (v) {
      v.value = "0";
      v.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await page.click("#playStopButton");
  const remaining = Math.max(1, seconds - (Date.now() - started) / 1000);
  await page.waitForTimeout(remaining * 1000);
  console.log(`[profile] max ${max} MB, csv ${out}`);
  if (errors.length) console.log(`[profile] ${errors.length} console error(s), first: ${errors[0].slice(0, 160)}`);
  await browser.close();
} catch (e) {
  console.error("[profile] failed:", e?.message ?? e);
} finally {
  clearInterval(sampler);
}
