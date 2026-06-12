import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

const { route } = await import('../../src/http/router');

const TOKEN = 'test-admin-token';

beforeEach(async () => {
  await applyAllMigrations(env.DB);
  await env.DB.exec('DELETE FROM watchlist');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO watchlist (symbol, name) VALUES (?, ?)`).bind('AAA', 'a'),
    env.DB.prepare(`INSERT INTO watchlist (symbol, name) VALUES (?, ?)`).bind('BBB', 'b'),
  ]);
  (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN = TOKEN;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ status: 200, msg: 'success', data: [] }))),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

describe('router - /admin/backfill-fundamentals', () => {
  it('routes POST with auth to the handler (200)', async () => {
    const request = new Request('https://w/admin/backfill-fundamentals', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ batch_size: 20 }),
    });
    const res = await route(request, env, ctx);
    expect(res.status).toBe(200);
    const body = await res.json<{ processed: string[] }>();
    expect(body.processed).toEqual(['AAA', 'BBB']);
  });

  it('routes unauthenticated POST to 401', async () => {
    const request = new Request('https://w/admin/backfill-fundamentals', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ batch_size: 20 }),
    });
    const res = await route(request, env, ctx);
    expect(res.status).toBe(401);
  });

  it('GET to the path falls through to 404', async () => {
    const request = new Request('https://w/admin/backfill-fundamentals', { method: 'GET' });
    const res = await route(request, env, ctx);
    expect(res.status).toBe(404);
  });
});
