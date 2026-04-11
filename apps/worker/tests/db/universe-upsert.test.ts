import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { upsertUniverse } from '../../src/db/client';
import type { UniverseRow } from '../../src/ingest/twse-universe';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM universe');
});

describe('upsertUniverse', () => {
  const sample: UniverseRow[] = [
    { symbol: '2330', name: '台積電', market: 'TWSE', industry: '半導體業', sub_industry: null },
    { symbol: '3706', name: '神達', market: 'TWSE', industry: '其他電子業', sub_industry: null },
    { symbol: '5248', name: '景傳', market: 'TPEx', industry: '光電業', sub_industry: null },
  ];

  it('inserts new rows and returns count', async () => {
    const count = await upsertUniverse(env.DB, sample);
    expect(count).toBe(3);

    const rows = await env.DB
      .prepare('SELECT symbol, name, market, industry FROM universe ORDER BY symbol')
      .all<{ symbol: string; name: string; market: string; industry: string | null }>();
    expect(rows.results).toHaveLength(3);
    expect(rows.results[0]).toMatchObject({ symbol: '2330', name: '台積電', market: 'TWSE' });
  });

  it('updates existing rows on conflict', async () => {
    await upsertUniverse(env.DB, sample);
    const updated: UniverseRow[] = [
      { symbol: '3706', name: '神達投控', market: 'TWSE', industry: '其他電子業', sub_industry: null },
    ];
    await upsertUniverse(env.DB, updated);

    const row = await env.DB
      .prepare('SELECT name FROM universe WHERE symbol = ?')
      .bind('3706')
      .first<{ name: string }>();
    expect(row?.name).toBe('神達投控');
  });

  it('handles empty input without error', async () => {
    const count = await upsertUniverse(env.DB, []);
    expect(count).toBe(0);
  });

  it('chunks inserts larger than 100 rows for D1 batch limit', async () => {
    const big: UniverseRow[] = Array.from({ length: 250 }, (_, i) => ({
      symbol: `T${String(i).padStart(4, '0')}`,
      name: `Test${i}`,
      market: 'TWSE',
      industry: null,
      sub_industry: null,
    }));
    const count = await upsertUniverse(env.DB, big);
    expect(count).toBe(250);

    const total = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM universe')
      .first<{ cnt: number }>();
    expect(total?.cnt).toBe(250);
  });
});
