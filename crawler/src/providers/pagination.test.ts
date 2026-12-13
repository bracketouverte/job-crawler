import assert from "node:assert/strict";
import test from "node:test";
import { HttpError, createHttpClient } from "../http.js";
import type { CrawlContext, ProviderCrawler, SourceEntry } from "../types.js";
import { crawlerByProvider } from "./index.js";

const workday = { tenant: "acme", shard: "wd1", site: "jobs" };

/** Run a provider against scripted answers. Returns the number of jobs and the reasons for an incomplete read. */
async function read(provider: "workday" | "smartrecruiters" | "greenhouse" | "icims", source: SourceEntry, answer: (offset: number) => unknown, maxJobsPerSource?: number) {
  const reasons: string[] = [];
  const reply = async (url: string, body?: unknown) => answer((body as { offset?: number })?.offset ?? Number(new URL(url).searchParams.get("offset") ?? 0));
  const context = {
    http: { getJson: reply, postJson: reply, getText: reply },
    fetchedAt: () => "2026-12-13T00:00:00.000Z",
    maxJobsPerSource,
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

const sr = { identifier: "acme" };

test("a list that stops early or repeats itself is incomplete", async () => {
  const cases: Array<[string, (offset: number) => unknown, number]> = [
    ["total given once, then nothing", (offset) => (offset === 0 ? { totalFound: 250, content: list(0, 100) } : { content: [] }), 100],
    ["same page again, no total", () => ({ content: list(0, 100) }), 100],
    ["same page again, with a total", () => ({ totalFound: 300, content: list(0, 100) }), 100],
    ["odd answer on the second page", (offset) => (offset === 0 ? { totalFound: 250, content: list(0, 100) } : { error: "unavailable" }), 100]
  ];
  for (const [name, answer, count] of cases) {
    const result = await read("smartrecruiters", sr, answer);
    assert.equal(result.count, count, name);
    assert.equal(result.reasons.length, 1, name);
  }
});

test("Workday does not trust a total of 0 on a full page, and looks past 2000", async () => {
  assert.deepEqual(await read("workday", workday, (offset) => ({ total: 0, jobPostings: list(offset, Math.min(50, offset + 20)) })), { count: 50, reasons: [] });
  assert.deepEqual(await read("workday", workday, () => ({ total: 0, jobPostings: [] })), { count: 0, reasons: [] });
  assert.deepEqual(await read("workday", workday, (offset) => ({ total: 2000, jobPostings: list(offset, Math.min(2030, offset + 20)) })), { count: 2030, reasons: [] });
  const capped = await read("workday", workday, (offset) => ({ total: 2000, jobPostings: list(offset, Math.min(2000, offset + 20)) }));
  assert.equal(capped.count, 2000);
  assert.equal(capped.reasons.length, 1);
});

test("a job limit is incomplete only when it cuts something", async () => {
  const answer = (size: number) => (offset: number) => ({ totalFound: size, content: list(offset, Math.min(size, offset + 100)) });
  assert.deepEqual(await read("smartrecruiters", sr, answer(100), 100), { count: 100, reasons: [] });
  const cut = await read("smartrecruiters", sr, answer(150), 100);
  assert.equal(cut.count, 100);
  assert.ok(cut.reasons.length > 0);
});

test("iCIMS needs the whole document and reads CDATA", async () => {
  const job = (id: number) => `<url><loc><![CDATA[https://careers-acme.icims.com/jobs/${id}/pm/job]]></loc></url>`;
  await assert.rejects(read("icims", sr, () => `<urlset>${job(1)}<url>`));
  assert.equal((await read("icims", sr, () => `<urlset xmlns="x">${job(1)}${job(2)}</urlset>`)).count, 2);
  assert.deepEqual(await read("icims", sr, () => "<urlset></urlset>"), { count: 0, reasons: [] });
});
