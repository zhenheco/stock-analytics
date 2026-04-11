import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { handleAdminRefreshUniverse } from '../../src/http/admin-refresh-universe';

const mockResponse = {
  status: 200,
  msg: 'success',
  data: [
    { industry_category: '半導體業', stock_id: '2330', stock_name: '台積電', type: 'twse', date: '2026-04-11' },
    { industry_category: '其他電子業', stock_id: '3706', stock_name: '神達', type: 'twse', date: '2026-04-11' },
    { industry_category: '光電業', stock_id: '5248', stock_name: '景傳', type: 'tpex', date: '2026-04-11' },
  ],
};

const TOKEN = 'test-bearer-xyz';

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
  (env as unknown as { INGEST_WEBHOOK_TOKEN: string }).INGEST_WEBHOOK_TOKEN = TOKEN;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('handleAdminRefreshUniverse', () => {
  it('401 when Authorization header missing', async () => {
    const req = new Request('https://w/admin/refresh-universe', { method: 'POST' });
    const res = await handleAdminRefreshUniverse(req, env);
    expect(res.status).toBe(401);
  });

  it('401 when Bearer token wrong', async () => {
    const req = new Request('https://w/admin/refresh-universe', {
      method: 'POST',
      headers: { authorization: 'Bearer wrong' },
    });
    const res = await handleAdminRefreshUniverse(req, env);
    expect(res.status).toBe(401);
  });

  it('200 + populates universe on valid auth', async () => {
    const req = new Request('https://w/admin/refresh-universe', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminRefreshUniverse(req, env);
    expect(res.status).toBe(200);
    const body = await res.json<{ fetched: number; upserted: number }>();
    expect(body.fetched).toBe(3);
    expect(body.upserted).toBe(3);

    const cnt = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM universe')
      .first<{ cnt: number }>();
    expect(cnt?.cnt).toBe(3);
  });

  it('500 with error JSON if FinMind fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ status: 402, msg: 'bad', data: [] }), { status: 200 }),
      ),
    );
    const req = new Request('https://w/admin/refresh-universe', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminRefreshUniverse(req, env);
    expect(res.status).toBe(500);
    const body = await res.json<{ error: string }>();
    expect(body.error).toMatch(/FinMind/);
  });
});
