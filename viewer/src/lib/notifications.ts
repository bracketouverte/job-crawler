import { readFile, rename, writeFile } from "node:fs/promises";
import type { HiddenJobsState, ScoreNotificationsState } from "./types.js";
import {
  HIDDEN_JOBS_PATH,
  SCORE_NOTIFICATIONS_PATH,
  DISCORD_WEBHOOK_URL,
  SCORE_NOTIFY_MIN_SCORE,
} from "./config.js";
import { companyLogoUrl, companyWebsite, normalizeLabel, jobMode, jobCompensation, decisionEmoji } from "./company.js";
import { analysisScore5 } from "./analysis.js";
import { selectJobUrlStatement } from "./db.js";
import { upsertQueueItem } from "./queue.js";

export async function readScoreNotifications(): Promise<ScoreNotificationsState> {
  try {
    const raw = await readFile(SCORE_NOTIFICATIONS_PATH, "utf8");
    const parsed = JSON.parse(raw) as Partial<ScoreNotificationsState>;
    return { sent: parsed.sent && typeof parsed.sent === "object" ? parsed.sent : {} };
  } catch {
    return { sent: {} };
  }
}

export async function writeScoreNotifications(state: ScoreNotificationsState): Promise<void> {
  await writeFile(SCORE_NOTIFICATIONS_PATH, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export async function notifyDiscordForScore(row: Record<string, unknown>, runId: string): Promise<boolean> {
  if (!DISCORD_WEBHOOK_URL || !Number.isFinite(SCORE_NOTIFY_MIN_SCORE)) {
    return false;
  }
  const analysis = row.analysis;
  const score = analysisScore5(analysis);
  if (score === null || score < SCORE_NOTIFY_MIN_SCORE) {
    return false;
  }
  // A good match in a country closed to the candidate
  if ((analysis as { application_recommendation?: unknown }).application_recommendation === "do_not_apply") {
    return false;
  }
  if (typeof row.provider !== "string" || typeof row.source_key !== "string" || typeof row.job_id !== "string") {
    return false;
  }

  const key = `${row.provider}|${row.source_key}|${row.job_id}`;
  const notifications = await readScoreNotifications();
  if (notifications.sent[key]?.score_5 >= score) {
    return false;
  }

  const title = String(row.title ?? "Job");
  const company = String(row.company ?? row.source_key);
  const dbJobUrl = (row.job_url == null && row.url == null)
    ? (selectJobUrlStatement.get(row.provider, row.source_key, row.job_id) as { job_url: string | null } | undefined)?.job_url ?? ""
    : "";
  const jobUrl = String(row.job_url ?? row.url ?? dbJobUrl);
  const thumbnailUrl = companyLogoUrl(company);
  const companyUrl = companyWebsite(company);
  const roleSummary = (analysis as { role_summary?: Record<string, unknown> } | null)?.role_summary ?? {};
  const tldr   = roleSummary.tldr   ? String(roleSummary.tldr)   : null;
  const domain = roleSummary.domain ? String(roleSummary.domain) : null;
  const validJobUrl = jobUrl.startsWith("http://") || jobUrl.startsWith("https://") ? jobUrl : undefined;
  const embed = {
    ...(companyUrl ? { author: { name: company, url: companyUrl } } : {}),
    title,
    url: validJobUrl,
    color: 3066993,
    ...(tldr ? { description: tldr } : {}),
    ...(thumbnailUrl ? { thumbnail: { url: thumbnailUrl } } : {}),
    fields: [
      { name: "Score", value: `${score.toFixed(1)}/5`, inline: true },
      { name: "Company", value: company || "n/a", inline: true },
      { name: "Location", value: normalizeLabel(row.location as string | null | undefined) || "n/a", inline: true },
      { name: "Mode", value: jobMode(row.location as string | null | undefined, row.employment_type as string | null | undefined), inline: true },
      { name: "Compensation", value: jobCompensation(row.compensation as string | null | undefined), inline: true },
      ...(domain ? [{ name: "Domain", value: domain, inline: true }] : []),
      { name: "Decision", value: decisionEmoji(score), inline: false },
    ],
  };

  const response = await fetch(DISCORD_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "Job Scanner",
      embeds: [embed],
      allowed_mentions: { parse: [] },
    }),
  });

  if (!response.ok) {
    const errMsg = `Discord webhook failed with status ${response.status}`;
    // A retry already has a queue item. Let the scheduler update its attempt count.
    if (row._run_id) throw new Error(errMsg);
    const discordQueueId = `discord_${runId}_${row.provider}_${row.source_key}_${row.job_id}`.replace(/[^a-z0-9_]/gi, "_");
    await upsertQueueItem({
      id: discordQueueId,
      job_key: `${row.provider}|${row.source_key}|${row.job_id}`,
      title: String(row.title ?? "Job"),
      company: String(row.company ?? row.source_key ?? ""),
      mode: "discord-only",
      status: "retrying",
      subtasks: [{ id: "discord", label: "Discord push", status: "error", error: errMsg }],
      attempt: 1,
      max_attempts: 3,
      next_retry_at: new Date(Date.now() + 60_000).toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      discord_payload: JSON.stringify({ ...row, _run_id: runId }),
      error: errMsg,
    });
    throw new Error(errMsg);
  }

  notifications.sent[key] = {
    score_5: score,
    notified_at: new Date().toISOString(),
    run_id: runId,
  };
  await writeScoreNotifications(notifications);
  return true;
}

export async function readHiddenJobs(): Promise<Set<string>> {
  let raw: string;
  try {
    raw = await readFile(HIDDEN_JOBS_PATH, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
  // A damaged file must not pass for an empty list: the next change would overwrite it
  const parsed = JSON.parse(raw) as Partial<HiddenJobsState> | null;
  if (!Array.isArray(parsed?.hidden)) throw new Error(`${HIDDEN_JOBS_PATH} holds no list of hidden jobs`);
  return new Set(parsed.hidden.filter((key): key is string => typeof key === "string"));
}

// Read-modify-write on a single file: one change at a time, or concurrent ones get lost
let lastHiddenChange: Promise<unknown> = Promise.resolve();

export function changeHiddenJobs(add: string[], remove: string[]): Promise<Set<string>> {
  const result = lastHiddenChange.then(async () => {
    const hidden = await readHiddenJobs();
    if (add.length === 0 && remove.length === 0) return hidden;
    for (const key of add) hidden.add(key);
    for (const key of remove) hidden.delete(key);
    const tmp = `${HIDDEN_JOBS_PATH}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ hidden: [...hidden].sort(), updated_at: new Date().toISOString() }, null, 2)}\n`, "utf8");
    await rename(tmp, HIDDEN_JOBS_PATH);
    return hidden;
  });
  lastHiddenChange = result.catch(() => {});
  return result;
}
