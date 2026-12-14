import assert from "node:assert/strict";
import test from "node:test";
import { createHttpClient } from "../http.js";
import { leverCrawler } from "./lever.js";

test("Lever keeps US postings and tries Europe only after a US 404", async (t) => {
  const path = "/v0/postings/Acme?mode=json";
  for (const status of [200, 404, 503]) {
    const requests: string[] = [];
    const jobUrl = `https://jobs.${status === 404 ? "eu." : ""}lever.co/Acme/abc`;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      requests.push(url);
      return requests.length === 1 && status !== 200
        ? new Response(null, { status })
        : Response.json([{ id: "abc", hostedUrl: jobUrl }]);
    });
    const result = leverCrawler.crawl({ identifier: "Acme" }, {
      http: createHttpClient({ retries: 0, timeoutMs: 1000 }),
      fetchedAt: () => "2026-12-14", markIncomplete: () => {}
    });
    if (status === 503) {
      await assert.rejects(result, /503/);
    } else {
      const [job] = await result;
      assert.deepEqual([job?.source_key, job?.job_id, job?.job_url], ["Acme", "abc", jobUrl]);
    }
    const expected = [`https://api.lever.co${path}`];
    if (status === 404) expected.push(`https://api.eu.lever.co${path}`);
    assert.deepEqual(requests, expected);
    t.mock.restoreAll();
  }
});
