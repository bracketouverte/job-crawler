import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { CatalogStore } from "./catalog-store.js";
import { importFantasticJobs, normalizeFantasticJob } from "./fantastic-jobs.js";
import { normalizeWorkdayJob } from "./providers/workday.js";

const at = "2026-12-14T12:00:00.000Z";
const path = "/job/Tampa-FL/Product-Owner_R1";
const ad = {
  url: `https://Acme.wd1.myworkdayjobs.com/Careers${path}`,
  title: "Product Owner",
  date_posted: "2026-12-10T00:00:00",
  locations_normalized: ["Tampa, Florida, United States", "Miami, Florida, United States"],
  employment_type: ["Full time"],
  ai_work_arrangement: "Remote OK",
  description_text: "Own the product.",
};

function fakeApify(usedUsd: number, items: unknown[] = [ad]): { starts: number } {
  const seen = { starts: 0 };
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (target.includes("/limits")) return Response.json({ data: { current: { monthlyUsageUsd: usedUsd }, limits: { maxMonthlyUsageUsd: 5 } } });
    if (target.includes("/items")) return Response.json(items);
    if (init?.method === "POST") seen.starts += 1;
    return Response.json({ data: { id: "r", status: "SUCCEEDED", defaultDatasetId: "d" } });
  }) as typeof fetch;
  return seen;
}

test("a Fantastic.jobs link gives the identifiers of our own Workday crawl", () => {
  const own = normalizeWorkdayJob({ tenant: "acme", shard: "wd1", site: "careers" }, "acme/wd1/careers", { externalPath: path }, at);
  const job = normalizeFantasticJob(ad, at);
  assert.deepEqual([job?.source_key, job?.job_id], [own.source_key, own.job_id]);
  assert.equal(job?.office, "Remote");

  const shared = normalizeFantasticJob({ url: `https://wd1.myworkdaysite.com/recruiting/acme/Careers${path}` }, at);
  assert.deepEqual([shared?.source_key, shared?.job_id], [own.source_key, own.job_id]);
  assert.equal(normalizeFantasticJob({ url: "https://example.com/job/1" }, at), null);
});

test("searches run when due, stop at the monthly cap, and a later Workday crawl keeps the place and the ad", async () => {
  const realFetch = globalThis.fetch;
  try {
    const dir = await mkdtemp(join(tmpdir(), "fantastic-"));
    const dbFile = join(dir, "catalog.sqlite");
    const now = Date.parse(at);
    const day = 86_400_000;
    const read = (): Array<Record<string, string | null>> => {
      const db = new Database(dbFile, { readonly: true });
      try { return db.prepare("SELECT location, office, parsed_jd FROM catalog_jobs").all() as Array<Record<string, string | null>>; } finally { db.close(); }
    };

    const none = fakeApify(0);
    await importFantasticJobs(dbFile, dir, "", now);
    assert.equal(none.starts, 0);

    const capped = fakeApify(4.7);
    await importFantasticJobs(dbFile, dir, "t", now);
    assert.equal(capped.starts, 0);

    const apify = fakeApify(1);
    await importFantasticJobs(dbFile, dir, "t", now);
    assert.equal(apify.starts, 2);
    await importFantasticJobs(dbFile, dir, "t", now + 3 * day);
    assert.equal(apify.starts, 2);
    await importFantasticJobs(dbFile, dir, "t", now + 4 * day);
    assert.equal(apify.starts, 3);

    // A start that fails may have been paid for: not tried again before the next date.
    const answered = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") throw new Error("connection lost");
      return answered(url, init);
    }) as typeof fetch;
    await assert.rejects(importFantasticJobs(dbFile, dir, "t", now + 8 * day));
    globalThis.fetch = answered;
    await importFantasticJobs(dbFile, dir, "t", now + 9 * day);
    assert.equal(apify.starts, 3);

    const store = new CatalogStore(dbFile);
    store.recordJobs([normalizeWorkdayJob({ tenant: "acme", shard: "wd1", site: "careers" }, "acme/wd1/careers", { title: "Product Owner", externalPath: path, locationsText: "2 Locations" }, at)], "fantastic-old");
    store.close();
    const [row] = read();
    assert.equal(row?.location, ad.locations_normalized.join("; "));
    assert.equal(row?.office, "Remote");
    assert.equal(JSON.parse(row?.parsed_jd ?? "{}").full_text, ad.description_text);

    fakeApify(1, []);
    await importFantasticJobs(dbFile, dir, "t", now + 40 * day);
    assert.equal(read().length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});
