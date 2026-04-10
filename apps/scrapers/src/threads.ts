import type { Browser } from 'playwright';
import type { NormalizedPost } from './types.js';

const SEARCH_KEYWORDS = ['台股', '台積電', '0050', '航海王'];

export async function scrapeThreads(browser: Browser): Promise<NormalizedPost[]> {
  const ctx = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    locale: 'zh-TW',
  });
  const page = await ctx.newPage();
  const collected: NormalizedPost[] = [];

  for (const kw of SEARCH_KEYWORDS) {
    const url = `https://www.threads.net/search?q=${encodeURIComponent(kw)}&serp_type=default`;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(2000);
      const items = await page.$$eval('article', (els) =>
        els.slice(0, 20).map((el) => {
          const link = el.querySelector('a[href*="/post/"]') as HTMLAnchorElement | null;
          const text = el.textContent?.trim() ?? '';
          return { url: link?.href ?? '', text: text.slice(0, 1000) };
        }),
      );
      for (const it of items) {
        if (!it.url) continue;
        collected.push({
          source: 'threads',
          url: it.url,
          title: it.text.slice(0, 100),
          content: it.text,
          mentioned_symbols: extractSymbols(it.text),
          posted_at: null,
          sentiment: null,
        });
      }
    } catch (err) {
      console.error(`[threads] keyword "${kw}" failed:`, err);
    }
  }
  await ctx.close();
  return dedupeByUrl(collected);
}

function extractSymbols(text: string): string[] {
  const re = /\b([1-9]\d{3})\b/g;
  return Array.from(new Set(Array.from(text.matchAll(re), (m) => m[1]!)));
}

function dedupeByUrl(posts: NormalizedPost[]): NormalizedPost[] {
  const seen = new Set<string>();
  return posts.filter((p) => {
    if (seen.has(p.url)) return false;
    seen.add(p.url);
    return true;
  });
}
