import type { NormalizedNews } from './types';

const ITEM_RE = /<item\b[^>]*>([\s\S]*?)<\/item>/g;
const TAG_RE = (tag: string) =>
  new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
const CDATA_RE = /^<!\[CDATA\[([\s\S]*?)\]\]>$/;

function stripCdata(raw: string): string {
  const trimmed = raw.trim();
  const match = CDATA_RE.exec(trimmed);
  return match ? match[1]! : trimmed;
}

function extractTag(block: string, tag: string): string | null {
  const re = TAG_RE(tag);
  const m = re.exec(block);
  if (!m) return null;
  return stripCdata(m[1]!);
}

export function parseRssFeed(xml: string, source: string): NormalizedNews[] {
  const results: NormalizedNews[] = [];

  let match: RegExpExecArray | null;
  // Reset lastIndex
  ITEM_RE.lastIndex = 0;
  while ((match = ITEM_RE.exec(xml)) !== null) {
    const block = match[1]!;
    const title = extractTag(block, 'title');
    const link = extractTag(block, 'link');
    const description = extractTag(block, 'description');
    const pubDate = extractTag(block, 'pubDate');

    results.push({
      source,
      url: link ?? '',
      title: title ?? null,
      summary: description ?? null,
      related_tw_symbols: [],
      published_at: pubDate ? new Date(pubDate).toISOString() : null,
      sentiment: null,
    });
  }

  return results;
}

export async function fetchRssFeed(
  url: string,
  source: string,
): Promise<NormalizedNews[]> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`RSS fetch failed: ${res.status} ${res.statusText}`);
  }
  const xml = await res.text();
  return parseRssFeed(xml, source);
}

export interface FeedConfig {
  url: string;
  source: string;
}

export const DEFAULT_FEEDS: FeedConfig[] = [
  {
    url: 'https://www.reutersagency.com/feed/',
    source: 'reuters',
  },
  {
    url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114',
    source: 'cnbc',
  },
  {
    url: 'https://finance.yahoo.com/news/rssindex',
    source: 'yahoo-finance',
  },
];
