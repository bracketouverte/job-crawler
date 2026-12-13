import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { DISCORD_WEBHOOK_URL, MATCHER_DIR, MODEL_HEALTH_PATH, PYTHON_BIN } from "./config.js";

type ModelState = { state: "ok" | "dead" | "down"; error: string | null; seconds: number };
type ModelReport = { models: Record<string, ModelState>; usable: number; min_scorers: number; catalogue: string[] | null };
type ModelHealth = ModelReport & { checked_at: string; blocked_reason: string | null; pending_alerts: string[] };

const CHECK_EVERY_MS = 24 * 3600_000;
const RECHECK_WHEN_BLOCKED_MS = 3600_000;
const TICK_MS = 5 * 60_000;
const ALERT_AFTER_FAILED_RUNS = 3;

const execFileAsync = promisify(execFile);
let running = false;

let health: ModelHealth | null = (() => {
  try {
    const saved = JSON.parse(readFileSync(MODEL_HEALTH_PATH, "utf8")) as ModelHealth;
    return typeof saved.usable === "number" ? saved : null;
  } catch {
    return null;
  }
})();
const pendingAlerts: string[] = health?.pending_alerts ?? [];
let failedRuns = 0;
// Restarting is how one tries again after a fix: do not wait for the next hourly check
let recheckRequested = health !== null && health.blocked_reason !== null;

export function modelHealth(): ModelHealth | null {
  return health;
}

/** Why automatic scoring must not start, or null when it can. */
export function scoringBlockedReason(): string | null {
  return health === null ? "models not checked yet" : health.blocked_reason;
}

function raise(alert: string): void {
  pendingAlerts.push(alert);
  save().catch((error) => console.error("[model-health]", error));
}

/**
 * Feed back what real runs say: `scored` when at least one job got a score, plus the errors.
 * A lack of models triggers a check at the next tick; repeated failures are reported even
 * when every model passes its check.
 */
export function recordRunOutcome(scored: boolean, errors: Iterable<string>): void {
  const all = [...errors];
  if (all.some((e) => /Not enough scorers|Synthesis failed/.test(e))) recheckRequested = true;
  if (scored) {
    if (failedRuns >= ALERT_AFTER_FAILED_RUNS) raise("✅ Analyses work again");
    failedRuns = 0;
  } else if (all.length > 0 && ++failedRuns === ALERT_AFTER_FAILED_RUNS) {
    raise(`🛑 ${failedRuns} analyses in a row failed: ${all[0]!.slice(0, 300)}`);
  }
}

/** What changed since the previous check, as messages for the user. */
export function healthAlerts(previous: ModelHealth | null, current: ModelHealth): string[] {
  const alerts: string[] = [];
  const dead = Object.keys(current.models).filter(
    (m) => current.models[m]!.state === "dead" && previous?.models[m]?.state !== "dead",
  );
  if (dead.length > 0) {
    alerts.push(`⚠️ Retired model(s), remove from matcher/models.json: ${dead.join(", ")}`);
  }
  if (current.blocked_reason && !previous?.blocked_reason) {
    alerts.push(`🛑 Automatic scoring paused: ${current.blocked_reason}`);
  }
  if (!current.blocked_reason && previous?.blocked_reason) {
    alerts.push("✅ Automatic scoring resumed");
  }
  if (previous?.catalogue && current.catalogue) {
    const added = current.catalogue.filter((m) => !previous.catalogue!.includes(m));
    if (added.length > 0) {
      alerts.push(`🆕 New in the catalogue, benchmark before use: ${added.join(", ")}`);
    }
  }
  return alerts;
}

async function save(): Promise<void> {
  if (health === null) return;
  health.pending_alerts = pendingAlerts;
  await writeFile(MODEL_HEALTH_PATH, `${JSON.stringify(health, null, 2)}\n`, "utf8");
}

async function checkModels(): Promise<void> {
  const previous = health;
  const checked_at = new Date().toISOString();
  try {
    const { stdout } = await execFileAsync(PYTHON_BIN, [join(MATCHER_DIR, "model_pool.py")], { timeout: 10 * 60_000 });
    const report = JSON.parse(stdout) as ModelReport;
    if (typeof report.usable !== "number" || typeof report.min_scorers !== "number") throw new Error("invalid report");
    health = {
      ...report,
      catalogue: report.catalogue ?? previous?.catalogue ?? null,
      checked_at,
      blocked_reason: report.usable < report.min_scorers
        ? `${report.usable} model(s) answering, ${report.min_scorers} required`
        : null,
      pending_alerts: pendingAlerts,
    };
  } catch (error) {
    // Not knowing is not "ok": pause, and try again at the next tick.
    console.error("[model-health] check failed:", error);
    recheckRequested = true;
    health = {
      ...(previous ?? { models: {}, usable: 0, min_scorers: 0, catalogue: null }),
      checked_at,
      blocked_reason: `the model check itself failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
      pending_alerts: pendingAlerts,
    };
  }
  const alerts = healthAlerts(previous, health);
  console.log(`[model-health] ${health.blocked_reason ?? `${health.usable} scoring models ok`}${alerts.length ? ` | ${alerts.join(" | ")}` : ""}`);
  pendingAlerts.push(...alerts);
  await save();
}

/** Alerts stay queued, across restarts too, until Discord accepts them. */
async function sendAlerts(): Promise<void> {
  if (!DISCORD_WEBHOOK_URL) pendingAlerts.length = 0;
  while (pendingAlerts.length > 0) {
    const response = await fetch(DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "Job Scanner", content: pendingAlerts[0]!.slice(0, 2000), allowed_mentions: { parse: [] } }),
    });
    if (!response.ok) throw new Error(`Discord webhook failed with status ${response.status}`);
    pendingAlerts.shift();
    await save();
  }
}

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const age = health ? Date.now() - new Date(health.checked_at).getTime() : Infinity;
    if (recheckRequested || age > (health?.blocked_reason ? RECHECK_WHEN_BLOCKED_MS : CHECK_EVERY_MS)) {
      recheckRequested = false;
      await checkModels();
    }
    await sendAlerts();
  } catch (error) {
    console.error("[model-health]", error);
  } finally {
    running = false;
  }
}

/** Resolves after the first check, so that nothing is scored before it. */
export async function startModelHealthChecks(): Promise<void> {
  setInterval(() => void tick(), TICK_MS);
  await tick();
}
