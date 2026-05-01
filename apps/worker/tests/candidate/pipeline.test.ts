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
});
