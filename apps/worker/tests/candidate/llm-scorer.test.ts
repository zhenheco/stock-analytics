import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { computeLlmScores } from '../../src/candidate/llm-scorer';

describe('computeLlmScores', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(
      `DELETE FROM event_clusters; DELETE FROM stock_aliases; DELETE FROM universe;`,
    );
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`,
      ),
      env.DB.prepare(
        `INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('台積電','2330','name')`,
      ),
      env.DB.prepare(
        `INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('TSMC','2330','en')`,
      ),
      env.DB.prepare(
        `INSERT INTO event_clusters (id, cluster_key, title, summary, importance, mention_count, source_diversity, first_seen_at, last_seen_at, summarized_at) VALUES ('c1','k','TSMC Q1 營收創高','TSMC reported record Q1 revenue driven by AI chip demand',7,3,2,datetime('now','-6 hours'),datetime('now','-2 hours'),datetime('now'))`,
      ),
    ]);
  });

  it('scores symbols mentioned in cluster summaries via alias match', async () => {
    const scores = await computeLlmScores(env.DB, { windowHours: 48 });
    const score = scores.get('2330');

    expect(score).toBeDefined();
    expect(score!.score).toBeCloseTo(2.1, 1);
  });

  it('returns empty when no alias hits in summaries', async () => {
    await env.DB.exec(`DELETE FROM stock_aliases`);

    const scores = await computeLlmScores(env.DB, { windowHours: 48 });

    expect(scores.size).toBe(0);
  });
});
