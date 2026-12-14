import { firstString, formatCompensation, joinStrings, requireList } from "../normalizers.js";
import { CrawlContext, IdentifierSource, NormalizedJob, ProviderCrawler, SourceEntry } from "../types.js";

type GreenhouseResponse = {
  jobs?: GreenhouseJob[];
};

type Named = {
  name?: unknown;
};

type GreenhouseJob = {
  id?: unknown;
  internal_job_id?: unknown;
  title?: unknown;
  updated_at?: unknown;
  first_published?: unknown;
  pay_input_ranges?: { min_cents?: number | null; max_cents?: number | null; currency_type?: string; title?: string }[];
  location?: Named;
  absolute_url?: unknown;
  language?: unknown;
  departments?: Named[];
  offices?: Named[];
  metadata?: unknown;
  content?: unknown;
};

export const greenhouseCrawler: ProviderCrawler = {
  provider: "greenhouse",
  async crawl(source: SourceEntry, context: CrawlContext): Promise<NormalizedJob[]> {
    const { identifier } = source as IdentifierSource;
    const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(identifier)}/jobs?content=true&pay_transparency=true`;
    const response = await context.http.getJson<GreenhouseResponse>(url);
    return requireList<GreenhouseJob>(response.jobs, "jobs").map((job) => normalizeGreenhouseJob(identifier, job, context.fetchedAt()));
  }
};

export function normalizeGreenhouseJob(sourceKey: string, job: GreenhouseJob, fetchedAt: string): NormalizedJob {
  const id = firstString(job.id, job.internal_job_id, job.title) ?? "unknown";
  return {
    provider: "greenhouse",
    source_key: sourceKey,
    job_id: id,
    title: firstString(job.title),
    location: firstString(job.location?.name),
    employment_type: null,
    compensation: extractCompensation(job),
    department: joinStrings(job.departments?.map((item) => item.name)),
    office: joinStrings(job.offices?.map((item) => item.name)),
    language: firstString(job.language),
    updated_at: firstString(job.updated_at),
    posted_at: firstString(job.first_published),
    job_url: firstString(job.absolute_url),
    fetched_at: fetchedAt
  };
}

function extractCompensation(job: GreenhouseJob): string | null {
  const metadata = Array.isArray(job.metadata) ? job.metadata : [];
  const entries = metadata.filter((entry) => /salary|compensation/i.test(entry?.name));
  const interval = entries.find((entry) => typeof entry.value === "string" && /type/i.test(entry.name))?.value;
  const ranges = (job.pay_input_ranges ?? []).map((range) => ({
    currency: range.currency_type,
    min: range.min_cents == null ? null : range.min_cents / 100,
    max: range.max_cents == null ? null : range.max_cents / 100,
    interval: joinStrings([range.title, interval], " ")
  }));
  return formatCompensation(ranges) ?? formatCompensation(entries.map(({ name, value }) => ({
    currency: value?.unit,
    min: Number(firstString(value?.min_value) ?? NaN),
    max: Number(firstString(value?.max_value) ?? NaN),
    interval: joinStrings([name, interval], " ")
  }))) ?? firstString(entries.find((entry) => typeof entry.value === "string" && /\d/.test(entry.value))?.value);
}
