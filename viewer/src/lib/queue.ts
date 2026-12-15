import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { STATE_DIR, RETRY_QUEUE_PATH } from "./config.js";
import type { QueueItem } from "./types.js";

export async function readQueue(): Promise<QueueItem[]> {
  try {
    const raw = await readFile(RETRY_QUEUE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function writeQueue(items: QueueItem[]): Promise<void> {
  const tmp = join(STATE_DIR, ".retry-queue.tmp.json");
  await writeFile(tmp, `${JSON.stringify(items, null, 2)}\n`, "utf8");
  await rename(tmp, RETRY_QUEUE_PATH);
}

// Read-modify-write on a single file: one change at a time, or concurrent ones get lost
let lastChange: Promise<void> = Promise.resolve();

function changeQueue(change: (items: QueueItem[]) => QueueItem[]): Promise<void> {
  const result = lastChange.then(async () => writeQueue(change(await readQueue())));
  lastChange = result.catch(() => {});
  return result;
}

export function upsertQueueItem(item: QueueItem): Promise<void> {
  return changeQueue((items) =>
    items.some((i) => i.id === item.id) ? items.map((i) => (i.id === item.id ? item : i)) : [...items, item],
  );
}

export function removeQueueItem(id: string): Promise<void> {
  return changeQueue((items) => items.filter((i) => i.id !== id));
}
