import { firstString, joinStrings, requireList } from "../normalizers.js";
import { CrawlContext, IdentifierSource, NormalizedJob, ProviderCrawler, SourceEntry } from "../types.js";

type BambooResponse = {
  result?: BambooJob[];
};

type BambooJob = {
  id?: unknown;
  jobOpeningName?: unknown;
  title?: unknown;
  location?: unknown;
  atsLocation?: unknown;
  isRemote?: unknown;
  locationType?: unknown;
  departmentLabel?: unknown;
  employmentStatus?: unknown;
  datePosted?: unknown;
};

export const bamboohrCrawler: ProviderCrawler = {
  provider: "bamboohr",
  async crawl(source: SourceEntry, context: CrawlContext): Promise<NormalizedJob[]> {
    const { identifier } = source as IdentifierSource;
    const url = `https://${identifier}.bamboohr.com/careers/list`;
    const response = await context.http.getJson<BambooResponse | BambooJob[]>(url, {
      headers: { Accept: "application/json" }
    });
    const jobs = requireList<BambooJob>(Array.isArray(response) ? response : response.result, "result");
    return jobs.map((job) => normalizeBambooJob(identifier, job, context.fetchedAt()));
  }
};

function placeFromLocation(location: unknown): string | null {
  if (typeof location === "string") {
    return firstString(location);
  }
  if (location && typeof location === "object") {
    const value = location as { city?: unknown; state?: unknown };
    return joinStrings([firstString(value.city), firstString(value.state)]);
  }
  return null;
}

function placeFromAtsLocation(atsLocation: unknown): string | null {
  if (!atsLocation || typeof atsLocation !== "object") {
    return null;
  }
  const value = atsLocation as { city?: unknown; state?: unknown; province?: unknown; country?: unknown };
  return joinStrings([
    firstString(value.city),
    firstString(value.state),
    firstString(value.province),
    firstString(value.country)
  ]);
}

function formatLocation(job: BambooJob): string | null {
  const place = placeFromLocation(job.location) ?? placeFromAtsLocation(job.atsLocation);
  const type = firstString(job.locationType); // 0 on site, 1 remote, 2 hybrid
  const mode = type === "1" || job.isRemote === true ? "Remote" : type === "2" ? "Hybrid" : null;
  return joinStrings([mode, place], " - ");
}

export function normalizeBambooJob(sourceKey: string, job: BambooJob, fetchedAt: string): NormalizedJob {
  const id = firstString(job.id, job.jobOpeningName, job.title) ?? "unknown";
  return {
    provider: "bamboohr",
    source_key: sourceKey,
    job_id: id,
    title: firstString(job.jobOpeningName, job.title),
    location: formatLocation(job),
    employment_type: firstString(job.employmentStatus),
    compensation: null,
    department: firstString(job.departmentLabel),
    office: null,
    language: null,
    updated_at: firstString(job.datePosted),
    posted_at: firstString(job.datePosted),
    job_url: `https://${sourceKey}.bamboohr.com/careers/${id}/detail`,
    fetched_at: fetchedAt
  };
}
