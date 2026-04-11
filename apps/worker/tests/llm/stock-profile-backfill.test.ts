import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { runStockProfileBackfillBatch } from '../../src/llm/stock-profile-backfill';

const TOKEN = 'fake';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM stock_profile');
  await env.DB.exec('DELETE FROM universe');

  // seed 3 universe rows
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2330', '台積電', 'TWSE', '半導體業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2610', '華航',    'TWSE', '航運業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('5248', '景傳',    'TPEx', '光電業')`),
  ]);

  // LLM always returns the same shape
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      expect(url).toContain('compat/chat/completions');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  key_products: ['mock_product'],
                  sensitive_factors: ['oil_price'],
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runStockProfileBackfillBatch', () => {
  it('processes universe rows that have no profile', async () => {
    const result = await runStockProfileBackfillBatch(env, { limit: 10 });
    expect(result.processed).toBe(3);
    expect(result.errors).toBe(0);
    expect(result.remaining).toBe(0);

    const cnt = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM stock_profile')
      .first<{ cnt: number }>();
    expect(cnt?.cnt).toBe(3);
  });

  it('skips rows that already have stock_profile', async () => {
    await env.DB
      .prepare(
        `INSERT INTO stock_profile (symbol, key_products, sensitive_factors, profile_source, last_llm_version)
         VALUES ('2330', '["existing"]', '[]', 'llm_structured', 'stock_profile_structurer_v1')`,
      )
      .run();

    const result = await runStockProfileBackfillBatch(env, { limit: 10 });
    expect(result.processed).toBe(2);
    expect(result.remaining).toBe(0);
  });

  it('honors limit parameter', async () => {
    const result = await runStockProfileBackfillBatch(env, { limit: 1 });
    expect(result.processed).toBe(1);
    expect(result.remaining).toBe(2);
  });

  it('writes JSON arrays with correct shape', async () => {
    await runStockProfileBackfillBatch(env, { limit: 10 });
    const row = await env.DB
      .prepare(`SELECT key_products, sensitive_factors, profile_source, last_llm_version FROM stock_profile WHERE symbol = '2330'`)
      .first<{
        key_products: string;
        sensitive_factors: string;
        profile_source: string;
        last_llm_version: string;
      }>();
    expect(row?.profile_source).toBe('llm_structured');
    expect(row?.last_llm_version).toBe('stock_profile_structurer_v1');
    expect(JSON.parse(row!.key_products)).toEqual(['mock_product']);
    expect(JSON.parse(row!.sensitive_factors)).toEqual(['oil_price']);
  });

  it('increments errors count + continues on individual LLM failure', async () => {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call += 1;
        if (call === 2) {
          return new Response('boom', { status: 500 });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    key_products: ['x'],
                    sensitive_factors: [],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );

    const result = await runStockProfileBackfillBatch(env, { limit: 10 });
    expect(result.processed).toBe(2);
    expect(result.errors).toBe(1);
    expect(result.remaining).toBe(1);
  });
});
