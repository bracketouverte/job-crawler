import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CatalogStore } from "./catalog-store.js";
import { NormalizedJob } from "./types.js";

// Stopgap: Workday refuses our own crawl in waves, so a paid service with a free plan lists the jobs we
// want most. See docs/fonctions-en-arriere-plan.md.
const API = "https://api.apify.com/v2";
const ACTOR = "fantastic-jobs~workday-jobs-api";
const JOBS_PER_SEARCH = 200; // the least the service accepts
const SEARCH_COST_USD = 0.4;
const KEEP_DAYS = 30;
const DAY_MS = 86_400_000;

const SEARCHES = [
  { name: "remote", everyDays: 3.5, input: { locationSearch: ["United States"], aiWorkArrangementFilter: ["Remote OK", "Remote Solely"] } },
  { name: "florida", everyDays: 15, input: { locationSearch: ["Florida"] } },
];
// Same titles as the saved searches of the viewer.
export const TITLES = {
  titleSearch: ["Product Manager", "Product Owner", "Product Builder"],
  titleExclusionSearch: ["Associate", "Growth", "Marketing", "Salesforce"],
};

export type FantasticJob = {
  url: string;
  title?: string | null;
  date_posted?: string | null;
  locations_normalized?: string[] | null;
  employment_type?: string[] | null;
  description_text?: string | null;
  ai_work_arrangement?: string | null;
  ai_salary_currency?: string | null;
  ai_salary_min_value?: number | null;
  ai_salary_max_value?: number | null;
  ai_salary_unit_text?: string | null;
};

/** The job under the identifiers our own Workday crawl gives it, or null when its link is not a Workday one. */
export function normalizeFantasticJob(job: FantasticJob, fetchedAt: string): NormalizedJob | null {
  const site = job.url.match(/^https:\/\/([^./]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/]+)(\/job\/[^?#]+)/);
  const shared = job.url.match(/^https:\/\/(wd\d+)\.myworkdaysite\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?recruiting\/([^/]+)\/([^/]+)(\/job\/[^?#]+)/);
  const [tenant, shard, name, path] = site ? site.slice(1) : shared ? [shared[2], shared[1], shared[3], shared[4]] : [];
  if (path === undefined) {
    return null;
  }

  const postedMs = Date.parse(`${job.date_posted?.slice(0, 10)}T00:00:00Z`);
  const posted = Number.isNaN(postedMs) ? null : new Date(postedMs).toISOString();
  const arrangement = job.ai_work_arrangement ?? "";
  const office = arrangement.startsWith("Remote") ? "Remote" : arrangement === "Hybrid" ? "Hybrid" : null;
  const location = job.locations_normalized?.join("; ") || null;
  const compensation = job.ai_salary_min_value && job.ai_salary_max_value
    ? `${job.ai_salary_currency ?? "USD"} ${job.ai_salary_min_value} - ${job.ai_salary_max_value} per ${(job.ai_salary_unit_text ?? "YEAR").toLowerCase()}`
    : null;
  const employmentType = job.employment_type?.[0] ?? null;

  return {
    provider: "workday",
    source_key: `${tenant}/${shard}/${name}`.toLowerCase(),
    job_id: path,
    title: job.title ?? null,
    location,
    employment_type: employmentType,
    compensation,
    department: null,
    office,
    language: null,
    updated_at: posted,
    posted_at: posted,
    job_url: job.url,
    fetched_at: fetchedAt,
    // What the viewer would otherwise read from the page: Workday may refuse that too.
    parsed_jd: job.description_text
      ? { title: job.title, location, compensation, workplace_type: office, employment_type: employmentType, posted_datetime: posted, full_text: job.description_text, url: job.url, provider: "workday" }
      : null,
  };
}

/** Add the searches that are due to the catalog. Does nothing without APIFY_TOKEN. */
export async function importFantasticJobs(catalogDbFile: string, stateDir: string, token = process.env.APIFY_TOKEN, now = Date.now()): Promise<void> {
  if (!token) {
    return;
  }
  const stateFile = join(stateDir, "fantastic-jobs.json");
  const lastRuns = readLastRuns(stateFile);

  for (const search of SEARCHES) {
    if (now - Date.parse(lastRuns[search.name] ?? "1970-01-01") < search.everyDays * DAY_MS) {
      continue;
    }

    // Written before paying: neither a crash nor a crawl started meanwhile may pay for the same search again.
    const previous = lastRuns[search.name];
    const save = (date: string | undefined): void => {
      lastRuns[search.name] = date;
      writeFileSync(stateFile, `${JSON.stringify(lastRuns, null, 2)}\n`, "utf8");
    };
    save(new Date(now).toISOString());

    const { current, limits } = await call<{ current: { monthlyUsageUsd: number }; limits: { maxMonthlyUsageUsd: number } }>("users/me/limits", token).catch((error: unknown) => {
      save(previous);
      throw error;
    });
    if (!(current.monthlyUsageUsd + SEARCH_COST_USD <= limits.maxMonthlyUsageUsd)) {
      console.log(JSON.stringify({ event: "fantastic_jobs", search: search.name, skipped: "monthly cap", used_usd: current.monthlyUsageUsd }));
      save(previous);
      return;
    }

    let run = await call<{ id: string; status: string; defaultDatasetId: string }>(
      `acts/${ACTOR}/runs?waitForFinish=60&maxTotalChargeUsd=${SEARCH_COST_USD}`,
      token,
      { ...TITLES, ...search.input, limit: JOBS_PER_SEARCH, descriptionType: "text" }
    );
    for (let i = 0; i < 5 && (run.status === "READY" || run.status === "RUNNING"); i += 1) {
      run = await call(`actor-runs/${run.id}?waitForFinish=60`, token);
    }
    if (run.status !== "SUCCEEDED") {
      throw new Error(`Fantastic.jobs run ${run.id}: ${run.status}`);
    }

    const items = await call<FantasticJob[]>(`datasets/${run.defaultDatasetId}/items?clean=true`, token);
    const fetchedAt = new Date(now).toISOString();
    const jobs = items.map((item) => normalizeFantasticJob(item, fetchedAt)).filter((job) => job !== null);
    const store = new CatalogStore(catalogDbFile);
    try {
      store.recordJobs(jobs, `fantastic-${fetchedAt}`);
      // Nothing tells us when one of these closes, unless our own crawl has seen it since.
      store.removeUnseenSince("workday", "fantastic-", new Date(now - KEEP_DAYS * DAY_MS).toISOString());
    } finally {
      store.close();
    }
    console.log(JSON.stringify({ event: "fantastic_jobs", search: search.name, received: items.length, recorded: jobs.length }));
  }
}

function readLastRuns(file: string): Record<string, string | undefined> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  return JSON.parse(raw) as Record<string, string>; // unreadable: stop rather than pay again
}

async function call<T>(path: string, token: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) {
    throw new Error(`Apify ${path.split("?")[0]}: HTTP ${response.status}`);
  }
  const answer = await response.json() as T | { data: T };
  return Array.isArray(answer) ? answer as T : (answer as { data: T }).data;
}
