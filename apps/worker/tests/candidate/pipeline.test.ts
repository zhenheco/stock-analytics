import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runCandidatePipeline } from '../../src/candidate/pipeline';

describe('runCandidatePipeline', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`
      DELETE FROM candidates; DELETE FROM event_clusters;
      DELETE FROM sensitive_factor_mapping; DELETE FROM stock_profile;
      DELETE FROM stock_aliases; DELETE FROM universe; DELETE FROM watchlist;
      DELETE FROM replacement_policy; DELETE FROM fundamentals_quarterly;
      DELETE FROM fundamentals_monthly; DELETE FROM valuation_daily;
      DELETE FROM metrics_daily; DELETE FROM ingest_jobs;
    `);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`,
      ),
      env.DB.prepare(
        `INSERT INTO stock_profile (symbol, sensitive_factors, profile_source) VALUES ('2330','["ai_server_capex"]','llm_structured')`,
      ),
      env.DB.prepare(
        `INSERT INTO sensitive_factor_mapping (factor_key, symbol, direction, order_of_effect, confidence, source) VALUES ('ai_server_capex','2330','positive',1,0.8,'llm_seed')`,
      ),
      env.DB.prepare(
        `INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('台積電','2330','name')`,
      ),
      env.DB.prepare(
        `INSERT INTO event_clusters (id, cluster_key, title, summary, importance, mention_count, source_diversity, first_seen_at, last_seen_at, affected_factors, summarized_at) VALUES ('c1','k','AI capex 擴張','AI伺服器擴張台積電受惠',7,3,2,datetime('now','-6 hours'),datetime('now','-2 hours'),'["ai_server_capex"]',datetime('now'))`,
      ),
      env.DB.prepare(
        `INSERT INTO replacement_policy (key, value) VALUES ('screen_enabled', '0')`,
      ),
    ]);
  });

  it('produces candidates with scores and writes to candidates table', async () => {
    const res = await runCandidatePipeline(env);

    expect(res.candidatesScored).toBeGreaterThanOrEqual(1);

    const rows = await env.DB.prepare(
      `SELECT symbol, total_score, rule_score, status, theme_tag FROM candidates`,
    ).all<{
      symbol: string;
      total_score: number;
      rule_score: number;
      status: string;
      theme_tag: string | null;
    }>();

    expect(rows.results.length).toBeGreaterThanOrEqual(1);
    const c2330 = rows.results.find((row) => row.symbol === '2330');
    expect(c2330).toBeDefined();
    expect(c2330?.total_score).toBeGreaterThan(0);
    expect(c2330?.rule_score).toBeGreaterThan(0);
    expect(c2330?.status).toBe('pending');
    expect(c2330?.theme_tag).toBe('ai_server_capex');
  });

  it('is idempotent per run_date (UPSERT)', async () => {
    await runCandidatePipeline(env);
    await runCandidatePipeline(env);

    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM candidates WHERE symbol = '2330'`,
    ).first<{ n: number }>();

    expect(row?.n).toBe(1);
  });

  it('runs the fundamental screen: passed candidates get fundamental_pass=1 + note', async () => {
    await env.DB.prepare(`DELETE FROM replacement_policy WHERE key = 'screen_enabled'`).run();
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin, roe_ttm, fetched_at) VALUES ('2330','2024-Q1',0.45,0.25,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin, roe_ttm, fetched_at) VALUES ('2330','2023-Q4',0.43,0.25,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin, roe_ttm, fetched_at) VALUES ('2330','2023-Q3',0.41,0.25,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO fundamentals_monthly (symbol, month, revenue, revenue_yoy, fetched_at) VALUES ('2330','2024-01',1000,0.1,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO fundamentals_monthly (symbol, month, revenue, revenue_yoy, fetched_at) VALUES ('2330','2024-02',1000,0.2,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO fundamentals_monthly (symbol, month, revenue, revenue_yoy, fetched_at) VALUES ('2330','2024-03',1000,0.3,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO valuation_daily (symbol, date, per, dividend_yield, fetched_at) VALUES ('2330',?,15,6.0,?)`,
      ).bind(today, new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO valuation_daily (symbol, date, per, dividend_yield, fetched_at) VALUES ('2330',date(?,'-1 year'),20,2.0,?)`,
      ).bind(today, new Date().toISOString()),
    ]);
    const { vi } = await import('vitest');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ status: 402, msg: 'blocked', data: [] })),
      ),
    );

    await runCandidatePipeline(env);

    const row = await env.DB.prepare(
      `SELECT fundamental_pass, fundamental_note FROM candidates WHERE symbol = '2330'`,
    ).first<{ fundamental_pass: number; fundamental_note: string | null }>();
    expect(row?.fundamental_pass).toBe(1);
    expect(row?.fundamental_note).toContain('通過');

    const metrics = await env.DB.prepare(
      `SELECT screen_pass_count, screen_fail_count, screen_nodata_count FROM metrics_daily WHERE date = ?`,
    )
      .bind(today)
      .first<{ screen_pass_count: number; screen_fail_count: number; screen_nodata_count: number }>();
    expect(metrics?.screen_pass_count).toBeGreaterThanOrEqual(1);
  });

  it('bypasses the screen entirely when screen_enabled=0 (current behaviour)', async () => {
    await env.DB.prepare(
      `INSERT OR REPLACE INTO replacement_policy (key, value) VALUES ('screen_enabled','0')`,
    ).run();

    await runCandidatePipeline(env);

    const row = await env.DB.prepare(
      `SELECT fundamental_pass, fundamental_note FROM candidates WHERE symbol = '2330'`,
    ).first<{ fundamental_pass: number; fundamental_note: string | null }>();
    expect(row?.fundamental_pass).toBe(0);
    expect(row?.fundamental_note).toBeNull();
  });

  it('degrades to the unscreened top 50 when fundamental screening throws', async () => {
    await env.DB.prepare(`DELETE FROM replacement_policy WHERE key = 'screen_enabled'`).run();

    const symbolStatements = Array.from({ length: 55 }, (_, index) => {
      const symbol = `T${String(index).padStart(3, '0')}`;
      return [
        env.DB.prepare(
          `INSERT INTO universe (symbol, name, market) VALUES (?, ?, 'TWSE')`,
        ).bind(symbol, symbol),
        env.DB.prepare(
          `INSERT INTO sensitive_factor_mapping
             (factor_key, symbol, direction, order_of_effect, confidence, source)
           VALUES ('ai_server_capex', ?, 'positive', ?, 0.8, 'test')`,
        ).bind(symbol, index + 1),
      ];
    }).flat();
    await env.DB.batch(symbolStatements);

    const flakyDb = Object.create(env.DB) as D1Database;
    flakyDb.prepare = ((query: string) => {
      if (query.includes('industry LIKE')) {
        throw new Error('transient D1 failure');
      }
      return env.DB.prepare(query);
    }) as D1Database['prepare'];

    await expect(runCandidatePipeline({ ...env, DB: flakyDb })).resolves.toMatchObject({
      candidatesWritten: 50,
    });

    const rows = await env.DB.prepare(
      `SELECT symbol, fundamental_pass, fundamental_note
         FROM candidates
        ORDER BY total_score DESC`,
    ).all<{ symbol: string; fundamental_pass: number; fundamental_note: string | null }>();
    expect(rows.results).toHaveLength(50);
    expect(rows.results.every((row) => row.fundamental_pass === 0)).toBe(true);
    expect(rows.results.every((row) => row.fundamental_note === null)).toBe(true);
  });
});
