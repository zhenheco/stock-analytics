import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { insertRawPosts, insertRawNews, insertPriceRows } from '../../src/db/client';
import type { NormalizedPost, NormalizedNews, NormalizedPriceRow } from '../../src/ingest/types';

describe('insertRawPosts', () => {
  beforeEach(async () => {
    await env.DB.exec('DELETE FROM raw_posts');
  });

  it('inserts new posts and returns count', async () => {
    const posts: NormalizedPost[] = [
      {
        source: 'ptt',
        url: 'https://ptt.cc/bbs/Stock/M.111.html',
        title: '台積電好棒',
        content: '看好 2330',
        mentioned_symbols: ['2330'],
        posted_at: '2026-04-10T10:00:00Z',
        sentiment: 0.8,
      },
      {
        source: 'dcard',
        url: 'https://dcard.tw/p/12345',
        title: '聯發科討論',
        content: '買進 2454',
        mentioned_symbols: ['2454'],
        posted_at: '2026-04-10T11:00:00Z',
        sentiment: 0.5,
      },
    ];

    const count = await insertRawPosts(env.DB, posts);
    expect(count).toBe(2);

    // Verify data in DB
    const rows = await env.DB.prepare('SELECT * FROM raw_posts ORDER BY id').all();
    expect(rows.results.length).toBe(2);
    expect(rows.results[0]!.source).toBe('ptt');
    expect(rows.results[0]!.url).toBe('https://ptt.cc/bbs/Stock/M.111.html');
    expect(JSON.parse(rows.results[0]!.mentioned_symbols as string)).toEqual(['2330']);
  });

  it('skips duplicates via INSERT OR IGNORE (same source+url)', async () => {
    const post: NormalizedPost = {
      source: 'ptt',
      url: 'https://ptt.cc/bbs/Stock/M.111.html',
      title: '台積電好棒',
      content: '看好 2330',
      mentioned_symbols: ['2330'],
      posted_at: '2026-04-10T10:00:00Z',
      sentiment: 0.8,
    };

    const count1 = await insertRawPosts(env.DB, [post]);
    expect(count1).toBe(1);

    // Insert same post again — should be ignored
    const count2 = await insertRawPosts(env.DB, [post]);
    expect(count2).toBe(0);

    const rows = await env.DB.prepare('SELECT * FROM raw_posts').all();
    expect(rows.results.length).toBe(1);
  });

  it('returns 0 for empty array', async () => {
    const count = await insertRawPosts(env.DB, []);
    expect(count).toBe(0);
  });
});

describe('insertRawNews', () => {
  beforeEach(async () => {
    await env.DB.exec('DELETE FROM raw_news');
  });

  it('inserts news rows and returns count', async () => {
    const news: NormalizedNews[] = [
      {
        source: 'cnyes',
        url: 'https://cnyes.com/article/1',
        title: '台股漲勢',
        summary: '今日台股上漲',
        related_tw_symbols: ['2330', '2317'],
        published_at: '2026-04-10T08:00:00Z',
        sentiment: 0.6,
      },
    ];

    const count = await insertRawNews(env.DB, news);
    expect(count).toBe(1);

    const rows = await env.DB.prepare('SELECT * FROM raw_news').all();
    expect(rows.results.length).toBe(1);
    expect(rows.results[0]!.source).toBe('cnyes');
    expect(JSON.parse(rows.results[0]!.related_tw_symbols as string)).toEqual(['2330', '2317']);
  });

  it('skips duplicates via INSERT OR IGNORE (same source+url)', async () => {
    const item: NormalizedNews = {
      source: 'cnyes',
      url: 'https://cnyes.com/article/1',
      title: '台股漲勢',
      summary: '今日台股上漲',
      related_tw_symbols: ['2330'],
      published_at: '2026-04-10T08:00:00Z',
      sentiment: 0.6,
    };

    await insertRawNews(env.DB, [item]);
    const count2 = await insertRawNews(env.DB, [item]);
    expect(count2).toBe(0);
  });
});

describe('insertPriceRows', () => {
  beforeEach(async () => {
    await env.DB.exec('DELETE FROM price_daily');
  });

  it('inserts price data and returns count', async () => {
    const rows: NormalizedPriceRow[] = [
      {
        symbol: '2330',
        date: '2026-04-10',
        open: 800,
        high: 810,
        low: 795,
        close: 805,
        volume: 25000,
        foreign_buy: 5000,
        trust_buy: 1000,
        dealer_buy: -200,
        margin_balance: 10000,
        short_balance: 500,
      },
    ];

    const count = await insertPriceRows(env.DB, rows);
    expect(count).toBe(1);

    const dbRows = await env.DB.prepare('SELECT * FROM price_daily').all();
    expect(dbRows.results.length).toBe(1);
    expect(dbRows.results[0]!.symbol).toBe('2330');
    expect(dbRows.results[0]!.close).toBe(805);
  });

  it('upserts on (symbol, date) conflict', async () => {
    const row: NormalizedPriceRow = {
      symbol: '2330',
      date: '2026-04-10',
      open: 800,
      high: 810,
      low: 795,
      close: 805,
      volume: 25000,
      foreign_buy: 5000,
      trust_buy: 1000,
      dealer_buy: -200,
      margin_balance: 10000,
      short_balance: 500,
    };

    await insertPriceRows(env.DB, [row]);

    // Update close price
    const updated = { ...row, close: 815, volume: 30000 };
    const count = await insertPriceRows(env.DB, [updated]);
    expect(count).toBe(1);

    const dbRows = await env.DB.prepare('SELECT * FROM price_daily WHERE symbol = ?').bind('2330').all();
    expect(dbRows.results.length).toBe(1);
    expect(dbRows.results[0]!.close).toBe(815);
    expect(dbRows.results[0]!.volume).toBe(30000);
  });

  it('returns 0 for empty array', async () => {
    const count = await insertPriceRows(env.DB, []);
    expect(count).toBe(0);
  });
});
