import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { handleAdminAliasesSeed } from '../../src/http/admin-aliases-seed';

const TOKEN = 'test-tok';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM stock_aliases');
  await env.DB.exec('DELETE FROM universe');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2330', '台積電', 'TWSE', '半導體業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('3706', '神達',    'TWSE', '其他電子業')`),
  ]);
  (env as unknown as { INGEST_WEBHOOK_TOKEN: string }).INGEST_WEBHOOK_TOKEN = TOKEN;
});

describe('handleAdminAliasesSeed', () => {
  it('401 without Bearer', async () => {
    const req = new Request('https://w/admin/aliases/seed-from-names', { method: 'POST' });
    const res = await handleAdminAliasesSeed(req, env);
    expect(res.status).toBe(401);
  });

  it('200 + inserts aliases from universe names', async () => {
    const req = new Request('https://w/admin/aliases/seed-from-names', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminAliasesSeed(req, env);
    expect(res.status).toBe(200);
    const body = await res.json<{ inserted: number }>();
    expect(body.inserted).toBe(2);

    const rows = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM stock_aliases')
      .first<{ cnt: number }>();
    expect(rows?.cnt).toBe(2);
  });
});
