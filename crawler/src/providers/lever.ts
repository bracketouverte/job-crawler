import { HttpError } from "../http.js";
import { firstString, formatCompensation, joinStrings, requireList, SalaryRange } from "../normalizers.js";
import { CrawlContext, IdentifierSource, NormalizedJob, ProviderCrawler, SourceEntry } from "../types.js";

type LeverJob = {
  id?: unknown;
  text?: unknown;
  hostedUrl?: unknown;
  applyUrl?: unknown;
  categories?: {
    location?: unknown;
    allLocations?: string[];
    team?: unknown;
    commitment?: unknown;
    department?: unknown;
  };
  lists?: unknown;
  salaryRange?: SalaryRange | null;
  workplaceType?: unknown;
  createdAt?: unknown;
};

export const leverCrawler: ProviderCrawler = {
  provider: "lever",
  async crawl(source: SourceEntry, context: CrawlContext): Promise<NormalizedJob[]> {
    const { identifier } = source as IdentifierSource;
    const path = `/v0/postings/${encodeURIComponent(identifier)}?mode=json`;
    const response = await context.http.getJson(`https://api.lever.co${path}`).catch((error) => {
      if (error instanceof HttpError && error.status === 404 && !error.blocked) {
        return context.http.getJson(`https://api.eu.lever.co${path}`);
      }
      throw error;
    });
    const jobs = requireList<LeverJob>(response, "postings");
    return jobs.map((job) => normalizeLeverJob(identifier, job, context.fetchedAt()));
  }
};

export function normalizeLeverJob(sourceKey: string, job: LeverJob, fetchedAt: string): NormalizedJob {
  const id = firstString(job.id, job.hostedUrl, job.text) ?? "unknown";
  return {
    provider: "lever",
    source_key: sourceKey,
    job_id: id,
    title: firstString(job.text),
    location: joinStrings(job.categories?.allLocations, "; ") ?? firstString(job.categories?.location),
    employment_type: firstString(job.categories?.commitment),
    compensation: job.salaryRange ? formatCompensation([job.salaryRange]) : null,
    department: firstString(job.categories?.team, job.categories?.department),
    office: job.workplaceType === "unspecified" ? null : firstString(job.workplaceType),
    language: null,
    // Lever only exposes createdAt — no updatedAt field exists in their API
    updated_at: typeof job.createdAt === "number" ? new Date(job.createdAt).toISOString() : null,
    posted_at: typeof job.createdAt === "number" ? new Date(job.createdAt).toISOString() : null,
    job_url: firstString(job.hostedUrl, job.applyUrl),
    fetched_at: fetchedAt
  };
}
