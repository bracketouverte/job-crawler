import assert from "node:assert/strict";
import test from "node:test";
import { createHttpClient, HttpError } from "./http.js";

test("getJson returns parsed JSON", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });

  try {
    const http = createHttpClient({ timeoutMs: 1000, retries: 0 });
    assert.deepEqual(await http.getJson("https://example.com"), { ok: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("getJson throws HttpError for non-transient status without retry", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("nope", { status: 404 });

  try {
    const http = createHttpClient({ timeoutMs: 1000, retries: 1 });
    await assert.rejects(() => http.getJson("https://example.com"), (error) => {
      assert.equal(error instanceof HttpError, true);
      assert.equal((error as HttpError).status, 404);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("getJson sent to another site's home page is a 404, sent elsewhere is read", async () => {
  const originalFetch = globalThis.fetch;
  const answerFrom = (url: string) => async () => Object.defineProperty(new Response("{}", { status: 200 }), "url", { value: url });

  try {
    const http = createHttpClient({ timeoutMs: 1000, retries: 0 });
    globalThis.fetch = answerFrom("https://www.bamboohr.com/");
    await assert.rejects(() => http.getJson("https://gone.bamboohr.com/careers/list"), (error) => (error as HttpError).status === 404);
    globalThis.fetch = answerFrom("https://new-name.bamboohr.com/careers/list");
    assert.deepEqual(await http.getJson("https://old-name.bamboohr.com/careers/list"), {});
  } finally {
    globalThis.fetch = originalFetch;
  }
});
