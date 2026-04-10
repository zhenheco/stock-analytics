import type { Browser } from 'playwright';
import type { NormalizedPost } from './types.js';

export async function scrapeCMoney(browser: Browser): Promise<NormalizedPost[]> {
  const ctx = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    locale: 'zh-TW',
  });
  const page = await ctx.newPage();
  const collected: NormalizedPost[] = [];

  try {
    await page.goto('https://www.cmoney.tw/follow/channel/forumarticleboard', {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    await page.waitForTimeout(2000);

    const items = await page.$$eval('a[href*="/follow/article/"]', (links) =>
      links.slice(0, 30).map((a) => {
        const el = a as HTMLAnchorElement;
        const text = el.textContent?.trim() ?? '';
        return { url: el.href, text: text.slice(0, 1000) };
      }),
    );

    for (const it of items) {
      if (!it.url) continue;
      collected.push({
        source: 'cmoney',
        url: it.url,
        title: it.text.slice(0, 100),
        content: it.text,
        mentioned_symbols: extractSymbols(it.text),
        posted_at: null,
        sentiment: null,
      });
    }
  } catch (err) {
    console.error('[cmoney] scrape failed:', err);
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
