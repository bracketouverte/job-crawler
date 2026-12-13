import assert from "node:assert/strict";
import test from "node:test";
import { HttpError, createHttpClient } from "../http.js";
import type { CrawlContext, ProviderCrawler, SourceEntry } from "../types.js";
import { crawlerByProvider } from "./index.js";

const workday = { tenant: "acme", shard: "wd1", site: "jobs" };

/** Run a provider against scripted answers. Returns the number of jobs and the reasons for an incomplete read. */
async function read(provider: "workday" | "smartrecruiters" | "greenhouse" | "icims", source: SourceEntry, answer: (offset: number) => unknown) {
  const reasons: string[] = [];
  const reply = async (url: string, body?: unknown) => answer((body as { offset?: number })?.offset ?? Number(new URL(url).searchParams.get("offset") ?? 0));
  const context = {
    http: { getJson: reply, postJson: reply, getText: reply },
    fetchedAt: () => "2026-12-13T00:00:00.000Z",
    markIncomplete: (reason: string) => reasons.push(reason)
  } as unknown as CrawlContext;
  const jobs = await (crawlerByProvider.get(provider) as ProviderCrawler).crawl(source, context);
  return { count: new Set(jobs.map((job) => job.job_id)).size, reasons };
}
const list = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, i) => ({ id: String(from + i), title: "PM", name: "PM" }));

test("Workday reads every page although the total is 0 after the first one", async () => {
  const result = await read("workday", workday, (offset) => ({ total: offset === 0 ? 95 : 0, jobPostings: list(offset, Math.min(95, offset + 20)) }));
  assert.deepEqual(result, { count: 95, reasons: [] });
});

test("Workday keeps what it read when a later page fails", async () => {
  const result = await read("workday", workday, (offset) => {
    if (offset >= 40) throw new HttpError("HTTP 404", 404);
    return { total: 95, jobPostings: list(offset, offset + 20) };
  });
  assert.equal(result.count, 40);
  assert.equal(result.reasons.length, 1);
});

test("SmartRecruiters skips nothing when pages are shorter than asked", async () => {
  const result = await read("smartrecruiters", { identifier: "acme" }, (offset) => ({ totalFound: 150, content: list(offset, Math.min(150, offset + 50)) }));
  assert.deepEqual(result, { count: 150, reasons: [] });
});

test("an answer without the expected list is a failure, an empty list is not", async () => {
  await assert.rejects(read("greenhouse", { identifier: "acme" }, () => ({ error: "unavailable" })));
  await assert.rejects(read("workday", workday, () => ({ error: "unavailable" })));
  await assert.rejects(read("icims", { identifier: "acme" }, () => "<html>blocked</html>"));
  assert.deepEqual(await read("greenhouse", { identifier: "acme" }, () => ({ jobs: [] })), { count: 0, reasons: [] });
});

test("an anti-bot page is not requested again", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("<html>", { status: 429, headers: { "cf-mitigated": "challenge" } });
  };
  try {
    await assert.rejects(createHttpClient({ timeoutMs: 1000, retries: 3 }).getText("https://example.com"), /anti-bot/);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
