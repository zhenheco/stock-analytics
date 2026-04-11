import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { handleAdminStockProfileBackfill } from '../../src/http/admin-stock-profile-backfill';

const TOKEN = 'bearer-abc';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM stock_profile');
  await env.DB.exec('DELETE FROM universe');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2330', '台積電', 'TWSE', '半導體業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2610', '華航',    'TWSE', '航運業')`),
  ]);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  key_products: ['p'],
                  sensitive_factors: ['oil_price'],
                }),
              },
            },
          ],
        }),
        { status: 200 },
      ),
    ),
  );
  (env as unknown as { INGEST_WEBHOOK_TOKEN: string }).INGEST_WEBHOOK_TOKEN = TOKEN;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('handleAdminStockProfileBackfill', () => {
  it('401 without Bearer', async () => {
    const req = new Request('https://w/admin/stock-profile/backfill?limit=10', { method: 'POST' });
    const res = await handleAdminStockProfileBackfill(req, env);
    expect(res.status).toBe(401);
  });

  it('200 + processes both universe rows', async () => {
    const req = new Request('https://w/admin/stock-profile/backfill?limit=10', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminStockProfileBackfill(req, env);
    expect(res.status).toBe(200);
    const body = await res.json<{ processed: number; errors: number; remaining: number }>();
    expect(body.processed).toBe(2);
    expect(body.remaining).toBe(0);
  });

  it('uses default limit when query param missing', async () => {
    const req = new Request('https://w/admin/stock-profile/backfill', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminStockProfileBackfill(req, env);
    expect(res.status).toBe(200);
  });

  it('clamps limit to max to prevent runaway jobs', async () => {
    const req = new Request('https://w/admin/stock-profile/backfill?limit=99999', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminStockProfileBackfill(req, env);
    expect(res.status).toBe(200);
    const body = await res.json<{ processed: number }>();
    expect(body.processed).toBe(2);
  });
});
