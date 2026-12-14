import { createWriteStream } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import Database from "better-sqlite3";
import { NormalizedJob, Provider } from "./types.js";
import { classifyTier, canonicalizeEmploymentType } from "./normalizers.js";
import { resolveCoords } from "./geo.js";

type CatalogRow = {
  provider: string;
  source_key: string;
  job_id: string;
  title: string | null;
  location: string | null;
  employment_type: string | null;
  compensation: string | null;
  department: string | null;
  office: string | null;
  language: string | null;
  updated_at: string | null;
  posted_at: string | null;
  job_url: string | null;
  fetched_at: string;
  first_seen_at: string;
  last_seen_at: string;
  seen_run_id: string;
};

type CatalogExportRow = Omit<CatalogRow, "seen_run_id">;

export class CatalogStore {
  private readonly db: ReturnType<typeof Database>;
  private readonly upsertOne: ReturnType<ReturnType<typeof Database>["prepare"]>;
  private readonly insertMany: (rows: NormalizedJob[], runId: string) => void;
  private readonly deleteMissingStatement: Database.Statement<[string, string, string]>;
  private readonly selectAllStatement: ReturnType<ReturnType<typeof Database>["prepare"]>;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma("busy_timeout = 30000");
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS catalog_jobs (
        provider TEXT NOT NULL,
        source_key TEXT NOT NULL,
        job_id TEXT NOT NULL,
        title TEXT,
        location TEXT,
        employment_type TEXT,
        compensation TEXT,
        department TEXT,
        office TEXT,
        language TEXT,
        updated_at TEXT,
        posted_at TEXT,
        job_url TEXT,
        fetched_at TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        seen_run_id TEXT NOT NULL,
        raw_json TEXT NOT NULL DEFAULT 'null',
        PRIMARY KEY (provider, source_key, job_id)
      );
      CREATE INDEX IF NOT EXISTS catalog_jobs_seen_run_id_idx ON catalog_jobs(seen_run_id);
      CREATE INDEX IF NOT EXISTS catalog_jobs_last_seen_at_idx ON catalog_jobs(last_seen_at);
      DROP INDEX IF EXISTS catalog_jobs_title_lower_idx;
      DROP INDEX IF EXISTS catalog_jobs_location_lower_idx;
    `);
    this.ensureColumn("catalog_jobs", "posted_at", "TEXT");
    this.ensureColumn("catalog_jobs", "skill_tier", "TEXT");
    this.ensureColumn("catalog_jobs", "employment_type_canonical", "TEXT");
    this.ensureColumn("catalog_jobs", "lat", "REAL");
    this.ensureColumn("catalog_jobs", "lon", "REAL");
    this.ensureColumn("catalog_jobs", "parsed_jd", "TEXT");

    this.upsertOne = this.db.prepare(`
      INSERT INTO catalog_jobs (
        provider,
        source_key,
        job_id,
        title,
        location,
        employment_type,
        compensation,
        department,
        office,
        language,
        updated_at,
        posted_at,
        job_url,
        fetched_at,
        first_seen_at,
        last_seen_at,
        seen_run_id,
        raw_json,
        skill_tier,
        employment_type_canonical,
        lat,
        lon,
        parsed_jd
      ) VALUES (
        @provider,
        @source_key,
        @job_id,
        @title,
        @location,
        @employment_type,
        @compensation,
        @department,
        @office,
        @language,
        @updated_at,
        @posted_at,
        @job_url,
        @fetched_at,
        @first_seen_at,
        @last_seen_at,
        @seen_run_id,
        @raw_json,
        @skill_tier,
        @employment_type_canonical,
        @lat,
        @lon,
        @parsed_jd
      )
      ON CONFLICT(provider, source_key, job_id) DO UPDATE SET
        title = excluded.title,
        -- Workday's own list says "3 Locations" and never the work mode: keep what another source told us.
        -- The iCIMS sitemap only supplies links. Keep details read from the ad.
        location = CASE WHEN excluded.provider = 'icims' THEN COALESCE(excluded.location, location)
          WHEN excluded.provider = 'workday' AND excluded.location GLOB '[0-9]* Locations'
          THEN COALESCE(location, excluded.location) ELSE excluded.location END,
        employment_type = CASE WHEN excluded.provider = 'icims' THEN COALESCE(excluded.employment_type, employment_type) ELSE excluded.employment_type END,
        compensation = CASE WHEN excluded.provider = 'icims' THEN COALESCE(excluded.compensation, compensation) ELSE excluded.compensation END,
        department = excluded.department,
        office = CASE WHEN excluded.provider IN ('workday', 'icims') THEN COALESCE(excluded.office, office) ELSE excluded.office END,
        language = excluded.language,
        updated_at = CASE WHEN excluded.provider = 'icims' THEN COALESCE(excluded.updated_at, updated_at) ELSE excluded.updated_at END,
        posted_at = CASE WHEN excluded.provider = 'icims' THEN COALESCE(excluded.posted_at, posted_at) ELSE excluded.posted_at END,
        job_url = excluded.job_url,
        fetched_at = excluded.fetched_at,
        last_seen_at = excluded.last_seen_at,
        seen_run_id = excluded.seen_run_id,
        skill_tier = excluded.skill_tier,
        employment_type_canonical = CASE WHEN excluded.provider = 'icims' THEN COALESCE(excluded.employment_type_canonical, employment_type_canonical) ELSE excluded.employment_type_canonical END,
        lat = CASE WHEN excluded.provider = 'icims' THEN COALESCE(excluded.lat, lat) ELSE excluded.lat END,
        lon = CASE WHEN excluded.provider = 'icims' THEN COALESCE(excluded.lon, lon) ELSE excluded.lon END,
        -- The viewer's own reading of the whole ad holds more than ours.
        parsed_jd = CASE WHEN parsed_jd LIKE '%"full_text":"%' THEN parsed_jd ELSE COALESCE(excluded.parsed_jd, parsed_jd) END
    `);
    this.insertMany = this.db.transaction((rows: NormalizedJob[], runId: string) => {
      const now = new Date().toISOString();
      for (const job of rows) {
        this.upsertOne.run({
          provider: job.provider,
          source_key: job.source_key,
          job_id: job.job_id,
          title: job.title,
          location: job.location,
          employment_type: job.employment_type,
          compensation: job.compensation,
          department: job.department,
          office: job.office,
          language: job.language,
          updated_at: job.updated_at,
          posted_at: job.posted_at,
          job_url: job.job_url,
          fetched_at: job.fetched_at,
          first_seen_at: job.posted_at ?? job.fetched_at ?? now,
          last_seen_at: job.fetched_at ?? now,
          seen_run_id: runId,
          raw_json: "null",
          skill_tier: job.skill_tier ?? classifyTier(job.title),
          employment_type_canonical: canonicalizeEmploymentType(job.employment_type),
          ...resolveCoords(job.location) ?? { lat: null, lon: null },
          parsed_jd: job.parsed_jd ? JSON.stringify(job.parsed_jd) : null,
        });
      }
    });
    this.deleteMissingStatement = this.db.prepare(
      `DELETE FROM catalog_jobs WHERE provider = ? AND source_key = ? AND seen_run_id <> ?`
    );
    this.selectAllStatement = this.db.prepare(`
      SELECT
        provider,
        source_key,
        job_id,
        title,
        location,
        employment_type,
        compensation,
        department,
        office,
        language,
        updated_at,
        posted_at,
        job_url,
        fetched_at,
        first_seen_at,
        last_seen_at
      FROM catalog_jobs
      ORDER BY provider, source_key, job_id
    `);
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (rows.some((row) => row.name === column)) {
      return;
    }
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  recordJobs(jobs: NormalizedJob[], runId: string): void {
    this.insertMany(jobs, runId);
  }

  /**
   * Remove the jobs a source no longer lists. Call it only once the source has answered: a source that
   * refused or timed out says nothing about its jobs.
   */
  removeMissingJobs(provider: Provider, sourceKey: string, runId: string): void {
    this.deleteMissingStatement.run(provider, sourceKey, runId);
  }

  /** Remove the jobs last recorded by runs with this prefix, and not since that date. */
  removeUnseenSince(provider: Provider, runIdPrefix: string, before: string): void {
    this.db.prepare(
      `DELETE FROM catalog_jobs WHERE provider = ? AND seen_run_id GLOB ? || '*' AND last_seen_at < ?`
    ).run(provider, runIdPrefix, before);
  }

  async exportJsonl(filePath: string): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.tmp`;

    const rows = this.selectAllStatement.iterate([]) as Iterable<CatalogExportRow>;
    const lines = Readable.from(
      (function* () {
        for (const row of rows) {
          yield `${JSON.stringify(row)}\n`;
        }
      })(),
      { encoding: "utf8" }
    );

    await pipeline(lines, createWriteStream(tempPath));
    await rename(tempPath, filePath);
  }

  close(): void {
    this.db.close();
  }
}
