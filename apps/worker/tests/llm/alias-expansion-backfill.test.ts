import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { runAliasExpansionBatch } from '../../src/llm/alias-expansion-backfill';
import { ALIAS_EXPANDER_VERSION } from '../../src/llm/alias-expander';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM stock_aliases');
  await env.DB.exec('DELETE FROM stock_profile');
  await env.DB.exec('DELETE FROM universe');
  await env.DB.exec(`DELETE FROM prompt_versions WHERE version_key = '${ALIAS_EXPANDER_VERSION}'`);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO universe (symbol, name, market, industry, is_active) VALUES ('2330', '台積電', 'TWSE', '半導體業', 1)`,
    ),
    env.DB.prepare(
      `INSERT INTO universe (symbol, name, market, industry, is_active) VALUES ('2317', '鴻海', 'TWSE', '其他電子業', 1)`,
    ),
    env.DB.prepare(
      `INSERT INTO universe (symbol, name, market, industry, is_active) VALUES ('2454', '聯發科', 'TWSE', '半導體業', 1)`,
    ),
    env.DB.prepare(
      `INSERT INTO universe (symbol, name, market, industry, is_active) VALUES ('0050', '元大台灣50', 'TWSE', NULL, 1)`,
    ),
    env.DB.prepare(
      `INSERT INTO universe (symbol, name, market, industry, is_active) VALUES ('9999', '停牌股', 'TWSE', '其他', 0)`,
    ),
  ]);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO stock_aliases (alias, symbol, alias_type, confidence) VALUES ('TSMC', '2330', 'en', 0.9)`,
    ),
    env.DB.prepare(
      `INSERT INTO stock_profile (symbol, profile_source) VALUES ('0050', 'etf_skip')`,
    ),
  ]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runAliasExpansionBatch', () => {
  it('expands only active stocks without english alias and inserts typed aliases idempotently', async () => {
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
                    english_name: null,
                    abbreviations: [],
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

    const result = await runAliasExpansionBatch(env, { limit: 10 });
    expect(result).toEqual({
      processed: 2,
      aliasesInserted: 3,
      skipped: 1,
      errors: 0,
    });

    const rows = await env.DB
      .prepare(
        `SELECT alias, symbol, alias_type, confidence
         FROM stock_aliases
         WHERE symbol IN ('2317', '2454')
         ORDER BY symbol, alias_type, alias`,
      )
      .all<{ alias: string; symbol: string; alias_type: string; confidence: number }>();

    expect(rows.results).toEqual([
      { alias: 'Foxconn', symbol: '2317', alias_type: 'en', confidence: 0.9 },
      { alias: 'iPhone', symbol: '2317', alias_type: 'product', confidence: 0.7 },
      { alias: '海公公', symbol: '2317', alias_type: 'short', confidence: 0.8 },
    ]);

    const second = await runAliasExpansionBatch(env, { limit: 10 });
    expect(second).toEqual({
      processed: 1,
      aliasesInserted: 0,
      skipped: 1,
      errors: 0,
    });
  });

  it('counts errors and continues to later stocks', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        const prompt = body.messages[1].content as string;

        if (prompt.includes('2317 鴻海')) {
          return new Response('boom', { status: 500 });
        }

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    english_name: 'MediaTek',
                    abbreviations: ['發哥'],
                    product_aliases: ['天璣'],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );

    const result = await runAliasExpansionBatch(env, { limit: 10 });
    expect(result).toEqual({
      processed: 1,
      aliasesInserted: 3,
      skipped: 0,
      errors: 1,
    });

    const row = await env.DB
      .prepare(`SELECT COUNT(*) as cnt FROM stock_aliases WHERE symbol = '2454'`)
      .first<{ cnt: number }>();
    expect(row?.cnt).toBe(3);
  });
});
