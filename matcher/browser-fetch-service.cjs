/**
 * Host-side browser fetch microservice — port 7654.
 * Runs on the WSL host (not inside Docker).
 * Docker viewer calls: POST http://host.docker.internal:7654/fetch
 *   Body: { urls: string[] }
 * Returns: { results: { [url]: { title, text, ok } } }
 *
 * Start with: node matcher/browser-fetch-service.cjs
 * Or via: matcher/start-browser-service.sh
 */
"use strict";
const http = require("node:http");
const fs   = require("node:fs");
const os   = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const PORT           = 7654;
const PLAYWRIGHT_DIR = "/home/michael/.hermes/projects/manheim";
const DEFAULT_CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

// Cookies path: prefer env var, then matcher/state/, then /tmp/
const COOKIES_PATH = process.env.WEB_ENRICHMENT_COOKIES_PATH
  || [
    path.join(__dirname, "state", "glassdoor-cookies.json"),
    "/tmp/glassdoor-cookies.json",
  ].find(p => fs.existsSync(p))
  || "";

// ── WSL helpers ───────────────────────────────────────────────────────────────
function isWsl() {
  if (os.platform() !== "linux") return false;
  try { return /microsoft|wsl/i.test(fs.readFileSync("/proc/sys/kernel/osrelease", "utf8")); }
  catch { return false; }
}
function wslPath(p) { return execFileSync("wslpath", ["-w", p], { encoding: "utf8" }).trim(); }
function psq(v)     { return String(v).replace(/'/g, "''"); }

// ── Browser fetch (Windows Chrome via PowerShell) ─────────────────────────────
function fetchViaWindowsChrome(urls) {
  if (!isWsl()) {
    return { ok: false, error: "Not running in WSL — Windows Chrome interop unavailable" };
  }

  const winPlaywright  = wslPath(PLAYWRIGHT_DIR);
  const hasCookies     = fs.existsSync(COOKIES_PATH);
  const winCookiesPath = hasCookies ? wslPath(COOKIES_PATH) : "";

  // Build an inline script so we don't need fetch_browser.cjs on the Windows side
  const urlsJson = JSON.stringify(urls);
  const ps = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$env:NODE_PATH = '${psq(`${winPlaywright}\\node_modules`)}'

$nodeCandidates = @(
  "$env:USERPROFILE\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\node\\bin\\node.exe",
  "$env:LOCALAPPDATA\\hermes\\node\\node.exe",
  "$env:ProgramFiles\\nodejs\\node.exe",
  (Get-Command node.exe -ErrorAction SilentlyContinue).Source
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) -and ($_ -notmatch 'WindowsApps\\\\OpenAI\\.Codex') }
$node = $nodeCandidates | Select-Object -First 1
if (-not $node) { throw 'node.exe not found on Windows host' }

$script = @'
"use strict";
const path = require("node:path");
const fs   = require("node:fs");
const { chromium } = require(path.join(process.env.NODE_PATH, "playwright"));

async function main() {
  const urls = ${urlsJson};
  const cookiesPath = ${JSON.stringify(winCookiesPath)};
  let storageState;
  if (cookiesPath && fs.existsSync(cookiesPath)) {
    storageState = JSON.parse(fs.readFileSync(cookiesPath, "utf8"));
  }
  const browser = await chromium.launch({
    executablePath: ${JSON.stringify(DEFAULT_CHROME)},
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.7827.103 Safari/537.36",
    ...(storageState ? { storageState } : {}),
  });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  const results = {};
  for (const url of urls) {
    const page = await ctx.newPage();
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
      await page.waitForTimeout(3500);
      const title = await page.title();
      const text  = await page.evaluate(() => document.body.innerText);
      const ok    = text.length > 300 && !title.includes("Un instant") && !title.includes("Just a moment");
      results[url] = { title, text: text.slice(0, 8000), ok };
    } catch (e) {
      results[url] = { title: "", text: "", ok: false, error: e.message };
    } finally {
      await page.close();
    }
  }
  await browser.close();
  process.stdout.write(JSON.stringify(results));
}
main().catch(e => { process.stderr.write(e.message + "\\n"); process.exit(1); });
'@

$tmpFile = [System.IO.Path]::GetTempFileName() + ".cjs"
[System.IO.File]::WriteAllText($tmpFile, $script, [System.Text.UTF8Encoding]::new($false))
try {
  & $node $tmpFile
  exit $LASTEXITCODE
} finally {
  Remove-Item -LiteralPath $tmpFile -Force -ErrorAction SilentlyContinue
}
`;

  const encoded = Buffer.from(ps, "utf16le").toString("base64");
  const r = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { encoding: "utf8", timeout: 60000 }
  );

  if (r.status !== 0) {
    return { ok: false, error: (r.stderr || r.stdout || "powershell failed").slice(0, 500) };
  }
  try {
    return { ok: true, results: JSON.parse(r.stdout.trim()) };
  } catch {
    return { ok: false, error: "JSON parse failed: " + r.stdout.slice(0, 200) };
  }
}

// ── HTTP server ───────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", "application/json");

  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  if (req.method !== "POST" || u.pathname !== "/fetch") {
    res.writeHead(404);
    res.end(JSON.stringify({ error: "POST /fetch expected" }));
    return;
  }

  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    let urls;
    try {
      ({ urls } = JSON.parse(body));
      if (!Array.isArray(urls) || !urls.length) throw new Error("urls must be a non-empty array");
    } catch (e) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: e.message }));
      return;
    }

    console.log(`[browser-fetch-service] Fetching ${urls.length} URL(s):`, urls.map(u => u.slice(0, 80)));
    const result = fetchViaWindowsChrome(urls);
    res.writeHead(result.ok ? 200 : 500);
    res.end(JSON.stringify(result));
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[browser-fetch-service] Listening on port ${PORT}`);
  console.log(`[browser-fetch-service] Cookies: ${fs.existsSync(COOKIES_PATH) ? COOKIES_PATH : "NOT FOUND — Glassdoor will skip auth"}`);
});
