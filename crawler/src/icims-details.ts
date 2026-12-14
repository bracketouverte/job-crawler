import Database from "better-sqlite3";
import { TITLES } from "./fantastic-jobs.js";
import { resolveCoords } from "./geo.js";
import { createHttpClient, HttpError } from "./http.js";
import { asString, canonicalizeEmploymentType } from "./normalizers.js";

const countries = new Intl.DisplayNames(["en"], { type: "region" });
type Place = { address?: { addressLocality?: string; addressRegion?: string; addressCountry?: string } };
type Posting = {
  "@type": string;
  jobLocation?: Place | Place[];
  jobLocationType?: string;
  employmentType?: string;
  baseSalary?: { currency?: string; minValue?: number; maxValue?: number };
  datePosted?: string;
};

function available(value: unknown): string | null {
  const text = asString(value);
  return text?.toUpperCase() === "UNAVAILABLE" ? null : text;
}

export function parseIcimsDetails(html: string) {
  for (const match of html.matchAll(/<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let job: Posting;
    try {
      job = JSON.parse(match[1]!);
    } catch {
      continue;
    }
    if (job?.["@type"] !== "JobPosting") continue;

    const places = Array.isArray(job.jobLocation) ? job.jobLocation : [job.jobLocation];
    const addresses = places.map((place) => {
      const address = place?.address;
      return {
        city: available(address?.addressLocality),
        state: available(address?.addressRegion),
        code: available(address?.addressCountry),
      };
    });
    // The matcher's foreign location filter needs country names.
    const location = addresses.map(({ city, state, code }) => {
      const country = code && /^[a-z]{2}$/i.test(code) ? countries.of(code) : code;
      return [city, state, country].filter(Boolean).join(", ");
    }).filter(Boolean).join("; ") || null;

    const salary = job.baseSalary;
    const employment = available(job.employmentType);
    // Real dates are midnights in some time zone. Without one, iCIMS gives this very instant, two years ago.
    const posted = Date.parse(job.datePosted ?? "");
    const isDate = posted % (15 * 60_000) === 0;
    // resolveCoords recognises "Seattle WA" but drops commas before splitting a longer address.
    const first = addresses.find(({ city }) => city);
    const coords = resolveCoords(first?.code === "US" && first.state ? `${first.city} ${first.state}` : first?.city);
    return {
      location,
      office: job.jobLocationType === "TELECOMMUTE" ? "Remote" : null,
      employment_type: employment,
      employment_type_canonical: canonicalizeEmploymentType(employment),
      compensation: salary?.minValue && salary.maxValue
        ? `${available(salary.currency) ?? "USD"} ${salary.minValue} - ${salary.maxValue} per year` : null,
      posted_at: isDate ? new Date(posted).toISOString() : null,
      ...coords ?? { lat: null, lon: null },
    };
  }
  return null;
}

export async function enrichIcimsJobs(catalogDbFile: string): Promise<void> {
  const db = new Database(catalogDbFile, { fileMustExist: true });
  try {
    const { titleSearch, titleExclusionSearch } = TITLES;
    const jobs = db.prepare(`
      SELECT source_key, job_id, job_url FROM catalog_jobs
      WHERE provider = 'icims' AND TRIM(COALESCE(location, '')) = '' AND job_url <> ''
        AND (${titleSearch.map(() => "title LIKE ?").join(" OR ")})
        AND NOT (${titleExclusionSearch.map(() => "title LIKE ?").join(" OR ")})
      ORDER BY first_seen_at DESC LIMIT 300
    `).all([...titleSearch, ...titleExclusionSearch].map((term) => `%${term}%`)) as Array<{ source_key: string; job_id: string; job_url: string }>;
    const update = db.prepare(`
      UPDATE catalog_jobs SET location = @location, office = COALESCE(@office, office),
        employment_type = COALESCE(@employment_type, employment_type),
        employment_type_canonical = COALESCE(@employment_type_canonical, employment_type_canonical),
        compensation = COALESCE(compensation, @compensation),
        posted_at = COALESCE(@posted_at, posted_at), updated_at = COALESCE(@posted_at, updated_at),
        lat = @lat, lon = @lon
      WHERE provider = 'icims' AND source_key = @source_key AND job_id = @job_id
        AND TRIM(COALESCE(location, '')) = ''
    `);
    const http = createHttpClient({ timeoutMs: 15000, retries: 0, jitterMs: [250, 500] });
    let refusals = 0;
    for (const job of jobs) {
      try {
        const html = await http.getText(`${job.job_url}?in_iframe=1`);
        refusals = 0;
        const details = parseIcimsDetails(html);
        if (!details) throw new Error("No JobPosting");
        update.run({ ...job, ...details });
      } catch (err) {
        console.error(`[icims-details] ${job.job_url}: ${err instanceof Error ? err.message : String(err)}`);
        refusals = err instanceof HttpError && (err.status === 403 || err.status === 429) ? refusals + 1 : 0;
        if (refusals >= 3) break;
      }
    }
  } finally {
    db.close();
  }
}
