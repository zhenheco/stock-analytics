import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { handleAdminAliasesExpand } from '../../src/http/admin-aliases-expand';

const TOKEN = 'bearer-abc';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM stock_aliases');
  await env.DB.exec('DELETE FROM stock_profile');
  await env.DB.exec('DELETE FROM universe');

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO universe (symbol, name, market, industry, is_active) VALUES ('2317', '鴻海', 'TWSE', '其他電子業', 1)`,
    ),
    env.DB.prepare(
      `INSERT INTO universe (symbol, name, market, industry, is_active) VALUES ('2454', '聯發科', 'TWSE', '半導體業', 1)`,
    ),
  ]);

  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const prompt = body.messages[1].content as string;

      if (prompt.includes('2317 鴻海')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    english_name: 'Foxconn',
                    abbreviations: ['海公公'],
                    product_aliases: ['iPhone'],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  english_name: 'MediaTek',
                  abbreviations: ['發哥'],
                  product_aliases: [],
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    }),
  );

  (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN = TOKEN;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('handleAdminAliasesExpand', () => {
  it('401 without Bearer', async () => {
    const req = new Request('https://w/admin/aliases/expand?limit=10', { method: 'POST' });
    const res = await handleAdminAliasesExpand(req, env);
    expect(res.status).toBe(401);
  });

  it('200 with wrapped batch result', async () => {
    const req = new Request('https://w/admin/aliases/expand?limit=999', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminAliasesExpand(req, env);
    expect(res.status).toBe(200);

    const body = await res.json<{
      ok: boolean;
      result: { processed: number; aliasesInserted: number; skipped: number; errors: number };
    }>();
    expect(body).toEqual({
      ok: true,
      result: {
        processed: 2,
        aliasesInserted: 5,
        skipped: 0,
        errors: 0,
      },
    });
  });
});
