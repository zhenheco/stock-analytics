import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import {
  detectSocialHeatSpike,
  detectSocialSentimentPositive,
  detectSocialSentimentNegative,
  detectPttExplicitBuy,
  detectSocialContrarianWarn,
} from '../../src/signals/social';

async function insertPost(
  db: D1Database,
  overrides: {
    source?: string;
    url: string;
    title?: string;
    mentioned_symbols?: string[];
    sentiment?: number | null;
    scraped_at?: string;
  },
) {
  await db
    .prepare(
      `INSERT INTO raw_posts (source, url, title, content, mentioned_symbols, posted_at, scraped_at, sentiment)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      overrides.source ?? 'ptt',
      overrides.url,
      overrides.title ?? 'test',
      'test content',
      JSON.stringify(overrides.mentioned_symbols ?? ['2330']),
      new Date().toISOString(),
      overrides.scraped_at ?? new Date().toISOString(),
      overrides.sentiment ?? null,
    )
    .run();
}

function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3600_000).toISOString();
}

function daysAgo(d: number): string {
  return new Date(Date.now() - d * 86400_000).toISOString();
}

beforeEach(async () => {
  await env.DB.exec('DELETE FROM raw_posts');
});

describe('detectSocialHeatSpike', () => {
  it('returns 1 when 24h mentions > 7d avg * 3', async () => {
    // 7-day: 7 old posts (1/day avg), 24h: 4 posts → 4 > 1*3 ✓
    for (let i = 0; i < 7; i++) {
      await insertPost(env.DB, {
        url: `https://old-${i}`,
        scraped_at: daysAgo(i + 2), // 2-8 days ago
      });
    }
    for (let i = 0; i < 10; i++) {
      await insertPost(env.DB, {
        url: `https://recent-${i}`,
        scraped_at: hoursAgo(1),
      });
    }
    expect(await detectSocialHeatSpike(env.DB, '2330')).toBe(1);
  });

  it('returns 0 when mentions are normal', async () => {
    // 1 post per day for 7 days, 1 recent → not spiking
    for (let i = 0; i < 7; i++) {
      await insertPost(env.DB, {
        url: `https://day-${i}`,
        scraped_at: hoursAgo(i * 24 + 1),
      });
    }
    expect(await detectSocialHeatSpike(env.DB, '2330')).toBe(0);
  });

  it('returns 0 when no posts', async () => {
    expect(await detectSocialHeatSpike(env.DB, '2330')).toBe(0);
  });
});

describe('detectSocialSentimentPositive', () => {
  it('returns 1 when avg sentiment > 0.5 with 10+ posts', async () => {
    for (let i = 0; i < 12; i++) {
      await insertPost(env.DB, {
        url: `https://pos-${i}`,
        sentiment: 0.7,
        scraped_at: hoursAgo(1),
      });
    }
    expect(await detectSocialSentimentPositive(env.DB, '2330')).toBe(1);
  });

  it('returns 0 when fewer than 10 posts', async () => {
    for (let i = 0; i < 5; i++) {
      await insertPost(env.DB, {
        url: `https://pos-${i}`,
        sentiment: 0.9,
        scraped_at: hoursAgo(1),
      });
    }
    expect(await detectSocialSentimentPositive(env.DB, '2330')).toBe(0);
  });

  it('returns 0 when sentiment <= 0.5', async () => {
    for (let i = 0; i < 12; i++) {
      await insertPost(env.DB, {
        url: `https://neutral-${i}`,
        sentiment: 0.3,
        scraped_at: hoursAgo(1),
      });
    }
    expect(await detectSocialSentimentPositive(env.DB, '2330')).toBe(0);
  });
});

describe('detectSocialSentimentNegative', () => {
  it('returns -1 when avg sentiment < -0.5 with 10+ posts', async () => {
    for (let i = 0; i < 12; i++) {
      await insertPost(env.DB, {
        url: `https://neg-${i}`,
        sentiment: -0.7,
        scraped_at: hoursAgo(1),
      });
    }
    expect(await detectSocialSentimentNegative(env.DB, '2330')).toBe(-1);
  });

  it('returns 0 when sentiment >= -0.5', async () => {
    for (let i = 0; i < 12; i++) {
      await insertPost(env.DB, {
        url: `https://mild-${i}`,
        sentiment: -0.3,
        scraped_at: hoursAgo(1),
      });
    }
    expect(await detectSocialSentimentNegative(env.DB, '2330')).toBe(0);
  });
});

describe('detectPttExplicitBuy', () => {
  it('returns 1 when PTT title contains buy keyword', async () => {
    await insertPost(env.DB, {
      source: 'ptt',
      url: 'https://ptt-buy-1',
      title: '2330 買進時機到了',
      scraped_at: hoursAgo(1),
    });
    expect(await detectPttExplicitBuy(env.DB, '2330')).toBe(1);
  });

  it('returns 1 for 布局 keyword', async () => {
    await insertPost(env.DB, {
      source: 'ptt',
      url: 'https://ptt-layout',
      title: '布局 AI 概念股',
      scraped_at: hoursAgo(1),
    });
    expect(await detectPttExplicitBuy(env.DB, '2330')).toBe(1);
  });

  it('returns 0 for non-PTT source', async () => {
    await insertPost(env.DB, {
      source: 'dcard',
      url: 'https://dcard-buy',
      title: '買進 2330',
      scraped_at: hoursAgo(1),
    });
    expect(await detectPttExplicitBuy(env.DB, '2330')).toBe(0);
  });

  it('returns 0 when no buy keywords', async () => {
    await insertPost(env.DB, {
      source: 'ptt',
      url: 'https://ptt-neutral',
      title: '台積電討論',
      scraped_at: hoursAgo(1),
    });
    expect(await detectPttExplicitBuy(env.DB, '2330')).toBe(0);
  });
});

describe('detectSocialContrarianWarn', () => {
  it('returns -1 when heat spike + extreme positive sentiment', async () => {
    // Need heat spike: many recent vs few old
    for (let i = 0; i < 3; i++) {
      await insertPost(env.DB, {
        url: `https://old-cw-${i}`,
        sentiment: 0.9,
        scraped_at: daysAgo(3),
      });
    }
    for (let i = 0; i < 15; i++) {
      await insertPost(env.DB, {
        url: `https://recent-cw-${i}`,
        sentiment: 0.9,
        scraped_at: hoursAgo(1),
      });
    }
    expect(await detectSocialContrarianWarn(env.DB, '2330')).toBe(-1);
  });

  it('returns 0 when no heat spike', async () => {
    for (let i = 0; i < 10; i++) {
      await insertPost(env.DB, {
        url: `https://steady-${i}`,
        sentiment: 0.9,
        scraped_at: hoursAgo(i * 24 + 1),
      });
    }
    expect(await detectSocialContrarianWarn(env.DB, '2330')).toBe(0);
  });
});
