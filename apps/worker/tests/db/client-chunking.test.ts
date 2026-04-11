import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { insertPriceRows, insertRawNews, insertRawPosts } from '../../src/db/client';
import type { NormalizedNews, NormalizedPost, NormalizedPriceRow } from '../../src/ingest/types';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM raw_posts');
  await env.DB.exec('DELETE FROM raw_news');
  await env.DB.exec('DELETE FROM price_daily');
});

describe('D1 client chunking', () => {
  it('insertRawPosts writes 250 posts successfully', async () => {
    const posts: NormalizedPost[] = Array.from({ length: 250 }, (_, i) => ({
      source: 'ptt',
      url: `https://ptt.cc/bbs/Stock/M.${i}.html`,
      title: `Post ${i}`,
      content: `Content ${i}`,
      mentioned_symbols: ['2330'],
      posted_at: `2026-04-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z`,
      sentiment: 0.1,
    }));

    const count = await insertRawPosts(env.DB, posts);
    expect(count).toBe(250);

    const total = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM raw_posts')
      .first<{ cnt: number }>();
    expect(total?.cnt).toBe(250);
  });

  it('insertRawNews writes 250 news rows successfully', async () => {
    const news: NormalizedNews[] = Array.from({ length: 250 }, (_, i) => ({
      source: 'cnyes',
      url: `https://cnyes.com/article/${i}`,
      title: `News ${i}`,
      summary: `Summary ${i}`,
      related_tw_symbols: ['2330'],
      published_at: `2026-04-${String((i % 28) + 1).padStart(2, '0')}T08:00:00Z`,
      sentiment: 0.2,
    }));

    const count = await insertRawNews(env.DB, news);
    expect(count).toBe(250);

    const total = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM raw_news')
      .first<{ cnt: number }>();
    expect(total?.cnt).toBe(250);
  });

  it('insertPriceRows writes 250 price rows successfully', async () => {
    const rows: NormalizedPriceRow[] = Array.from({ length: 250 }, (_, i) => ({
      symbol: `T${String(i).padStart(4, '0')}`,
      date: '2026-04-10',
      open: 100 + i,
      high: 101 + i,
      low: 99 + i,
      close: 100 + i,
      volume: 1000 + i,
      foreign_buy: i,
      trust_buy: i,
      dealer_buy: -i,
      margin_balance: 5000 + i,
      short_balance: 100 + i,
    }));

    const count = await insertPriceRows(env.DB, rows);
    expect(count).toBe(250);

    const total = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM price_daily')
      .first<{ cnt: number }>();
    expect(total?.cnt).toBe(250);
  });
});
