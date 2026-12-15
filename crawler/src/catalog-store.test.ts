import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { CatalogStore } from "./catalog-store.js";
import { NormalizedJob } from "./types.js";

test("catalog keeps publication, first sighting and latest sighting distinct", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "catalog-"));
  const file = join(dir, "catalog.sqlite");
  const store = new CatalogStore(file);
  const db = new Database(file);
  t.after(async () => {
    db.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const job: NormalizedJob = {
    provider: "ashby", source_key: "acme", job_id: "1", title: "Engineer",
    location: null, employment_type: null, compensation: null, department: null,
    office: null, language: null, updated_at: null, job_url: null,
    posted_at: "2026-12-01T12:00:00Z", fetched_at: "2026-12-14T12:00:00Z"
  };
  const dates = db.prepare("SELECT posted_at, first_seen_at, last_seen_at FROM catalog_jobs WHERE job_id = ?");
  store.recordJobs([job, { ...job, job_id: "2", posted_at: null }], "first");
  assert.deepEqual(dates.get("2"), {
    posted_at: null, first_seen_at: job.fetched_at, last_seen_at: job.fetched_at
  });
  const later = "2026-12-15T12:00:00Z";
  store.recordJobs([{ ...job, fetched_at: later }], "second");
  assert.deepEqual(dates.get("1"), {
    posted_at: job.posted_at, first_seen_at: job.fetched_at, last_seen_at: later
  });
});
