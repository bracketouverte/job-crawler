import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { DISCORD_WEBHOOK_URL, MATCHER_DIR, MODEL_HEALTH_PATH, PYTHON_BIN } from "./config.js";

type ModelState = { state: "ok" | "dead" | "down"; error: string | null; seconds: number };
type ModelReport = { models: Record<string, ModelState>; min_scorers: number; catalogue: string[] | null };
type ModelHealth = ModelReport & { checked_at: string; blocked_reason: string | null };

const CHECK_EVERY_MS = 24 * 3600_000;
const RECHECK_WHEN_BLOCKED_MS = 3600_000;
const TICK_MS = 5 * 60_000;

const execFileAsync = promisify(execFile);
let running = false;
let recheckRequested = false;

let health: ModelHealth | null = (() => {
  try {
    return JSON.parse(readFileSync(MODEL_HEALTH_PATH, "utf8")) as ModelHealth;
  } catch {
    return null;
  }
})();

export function modelHealth(): ModelHealth | null {
  return health;
}

/** Why automatic scoring must not start, or null when it can. */
export function scoringBlockedReason(): string | null {
  return health?.blocked_reason ?? null;
}

/** Ask for a check at the next tick, e.g. after a run failed for lack of scorers. */
export function requestModelCheck(): void {
  recheckRequested = true;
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

async function checkModels(): Promise<void> {
  const { stdout } = await execFileAsync(PYTHON_BIN, [join(MATCHER_DIR, "model_pool.py")], { timeout: 10 * 60_000 });
  const report = JSON.parse(stdout) as ModelReport;
  const usable = Object.values(report.models).filter((m) => m.state === "ok").length;
  const previous = health;
  health = {
    ...report,
    catalogue: report.catalogue ?? previous?.catalogue ?? null,
    checked_at: new Date().toISOString(),
    blocked_reason: usable < report.min_scorers
      ? `${usable} model(s) answering, ${report.min_scorers} required`
      : null,
  };
  await writeFile(MODEL_HEALTH_PATH, `${JSON.stringify(health, null, 2)}\n`, "utf8");

  const alerts = healthAlerts(previous, health);
  console.log(`[model-health] ${usable}/${Object.keys(report.models).length} models ok${alerts.length ? ` | ${alerts.join(" | ")}` : ""}`);
  if (alerts.length > 0 && DISCORD_WEBHOOK_URL) {
    const response = await fetch(DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "Job Scanner", content: alerts.join("\n").slice(0, 2000), allowed_mentions: { parse: [] } }),
    });
    if (!response.ok) console.error(`[model-health] Discord webhook failed with status ${response.status}`);
  }
}

async function tick(): Promise<void> {
  const age = health ? Date.now() - new Date(health.checked_at).getTime() : Infinity;
  const due = age > (health?.blocked_reason ? RECHECK_WHEN_BLOCKED_MS : CHECK_EVERY_MS);
  if (running || (!due && !recheckRequested)) return;
  running = true;
  recheckRequested = false;
  try {
    await checkModels();
  } catch (error) {
    console.error("[model-health] check failed:", error);
  } finally {
    running = false;
  }
}

/** Resolves after the first check, so that nothing is scored before it. */
export async function startModelHealthChecks(): Promise<void> {
  setInterval(() => void tick(), TICK_MS);
  await tick();
}
