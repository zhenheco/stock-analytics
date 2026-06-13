import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { runLlmPipeline } from '../../src/llm/pipeline';
import { SONNET_ANALYZE_VERSION } from '../../src/llm/sonnet-analyze';
import type { Env } from '../../src/env';

const CLEANSE_JSON = JSON.stringify({
  entities: ['台積電'],
  overall_sentiment: 0.6,
  key_quotes: ['CoWoS 產能滿載'],
  summary_zh: '台積電受惠 AI',
});

const ANALYSIS_JSON = JSON.stringify({
  action: 'buy',
  star_rating: 4,
  entry_low: 800,
  entry_high: 820,
  take_profit: 950,
  stop_loss: 700,
  operation: '分批買進',
  reasoning: '基本面穩健，消息面催化明確',
  risks: ['需求反轉'],
  thesis: 'AI 長期需求帶動三年營收能見度，現價估值合理。',
  catalysts: ['CoWoS 擴產', '法人買超'],
  invalidation_conditions: ['月營收 YoY 連 2 月轉負', '毛利率連 2 季下滑'],
});

function deepseekResponse(content: string): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }], model: 'deepseek-chat' }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function createDbWithFailingFundamentals(insertBinds: unknown[][]): D1Database {
  return {
    prepare(sql: string) {
      let binds: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          binds = args;
          return stmt;
        },
        async all() {
          if (sql.includes('FROM raw_posts') && sql.includes('title, content')) {
            return { results: [] };
          }
          if (sql.includes('FROM raw_news') && sql.includes('title, summary')) {
            return { results: [] };
          }
          if (sql.includes('FROM llm_learning_cases')) {
            return { results: [] };
          }
          if (sql.includes('FROM fundamentals_quarterly')) {
            throw new Error('D1 fundamentals unavailable');
          }
          if (sql.includes('SELECT source, url FROM raw_posts')) {
            return { results: [] };
          }
          if (sql.includes('SELECT source, url FROM raw_news')) {
            return { results: [] };
          }
          throw new Error(`unexpected all query: ${sql}`);
        },
        async first() {
          if (sql.includes('SELECT symbol, name FROM watchlist')) {
            return { symbol: '2330', name: '台積電' };
          }
          if (sql.includes('FROM price_daily') && sql.includes('OFFSET 1')) {
            return { close: 100 };
          }
          if (sql.includes('FROM price_daily')) {
            return {
              close: 100,
              high: null,
              low: null,
              volume: null,
              foreign_buy: null,
              trust_buy: null,
              dealer_buy: null,
            };
          }
          if (sql.includes('COUNT(*) as cnt FROM raw_posts')) {
            return { cnt: 0 };
          }
          throw new Error(`unexpected first query: ${sql}`);
        },
        async run() {
          if (sql.includes('INSERT OR IGNORE INTO prompt_versions')) {
            return { success: true };
          }
          if (sql.includes('INSERT INTO recommendations')) {
            insertBinds.push(binds);
            return { success: true };
          }
          throw new Error(`unexpected run query: ${sql}`);
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
}

describe('runLlmPipeline (v2)', () => {
  let originalFetch: typeof globalThis.fetch;
  let capturedSonnetPrompts: string[];

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    capturedSonnetPrompts = [];
    await env.DB.exec('DELETE FROM recommendations');
    await env.DB.exec("DELETE FROM watchlist WHERE symbol = '2330'");
    await env.DB.exec("DELETE FROM price_daily WHERE symbol = '2330'");
    await env.DB.exec("DELETE FROM fundamentals_quarterly WHERE symbol = '2330'");
    await env.DB.exec("DELETE FROM fundamentals_monthly WHERE symbol = '2330'");
    await env.DB.exec("DELETE FROM valuation_daily WHERE symbol = '2330'");
    await env.DB.prepare('DELETE FROM prompt_versions WHERE version_key = ?')
      .bind(SONNET_ANALYZE_VERSION)
      .run();

    await env.DB.prepare("INSERT INTO watchlist (symbol, name) VALUES ('2330', '台積電')").run();
    await env.DB.prepare(
      "INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '2025-09-30', 805)",
    ).run();
    await env.DB.prepare(
      `INSERT INTO fundamentals_quarterly (symbol, quarter, eps, gross_margin, roe_ttm)
       VALUES ('2330', '2025-Q3', 9.8, 0.54, 0.27)`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy)
       VALUES ('2330', '2025-09', 0.38)`,
    ).run();

    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = (init?.body as string) ?? '';
      if (body.includes('你是專業投資人')) {
        const payload = JSON.parse(body) as { messages: Array<{ content: string }> };
        capturedSonnetPrompts.push(payload.messages[1]!.content);
        return deepseekResponse(ANALYSIS_JSON);
      }
      return deepseekResponse(CLEANSE_JSON);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('writes thesis/catalysts/invalidation_conditions and null take_profit to recommendations', async () => {
    await runLlmPipeline(env, '2330', [], 3.5, 'pre_market');

    const row = await env.DB.prepare(
      `SELECT action, take_profit, stop_loss, thesis, catalysts, invalidation_conditions
         FROM recommendations WHERE symbol = '2330' ORDER BY id DESC LIMIT 1`,
    ).first<{
      action: string;
      take_profit: number | null;
      stop_loss: number | null;
      thesis: string | null;
      catalysts: string | null;
      invalidation_conditions: string | null;
    }>();

    expect(row).not.toBeNull();
    expect(row!.action).toBe('buy');
    expect(row!.take_profit).toBeNull();
    expect(row!.stop_loss).toBe(729);
    expect(row!.thesis).toContain('AI 長期需求');
    expect(JSON.parse(row!.catalysts!)).toEqual(['CoWoS 擴產', '法人買超']);
    expect(JSON.parse(row!.invalidation_conditions!)).toEqual([
      '月營收 YoY 連 2 月轉負',
      '毛利率連 2 季下滑',
    ]);
  });

  it('seeds sonnet_analyze_v2 prompt version', async () => {
    await runLlmPipeline(env, '2330', [], 3.5, 'pre_market');
    const pv = await env.DB.prepare(
      `SELECT version_key, model FROM prompt_versions WHERE version_key = ?`,
    )
      .bind(SONNET_ANALYZE_VERSION)
      .first<{ version_key: string; model: string }>();
    expect(pv?.version_key).toBe('sonnet_analyze_v2');
    expect(pv?.model).toBe('deepseek/deepseek-chat');
  });

  it('marks PER percentile unavailable when latest PER is null', async () => {
    await env.DB.prepare(
      `INSERT INTO valuation_daily (symbol, date, per, pbr, dividend_yield)
       VALUES ('2330', '2025-10-01', NULL, 2.1, 0.03)`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO valuation_daily (symbol, date, per, pbr, dividend_yield)
       VALUES ('2330', '2025-09-30', 8, 2.0, 0.02)`,
    ).run();

    await runLlmPipeline(env, '2330', [], 3.5, 'pre_market');

    expect(capturedSonnetPrompts).toHaveLength(1);
    expect(capturedSonnetPrompts[0]).toContain('估值: PER —（3 年百分位 —）');
  });

  it('degrades fundamentals snapshot to fallback when a fundamentals query fails', async () => {
    const insertedRecommendations: unknown[][] = [];
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pipelineEnv = {
      ...env,
      DB: createDbWithFailingFundamentals(insertedRecommendations),
    } as Env;

    try {
      await runLlmPipeline(pipelineEnv, '2330', [], 3.5, 'pre_market');

      expect(capturedSonnetPrompts).toHaveLength(1);
      expect(capturedSonnetPrompts[0]).toContain('基本面資料不足');
      expect(insertedRecommendations).toHaveLength(1);
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load fundamentals snapshot'),
        expect.any(Error),
      );
    } finally {
      consoleError.mockRestore();
    }
  });
});
