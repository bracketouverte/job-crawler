/**
 * Browser fetch helper — WSL→Windows Chrome via Playwright.
 * Called by web_enrichment.py via subprocess. Args: <url> [<url2> ...]
 * Outputs JSON to stdout: { url: { title, text, ok } }
 * Uses saved Glassdoor cookies if WEB_ENRICHMENT_COOKIES_PATH is set.
 *
 * Must NOT be run inside Docker — it needs WSL→Windows interop.
 */
"use strict";
const fs   = require("node:fs");
const os   = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const PLAYWRIGHT_DIR    = "/home/michael/.hermes/projects/manheim";
const DEFAULT_CHROME    = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const COOKIES_PATH_ENV  = process.env.WEB_ENRICHMENT_COOKIES_PATH || "";
const URLS              = process.argv.slice(2);

if (!URLS.length) { process.stdout.write("{}"); process.exit(0); }

// ── WSL relaunch ─────────────────────────────────────────────────────────────
function isWsl() {
  if (os.platform() !== "linux") return false;
  try { return /microsoft|wsl/i.test(fs.readFileSync("/proc/sys/kernel/osrelease", "utf8")); }
  catch { return false; }
}
function wslPath(p) { return execFileSync("wslpath", ["-w", p], { encoding: "utf8" }).trim(); }
function psq(v)     { return String(v).replace(/'/g, "''"); }

function relaunchOnWindowsIfNeeded() {
  if (!isWsl() || process.env.WEB_ENRICHMENT_REEXEC === "1") return;

  const winScript       = wslPath(__filename);
  const winPlaywright   = wslPath(PLAYWRIGHT_DIR);
  const winCookiesPath  = COOKIES_PATH_ENV ? wslPath(COOKIES_PATH_ENV) : "";
  const winArgs         = URLS.map(u => `'${psq(u)}'`).join(" ");

  const ps = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$env:WEB_ENRICHMENT_REEXEC = '1'
$env:NODE_PATH = '${psq(`${winPlaywright}\\node_modules`)}'
$env:WEB_ENRICHMENT_COOKIES_PATH = '${psq(winCookiesPath)}'
$nodeCandidates = @(
  "$env:USERPROFILE\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\node\\bin\\node.exe",
  "$env:LOCALAPPDATA\\hermes\\node\\node.exe",
  "$env:ProgramFiles\\nodejs\\node.exe",
  (Get-Command node.exe -ErrorAction SilentlyContinue).Source
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) -and ($_ -notmatch 'WindowsApps\\\\OpenAI\\.Codex') }
$node = $nodeCandidates | Select-Object -First 1
if (-not $node) { throw 'node.exe not found on Windows host' }
& $node '${psq(winScript)}' ${winArgs}
exit $LASTEXITCODE
`;
  const encoded = Buffer.from(ps, "utf16le").toString("base64");
  const r = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { stdio: ["ignore", "inherit", "inherit"] }
  );
  process.exit(r.status ?? 1);
}

relaunchOnWindowsIfNeeded();

// ── Running on Windows ────────────────────────────────────────────────────────
async function main() {
  const { chromium } = require(path.join(process.env.NODE_PATH, "playwright"));

  // Load cookies if available (Glassdoor cf_clearance etc.)
  let storageState;
  const cookiesPath = process.env.WEB_ENRICHMENT_COOKIES_PATH || "";
  if (cookiesPath && fs.existsSync(cookiesPath)) {
    storageState = JSON.parse(fs.readFileSync(cookiesPath, "utf8"));
  }

  const browser = await chromium.launch({
    executablePath: DEFAULT_CHROME,
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.7827.103 Safari/537.36",
    ...(storageState ? { storageState } : {}),
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });

  const results = {};

  for (const url of URLS) {
    const page = await context.newPage();
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
      // Wait for JS-rendered content (SPAs, Cloudflare challenges)
      await page.waitForTimeout(3500);
      const title = await page.title();
      const text  = await page.evaluate(() => document.body.innerText);
      const ok    = text.length > 300 && !title.includes("Un instant") && !title.includes("Just a moment");
      results[url] = { title, text: text.slice(0, 6000), ok };
    } catch (e) {
      results[url] = { title: "", text: "", ok: false, error: e.message };
    } finally {
      await page.close();
    }
  }

  await browser.close();
  process.stdout.write(JSON.stringify(results));
}

main().catch(e => {
  process.stderr.write(`[fetch_browser] ERROR: ${e.message}\n`);
  process.exit(1);
});
