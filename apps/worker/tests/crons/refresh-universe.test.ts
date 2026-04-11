import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { runRefreshUniverse } from '../../src/crons/refresh-universe';

const mockResponse = {
  status: 200,
  msg: 'success',
  data: [
    { industry_category: '半導體業', stock_id: '2330', stock_name: '台積電', type: 'twse', date: '2026-04-11' },
    { industry_category: '其他電子業', stock_id: '3706', stock_name: '神達', type: 'twse', date: '2026-04-11' },
    { industry_category: '光電業', stock_id: '5248', stock_name: '景傳', type: 'tpex', date: '2026-04-11' },
  ],
};

beforeEach(async () => {
  await env.DB.exec('DELETE FROM universe');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(JSON.stringify(mockResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runRefreshUniverse', () => {
  it('fetches universe and upserts into DB', async () => {
    const result = await runRefreshUniverse(env);
    expect(result.fetched).toBe(3);
    expect(result.upserted).toBe(3);

    const rows = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM universe')
      .first<{ cnt: number }>();
    expect(rows?.cnt).toBe(3);
  });

  it('records an ingest_job entry on success', async () => {
    await runRefreshUniverse(env);
    const job = await env.DB
      .prepare(`SELECT source, status, items_fetched FROM ingest_jobs WHERE source = 'universe:refresh' ORDER BY id DESC LIMIT 1`)
      .first<{ source: string; status: string; items_fetched: number }>();
    expect(job?.status).toBe('success');
    expect(job?.items_fetched).toBe(3);
  });

  it('records an ingest_job failure entry on fetch error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ status: 402, msg: 'token invalid', data: [] }), { status: 200 }),
      ),
    );
    await expect(runRefreshUniverse(env)).rejects.toThrow();
    const job = await env.DB
      .prepare(`SELECT status, error FROM ingest_jobs WHERE source = 'universe:refresh' ORDER BY id DESC LIMIT 1`)
      .first<{ status: string; error: string | null }>();
    expect(job?.status).toBe('failed');
    expect(job?.error).toMatch(/FinMind/);
  });
});
