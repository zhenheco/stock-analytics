import type { NormalizedPost } from './types';

const PTT_BASE = 'https://www.ptt.cc';
const PTT_STOCK_INDEX = `${PTT_BASE}/bbs/Stock/index.html`;

const ENT_RE = /<div class="r-ent">([\s\S]*?)<\/div>\s*<\/div>/g;
const TITLE_LINK_RE =
  /<div class="title">\s*<a href="([^"]+)">([^<]+)<\/a>/;
const SYMBOL_RE = /\b([1-9]\d{3})\b/g;

export function extractMentionedSymbols(text: string): string[] {
  const symbols = new Set<string>();
  let match: RegExpExecArray | null;
  SYMBOL_RE.lastIndex = 0;
  while ((match = SYMBOL_RE.exec(text)) !== null) {
    symbols.add(match[1]!);
  }
  return Array.from(symbols);
}

export function parsePttIndex(html: string): NormalizedPost[] {
  const results: NormalizedPost[] = [];

  let entMatch: RegExpExecArray | null;
  ENT_RE.lastIndex = 0;
  while ((entMatch = ENT_RE.exec(html)) !== null) {
    const block = entMatch[1]!;
    const linkMatch = TITLE_LINK_RE.exec(block);
    if (!linkMatch) {
      // Deleted post or no link — skip
      continue;
    }

    const href = linkMatch[1]!;
    const title = linkMatch[2]!.trim();
    const url = `${PTT_BASE}${href}`;
    const mentionedSymbols = extractMentionedSymbols(title);

    results.push({
      source: 'ptt',
      url,
      title,
      content: null,
      mentioned_symbols: mentionedSymbols,
      posted_at: null,
      sentiment: null,
    });
  }

  return results;
}

export async function fetchPttStockIndex(): Promise<NormalizedPost[]> {
  const res = await fetch(PTT_STOCK_INDEX, {
    headers: {
      cookie: 'over18=1',
    },
  });

  if (!res.ok) {
    throw new Error(`PTT fetch failed: ${res.status} ${res.statusText}`);
  }

  const html = await res.text();
  return parsePttIndex(html);
}
