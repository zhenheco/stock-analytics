import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import {
  detectUsSupplychainPositive,
  detectUsSupplychainNegative,
  detectIndustryNewsPositive,
  detectCompanySpecificNews,
  detectFedHawkish,
} from '../../src/signals/news';

async function insertNews(
  db: D1Database,
  overrides: {
    url: string;
    title?: string;
    related_tw_symbols?: string[];
    sentiment?: number | null;
    scraped_at?: string;
  },
) {
  await db
    .prepare(
      `INSERT INTO raw_news (source, url, title, summary, related_tw_symbols, published_at, scraped_at, sentiment)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      'cnyes',
      overrides.url,
      overrides.title ?? 'test news',
      'summary',
      JSON.stringify(overrides.related_tw_symbols ?? ['2330']),
      new Date().toISOString(),
      overrides.scraped_at ?? new Date().toISOString(),
      overrides.sentiment ?? null,
    )
    .run();
}

async function insertPrice(
  db: D1Database,
  symbol: string,
  date: string,
  close: number,
) {
  await db
    .prepare(
      `INSERT OR REPLACE INTO price_daily (symbol, date, close, open, high, low, volume)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(symbol, date, close, close, close, close, 10000)
    .run();
}

function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3600_000).toISOString();
}

beforeEach(async () => {
  await env.DB.exec('DELETE FROM raw_news');
  await env.DB.exec('DELETE FROM price_daily');
});

describe('detectUsSupplychainPositive', () => {
  const tickerMap = { '2330': ['TSM'] };

  it('returns 1 when US stock up >3%', async () => {
    await insertPrice(env.DB, 'TSM', '2026-04-09', 100);
    await insertPrice(env.DB, 'TSM', '2026-04-10', 104);
    expect(await detectUsSupplychainPositive(env.DB, '2330', tickerMap)).toBe(1);
  });

  it('returns 0 when US stock up <3%', async () => {
    await insertPrice(env.DB, 'TSM', '2026-04-09', 100);
    await insertPrice(env.DB, 'TSM', '2026-04-10', 102);
    expect(await detectUsSupplychainPositive(env.DB, '2330', tickerMap)).toBe(0);
  });

  it('returns 0 when no US ticker mapped', async () => {
    expect(await detectUsSupplychainPositive(env.DB, '9999', tickerMap)).toBe(0);
  });

  it('returns 0 when insufficient price data', async () => {
    await insertPrice(env.DB, 'TSM', '2026-04-10', 104);
    expect(await detectUsSupplychainPositive(env.DB, '2330', tickerMap)).toBe(0);
  });
});

describe('detectUsSupplychainNegative', () => {
  const tickerMap = { '2330': ['TSM'] };

  it('returns -1 when US stock down >3%', async () => {
    await insertPrice(env.DB, 'TSM', '2026-04-09', 100);
    await insertPrice(env.DB, 'TSM', '2026-04-10', 96);
    expect(await detectUsSupplychainNegative(env.DB, '2330', tickerMap)).toBe(-1);
  });

  it('returns 0 when US stock down <3%', async () => {
    await insertPrice(env.DB, 'TSM', '2026-04-09', 100);
    await insertPrice(env.DB, 'TSM', '2026-04-10', 98);
    expect(await detectUsSupplychainNegative(env.DB, '2330', tickerMap)).toBe(0);
  });
});

describe('detectIndustryNewsPositive', () => {
  it('returns 1 when avg sentiment > 0.5', async () => {
    await insertNews(env.DB, { url: 'https://n1', sentiment: 0.7, scraped_at: hoursAgo(1) });
    await insertNews(env.DB, { url: 'https://n2', sentiment: 0.6, scraped_at: hoursAgo(2) });
    expect(await detectIndustryNewsPositive(env.DB, '2330')).toBe(1);
  });

  it('returns 0 when avg sentiment <= 0.5', async () => {
    await insertNews(env.DB, { url: 'https://n3', sentiment: 0.3, scraped_at: hoursAgo(1) });
    expect(await detectIndustryNewsPositive(env.DB, '2330')).toBe(0);
  });

  it('returns 0 when no news', async () => {
    expect(await detectIndustryNewsPositive(env.DB, '2330')).toBe(0);
  });
});

describe('detectCompanySpecificNews', () => {
  it('returns 1 for strong positive sentiment', async () => {
    await insertNews(env.DB, { url: 'https://cs1', sentiment: 0.8, scraped_at: hoursAgo(1) });
    expect(await detectCompanySpecificNews(env.DB, '2330')).toBe(1);
  });

  it('returns -1 for strong negative sentiment', async () => {
    await insertNews(env.DB, { url: 'https://cs2', sentiment: -0.8, scraped_at: hoursAgo(1) });
    expect(await detectCompanySpecificNews(env.DB, '2330')).toBe(-1);
  });

  it('returns 0 for neutral sentiment', async () => {
    await insertNews(env.DB, { url: 'https://cs3', sentiment: 0.3, scraped_at: hoursAgo(1) });
    expect(await detectCompanySpecificNews(env.DB, '2330')).toBe(0);
  });

  it('returns 0 when no news found', async () => {
    expect(await detectCompanySpecificNews(env.DB, '2330')).toBe(0);
  });
});

describe('detectFedHawkish', () => {
  it('returns -1 when Fed news has negative sentiment', async () => {
    await insertNews(env.DB, {
      url: 'https://fed1',
      title: 'Fed signals more rate hikes',
      related_tw_symbols: [],
      sentiment: -0.6,
      scraped_at: hoursAgo(1),
    });
    expect(await detectFedHawkish(env.DB)).toBe(-1);
  });

  it('returns -1 for 聯準會 keyword', async () => {
    await insertNews(env.DB, {
      url: 'https://fed2',
      title: '聯準會暗示升息',
      related_tw_symbols: [],
      sentiment: -0.5,
      scraped_at: hoursAgo(1),
    });
    expect(await detectFedHawkish(env.DB)).toBe(-1);
  });

  it('returns 0 when no Fed-related news', async () => {
    await insertNews(env.DB, {
      url: 'https://random',
      title: 'Regular market news',
      sentiment: -0.8,
      scraped_at: hoursAgo(1),
    });
    expect(await detectFedHawkish(env.DB)).toBe(0);
  });

  it('returns 0 when Fed news sentiment is neutral/positive', async () => {
    await insertNews(env.DB, {
      url: 'https://fed3',
      title: 'FOMC holds rates steady',
      related_tw_symbols: [],
      sentiment: 0.2,
      scraped_at: hoursAgo(1),
    });
    expect(await detectFedHawkish(env.DB)).toBe(0);
  });
});
