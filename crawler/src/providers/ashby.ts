import { firstString, formatCompensation, joinStrings, requireList } from "../normalizers.js";
import { CrawlContext, IdentifierSource, NormalizedJob, ProviderCrawler, SourceEntry } from "../types.js";

type AshbyResponse = {
  jobs?: AshbyJob[];
};

type Component = {
  compensationType?: string;
  interval?: string | null;
  currencyCode?: string | null;
  minValue?: number | null;
  maxValue?: number | null;
};

type AshbyJob = {
  id?: unknown;
  title?: unknown;
  location?: unknown;
  secondaryLocations?: { location?: unknown }[];
  isRemote?: boolean | null;
  shouldDisplayCompensationOnJobPostings?: boolean;
  compensation?: {
    compensationTiers?: { components?: Component[] }[];
    summaryComponents?: Component[];
  };
  employmentType?: unknown;
  department?: unknown;
  team?: unknown;
  workplaceType?: unknown;
  publishedAt?: unknown;
  jobUrl?: unknown;
};

export const ashbyCrawler: ProviderCrawler = {
  provider: "ashby",
  async crawl(source: SourceEntry, context: CrawlContext): Promise<NormalizedJob[]> {
    const { identifier } = source as IdentifierSource;
    const response = await context.http.getJson<AshbyResponse>(
      `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(identifier)}?includeCompensation=true`
    );

    const jobs = requireList<AshbyJob>(response.jobs, "jobs");
    return jobs.map((job) => normalizeAshbyJob(identifier, job, context.fetchedAt()));
  }
};

export function normalizeAshbyJob(sourceKey: string, job: AshbyJob, fetchedAt: string): NormalizedJob {
  const id = firstString(job.id, job.title) ?? "unknown";
  const locations = [job.location, ...(job.secondaryLocations ?? []).map((item) => item.location)];
  const components = job.compensation?.compensationTiers?.flatMap((tier) => tier.components ?? []) ?? [];
  const salaries = (components.length ? components : job.compensation?.summaryComponents ?? [])
    .filter((item) => item.compensationType === "Salary")
    .map((item) => ({ currency: item.currencyCode, min: item.minValue, max: item.maxValue, interval: item.interval }));
  return {
    provider: "ashby",
    source_key: sourceKey,
    job_id: id,
    title: firstString(job.title),
    location: joinStrings([...new Set(locations)], "; "),
    employment_type: firstString(job.employmentType),
    compensation: job.shouldDisplayCompensationOnJobPostings === false ? null : formatCompensation(salaries),
    department: firstString(job.department, job.team),
    office: firstString(job.workplaceType) ?? (job.isRemote === true ? "Remote" : null),
    language: null,
    updated_at: firstString(job.publishedAt),
    posted_at: firstString(job.publishedAt),
    job_url: firstString(job.jobUrl) ?? `https://jobs.ashbyhq.com/${sourceKey}/${id}`,
    fetched_at: fetchedAt
  };
}
