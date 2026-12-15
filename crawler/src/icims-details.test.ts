import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { CatalogStore } from "./catalog-store.js";
import { enrichIcimsJobs, parseIcimsDetails } from "./icims-details.js";
import { parseIcimsSitemap } from "./providers/icims.js";

const at = "2026-12-01T05:00:00.000Z";
const script = (fields: object) =>
  `<script type="application/ld+json">${JSON.stringify({ "@type": "JobPosting", ...fields })}</script>`;

test("iCIMS keeps remote places and spells out countries for the foreign location filter", () => {
  const html = `<script type="application/ld+json">{broken}</script>
    <script type="application/ld+json">{"@type":"Organization"}</script>` + script({
    jobLocation: ["PT", "RO"].map((addressCountry) => ({
      address: { addressLocality: "Remote", addressRegion: "UNAVAILABLE", addressCountry },
    })),
  });
  const details = parseIcimsDetails(html);
  assert.equal(details?.location, "Remote, Portugal; Remote, Romania");
  assert.equal(details?.office, null);
  assert.equal(details?.compensation, null);
  assert.equal(details?.posted_at, null);
  assert.equal(parseIcimsDetails(script({ jobLocation: [{ address: { addressCountry: "US" } }] }))?.location, "United States");
  assert.equal(parseIcimsDetails(script({ jobLocation: [{ address: { addressLocality: "UNAVAILABLE" } }] }))?.location, null);
  assert.equal(parseIcimsDetails(script({ datePosted: "2024-12-14T21:44:31.840Z" }))?.posted_at, null);
  assert.equal(parseIcimsDetails("<html></html>"), null);
});

test("iCIMS resolves a foreign city and keeps a remote job's country when its city is missing", () => {
  const dubai = parseIcimsDetails(script({ jobLocation: [{ address: {
    addressLocality: "Dubai", addressRegion: "UNAVAILABLE", addressCountry: "AE",
  } }] }));
  assert.equal(dubai?.location, "Dubai, United Arab Emirates");
  assert.equal(dubai?.lat, 25.0772);
  const remote = parseIcimsDetails(script({
    jobLocation: [{ address: { addressCountry: "US", addressLocality: "UNAVAILABLE" } }],
    jobLocationType: "TELECOMMUTE",
  }));
  assert.equal(remote?.office, "Remote");
  assert.equal(remote?.location, "United States");
  assert.equal(remote?.lat, null);
});

test("only missing iCIMS places for wanted titles are fetched, and the next sitemap keeps the details", async (t) => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    res.end(script({
      jobLocation: [{ address: { addressLocality: "Seattle", addressRegion: "WA", addressCountry: "US" } }],
      jobLocationType: "TELECOMMUTE", employmentType: "FULL_TIME", datePosted: at,
      baseSalary: { currency: "USD", minValue: 94700, maxValue: 161300 },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const titles = ["Senior Product Manager", "PRODUCT OWNER", "Product Builder", "Product Manager", "Engineer",
    "Associate Product Manager", "Product Owner Growth", "Marketing Product Builder", "Salesforce Product Owner"];
  const xml = titles.map((title, id) =>
    `<loc>http://127.0.0.1:${address.port}/jobs/${id}/${title.replaceAll(" ", "-")}/job</loc>`).join("");
  const jobs = parseIcimsSitemap("acme", xml, at);
  jobs.push({ ...jobs[0]!, provider: "lever" });
  const file = join(await mkdtemp(join(tmpdir(), "icims-")), "catalog.sqlite");
  const store = new CatalogStore(file);
  t.after(() => store.close());
  store.recordJobs(jobs, "first");
  const db = new Database(file);
  t.after(() => db.close());
  db.exec("UPDATE catalog_jobs SET location = 'Paris', compensation = 'viewer' WHERE job_id = '3' OR provider = 'lever'");
  db.exec("UPDATE catalog_jobs SET location = ' ', compensation = 'viewer' WHERE job_id = '2'");
  await enrichIcimsJobs(file);
  store.recordJobs(jobs, "second");
  await enrichIcimsJobs(file);
  assert.deepEqual(requests.sort(), jobs.slice(0, 3).map((job) => new URL(job.job_url!).pathname + "?in_iframe=1"));
  const row = db.prepare("SELECT * FROM catalog_jobs WHERE provider = 'icims' AND job_id = '0'").get() as Record<string, unknown>;
  assert.equal(row.location, "Seattle, WA, United States");
  assert.equal(row.office, "Remote");
  assert.equal(row.employment_type, "FULL_TIME");
  assert.equal(row.employment_type_canonical, "Full-time");
  assert.equal(row.compensation, "USD 94700 - 161300 per year");
  assert.equal(row.posted_at, at);
  assert.equal(row.updated_at, at);
  assert.equal(row.seen_run_id, "second");
  assert.ok(row.lat && row.lon);
  const read = db.prepare("SELECT location, compensation FROM catalog_jobs WHERE provider = ? AND job_id = ?");
  assert.deepEqual(read.get("icims", "3"), { location: "Paris", compensation: "viewer" });
  assert.deepEqual(read.get("icims", "2"), { location: row.location, compensation: "viewer" });
  assert.deepEqual(read.get("lever", "0"), { location: null, compensation: null });
});

test("iCIMS stops after three consecutive refusals without retrying 429", async (t) => {
  const statuses = [403, 429, 410, 429, 403, 429, 200];
  const server = createServer((_req, res) => res.writeHead(statuses.shift()!).end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const file = join(await mkdtemp(join(tmpdir(), "icims-")), "catalog.sqlite");
  const store = new CatalogStore(file);
  const xml = statuses.map((_, id) => `<loc>http://127.0.0.1:${address.port}/jobs/${id}/product-owner/job</loc>`).join("");
  store.recordJobs(parseIcimsSitemap("acme", xml, at), "first");
  store.close();
  await enrichIcimsJobs(file);
  assert.deepEqual(statuses, [200]);
});
