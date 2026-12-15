import { XMLParser } from "fast-xml-parser";
import { firstString, joinStrings } from "../normalizers.js";
import { CrawlContext, IdentifierSource, NormalizedJob, ProviderCrawler, SourceEntry } from "../types.js";

type RssDocument = {
  rss?: {
    channel?: {
      item?: RssItem | RssItem[];
    };
  };
};

type RssPlace = {
  "tt:name"?: unknown;
  "tt:city"?: unknown;
  "tt:country"?: unknown;
};

type RssItem = {
  title?: unknown;
  link?: unknown;
  guid?: unknown;
  pubDate?: unknown;
  category?: unknown;
  description?: unknown;
  remoteStatus?: unknown;
  "tt:locations"?: { "tt:location"?: RssPlace | RssPlace[] };
  "tt:department"?: unknown;
  "teamtailor:department"?: unknown;
  "teamtailor:location"?: unknown;
};

const parser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: false,
  processEntities: false,
  parseTagValue: false,
  trimValues: true
});

export const teamtailorCrawler: ProviderCrawler = {
  provider: "teamtailor",
  async crawl(source: SourceEntry, context: CrawlContext): Promise<NormalizedJob[]> {
    const { identifier } = source as IdentifierSource;
    const xml = await context.http.getText(`https://${identifier}.teamtailor.com/jobs.rss`);
    const document = parser.parse(xml) as RssDocument;
    if (document.rss?.channel === undefined || !/<\/rss>\s*$/.test(xml)) {
      throw new Error("Unexpected answer: not a complete RSS feed");
    }
    const items = normalizeArray(document.rss?.channel?.item);
    return items.map((item) => normalizeTeamtailorJob(identifier, item, context.fetchedAt()));
  }
};

export function normalizeTeamtailorJob(sourceKey: string, item: RssItem, fetchedAt: string): NormalizedJob {
  const link = firstString(item.link);
  const id = firstString(item.guid, link, item.title) ?? "unknown";
  return {
    provider: "teamtailor",
    source_key: sourceKey,
    job_id: id,
    title: decodeXml(firstString(item.title)),
    location: decodeXml(formatLocation(item)),
    employment_type: null,
    compensation: null,
    department: decodeXml(firstString(item["tt:department"], item["teamtailor:department"], joinStrings(item.category))),
    office: workMode(item),
    language: null,
    updated_at: parseDate(firstString(item.pubDate)),
    posted_at: parseDate(firstString(item.pubDate)),
    job_url: link,
    fetched_at: fetchedAt
  };
}

const xmlEntities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(value: string | null): string | null {
  if (value === null) return null;
  return value.replace(/&(amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);/g, (match, entity: string) => {
    if (entity[0] !== "#") return xmlEntities[entity]!;
    const code = entity[1] === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    if (code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff)
      || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff)) {
      return String.fromCodePoint(code);
    }
    return match;
  });
}

function normalizeArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function formatLocation(item: RssItem): string | null {
  const places = normalizeArray(item["tt:locations"]?.["tt:location"]).map(formatPlace);
  return joinStrings([...new Set(places)], "; ") ?? firstString(item["teamtailor:location"]);
}

function workMode(item: RssItem): string | null {
  const status = firstString(item.remoteStatus);
  return status === "fully" ? "Remote" : status === "hybrid" ? "Hybrid" : null;
}

function formatPlace(place: RssPlace): string | null {
  const parts = new Set([firstString(place["tt:city"]), firstString(place["tt:country"])]);
  return joinStrings([...parts]) ?? firstString(place["tt:name"]);
}

function parseDate(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}
