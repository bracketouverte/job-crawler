import { activeRunIds } from "./config.js";
import { readQueue, upsertQueueItem, removeQueueItem } from "./queue.js";
import { scoringBlockedReason } from "./model-health.js";
import { notifyDiscordForScore } from "./notifications.js";
import type { QueueItem } from "./types.js";

const RETRY_INTERVAL_MS = 10_000;
const RETRY_BACKOFF_BASE_S = 30;

// Lazily imported to avoid circular deps (match-run imports queue, scheduler imports match-run)
async function getExecuteMatchRunFromInput(): Promise<(runId: string, mode?: string) => Promise<void>> {
  const mod = await import("./match-run.js");
  return mod.executeMatchRunFromInput;
}

async function retryDiscordItem(item: QueueItem): Promise<void> {
  // Older queue files kept the payload in error until the first failed retry.
  let payload = item.discord_payload ?? item.error;
  if (!payload?.startsWith("{")) {
    const runId = item.id.match(/^(?:discord_)+(run_\d{14}_[a-z0-9]+)_/)?.[1];
    const { readJsonl, matchRunResultsPath } = await import("./match-run.js");
    const results = runId ? await readJsonl(matchRunResultsPath(runId)) as Record<string, unknown>[] : [];
    const row = results.find((r) => `${r.provider}|${r.source_key}|${r.job_id}` === item.job_key && r.status === "ok");
    if (!row) {
      const error = "Cannot resend: the original Discord payload and analysis result are missing";
      await upsertQueueItem({ ...item, status: "permanent_error", error, next_retry_at: undefined,
        subtasks: item.subtasks.map((s) => ({ ...s, status: "permanent_error", error })), updated_at: new Date().toISOString() });
      return;
    }
    payload = JSON.stringify({ ...row, _run_id: runId });
  }
  try {
    const row = JSON.parse(payload) as Record<string, unknown>;
    await notifyDiscordForScore(row, String(row._run_id ?? item.id));
    await removeQueueItem(item.id);
  } catch (e) {
    const nextAttempt = item.attempt + 1;
    const isPermanent = nextAttempt >= item.max_attempts;
    await upsertQueueItem({
      ...item,
      discord_payload: payload,
      attempt: nextAttempt,
      status: isPermanent ? "permanent_error" : "retrying",
      next_retry_at: isPermanent ? undefined : new Date(Date.now() + RETRY_BACKOFF_BASE_S * 2 ** nextAttempt * 1000).toISOString(),
      updated_at: new Date().toISOString(),
      error: e instanceof Error ? e.message : String(e),
      subtasks: item.subtasks.map((s) =>
        s.id === "discord" ? { ...s, status: isPermanent ? "permanent_error" : "error", error: e instanceof Error ? e.message : String(e) } : s,
      ),
    });
  }
}

function isDue(item: QueueItem): boolean {
  return item.status === "retrying" && !!item.next_retry_at && new Date(item.next_retry_at).getTime() <= Date.now();
}

async function tick(): Promise<void> {
  const due = (await readQueue()).filter(isDue);

  const relaunched = new Set<string>();
  for (const item of due) {
    const isDiscordOnly = item.mode === "discord-only";

    // Keep the remaining attempts for when models answer again
    if (!isDiscordOnly && scoringBlockedReason() !== null) continue;

    // A retry scores the whole run again: once is enough for all its jobs
    const runId = item.id.includes(":") ? item.id.slice(0, item.id.indexOf(":")) : item.id;
    if (!isDiscordOnly) {
      if (relaunched.has(runId) || activeRunIds.has(runId)) continue;
      relaunched.add(runId);
    }

    // Earlier items take minutes: another tick may have handled this one meanwhile
    if (!(await readQueue()).some((i) => i.id === item.id && isDue(i))) continue;

    // Mark as running before we start so concurrent ticks don't double-fire
    await upsertQueueItem({ ...item, status: "running", updated_at: new Date().toISOString() });

    if (isDiscordOnly) {
      await retryDiscordItem(item);
      continue;
    }

    try {
      const executeMatchRunFromInput = await getExecuteMatchRunFromInput();
      await executeMatchRunFromInput(runId, item.mode);
      // On success executeMatchRun updates the queue item status to "done" itself
    } catch (e) {
      const nextAttempt = item.attempt + 1;
      const isPermanent = nextAttempt >= item.max_attempts;
      await upsertQueueItem({
        ...item,
        attempt: nextAttempt,
        status: isPermanent ? "permanent_error" : "retrying",
        next_retry_at: isPermanent ? undefined : new Date(Date.now() + RETRY_BACKOFF_BASE_S * 2 ** nextAttempt * 1000).toISOString(),
        updated_at: new Date().toISOString(),
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

export function startRetryScheduler(): void {
  setInterval(() => {
    tick().catch((e) => console.error("[retry-scheduler] tick error:", e));
  }, RETRY_INTERVAL_MS);
}
