export type Page<T> = { items: T[]; total?: number };

export type PageReader<T> = {
  fetchPage: (offset: number) => Promise<Page<T>>;
  id: (item: T) => string;
  pageSize: number;
  maxItems?: number;
  /** Total at which the site stops counting: there may be more. */
  totalCap?: number;
  /** Called when the list is known, or suspected, to be partial. */
  markIncomplete: (reason: string) => void;
};

const maxPages = 1000;

/**
 * Read a whole list page by page. A failure on the first page is thrown; later ones keep what was read.
 * Only the first page's total counts: many Workday sites answer 0 on the next ones.
 */
export async function readAllPages<T>(reader: PageReader<T>): Promise<T[]> {
  const { pageSize, maxItems, totalCap, markIncomplete } = reader;
  const found = new Map<string, T>();
  let total: number | undefined;
  let offset = 0;

  for (let page = 0; ; page += 1) {
    if (page === maxPages) {
      markIncomplete("page limit reached");
      break;
    }

    let current: Page<T>;
    try {
      current = await reader.fetchPage(offset);
    } catch (error) {
      if (page === 0) throw error;
      markIncomplete(`offset ${offset}: ${error instanceof Error ? error.message : String(error)}`);
      break;
    }

    const { items } = current;
    // A total below what the page holds cannot be trusted
    if (page === 0 && current.total !== undefined && current.total >= items.length) {
      total = current.total;
    }
    const before = found.size;
    for (const item of items) {
      found.set(reader.id(item), item);
    }
    offset += items.length;

    if (items.length > 0 && found.size === before) {
      markIncomplete(`same jobs again at offset ${offset - items.length}`);
      break;
    }

    const maybeMore = totalCap !== undefined && total === totalCap && items.length === pageSize;
    const ended = items.length === 0 || (total === undefined ? items.length < pageSize : offset >= total && !maybeMore);
    if (ended) {
      if (total !== undefined && (found.size < total || (total === totalCap && offset === total))) {
        markIncomplete(`${found.size} jobs read, ${total} announced`);
      }
      break;
    }
    if (maxItems !== undefined && found.size >= maxItems) {
      markIncomplete("job limit reached");
      break;
    }
  }

  const all = [...found.values()];
  if (maxItems === undefined || all.length <= maxItems) {
    return all;
  }
  markIncomplete("job limit reached");
  return all.slice(0, maxItems);
}
