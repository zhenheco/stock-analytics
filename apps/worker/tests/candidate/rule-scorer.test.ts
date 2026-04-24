import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { computeRuleScores } from '../../src/candidate/rule-scorer';

describe('computeRuleScores', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`
      DELETE FROM event_clusters; DELETE FROM sensitive_factor_mapping;
      DELETE FROM stock_profile; DELETE FROM universe;
    `);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`,
      ),
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market) VALUES ('2317','鴻海','TWSE')`,
      ),
      env.DB.prepare(
        `INSERT INTO sensitive_factor_mapping (factor_key, symbol, direction, order_of_effect, confidence, source) VALUES ('ai_server_capex','2330','positive',1,0.8,'llm_seed')`,
      ),
      env.DB.prepare(
        `INSERT INTO sensitive_factor_mapping (factor_key, symbol, direction, order_of_effect, confidence, source) VALUES ('ai_server_capex','2317','positive',2,0.6,'llm_seed')`,
      ),
      env.DB.prepare(
        `INSERT INTO event_clusters (id, cluster_key, title, importance, mention_count, source_diversity, first_seen_at, last_seen_at, affected_factors, summarized_at) VALUES ('c1','k1','Nvidia AI 擴張',7,3,2,datetime('now','-6 hours'),datetime('now','-2 hours'),'["ai_server_capex"]',datetime('now'))`,
      ),
    ]);
  });

  it('computes rule_score from affected_factors × mapping × importance', async () => {
    const scores = await computeRuleScores(env.DB, { windowHours: 48 });
    expect(scores.size).toBeGreaterThanOrEqual(1);

    const s2330 = scores.get('2330');
    expect(s2330).toBeDefined();
    expect(s2330!.score).toBeCloseTo(5.6, 1);
    expect(s2330!.topClusters).toContain('c1');
    expect(s2330!.topFactors).toContain('ai_server_capex');

    const s2317 = scores.get('2317');
    expect(s2317!.score).toBeCloseTo(2.1, 1);
  });

  it('skips clusters outside window', async () => {
    await env.DB
      .prepare(
        `INSERT INTO event_clusters (id, cluster_key, title, importance, mention_count, source_diversity, first_seen_at, last_seen_at, affected_factors, summarized_at) VALUES ('c_old','k2','Old event',8,1,1,datetime('now','-48 hours'),datetime('now','-48 hours'),'["ai_server_capex"]',datetime('now'))`,
      )
      .run();

    const scores = await computeRuleScores(env.DB, { windowHours: 24 });
    const s2330 = scores.get('2330');
    expect(s2330?.topClusters).not.toContain('c_old');
  });

  it('returns empty map when no clusters have affected_factors', async () => {
    await env.DB.exec(`DELETE FROM event_clusters`);
    const scores = await computeRuleScores(env.DB, { windowHours: 48 });
    expect(scores.size).toBe(0);
  });
});
