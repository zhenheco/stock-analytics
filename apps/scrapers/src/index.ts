import { chromium } from 'playwright';
import { scrapeThreads } from './threads.js';
import { scrapeDcard } from './dcard.js';
import { scrapeCMoney } from './cmoney.js';
import { postToIngest } from './webhook-client.js';
import type { NormalizedPost } from './types.js';

async function main(): Promise<void> {
  const url = process.env['INGEST_WEBHOOK_URL'];
  const secret = process.env['INGEST_WEBHOOK_TOKEN'];
  if (!url || !secret) {
    console.error('missing INGEST_WEBHOOK_URL or INGEST_WEBHOOK_TOKEN');
    process.exit(1);
  }

  const browser = await chromium.launch({ headless: true });
  const all: NormalizedPost[] = [];

  try {
    const [threads, dcard, cmoney] = await Promise.allSettled([
      scrapeThreads(browser),
      scrapeDcard(browser),
      scrapeCMoney(browser),
    ]);
    if (threads.status === 'fulfilled') all.push(...threads.value);
    else console.error('threads failed:', threads.reason);
    if (dcard.status === 'fulfilled') all.push(...dcard.value);
    else console.error('dcard failed:', dcard.reason);
    if (cmoney.status === 'fulfilled') all.push(...cmoney.value);
    else console.error('cmoney failed:', cmoney.reason);
  } finally {
    await browser.close();
  }

  console.log(`scraped ${all.length} posts; posting to ingest...`);
  if (all.length === 0) {
    console.log('no posts; exiting cleanly');
    return;
  }
  const result = await postToIngest(url, secret, { posts: all });
  console.log('ingest result:', result);
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
