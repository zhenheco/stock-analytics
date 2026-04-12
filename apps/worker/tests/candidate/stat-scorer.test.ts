import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { computeStatScores } from '../../src/candidate/stat-scorer';

describe('computeStatScores', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(
      `DELETE FROM event_cluster_members; DELETE FROM event_clusters; DELETE FROM raw_news; DELETE FROM raw_posts; DELETE FROM universe;`,
    );
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`,
      ),
    ]);
  });

  it('computes z-score from 7d mention count vs 30d baseline', async () => {
    for (let i = 0; i < 10; i++) {
      await env.DB
        .prepare(
          `INSERT INTO raw_news (source, url, title, resolved_symbols, resolved_at, published_at)
           VALUES (?, ?, 'test', '["2330"]', ?, ?)`,
        )
        .bind(
          't',
          `u${i}`,
          new Date().toISOString(),
          new Date(Date.now() - i * 3_600_000).toISOString(),
        )
        .run();
    }

    const scores = await computeStatScores(env.DB);
    const score = scores.get('2330');

    expect(score).toBeDefined();
    expect(score!.mentionCount7d).toBe(10);
    expect(typeof score!.score).toBe('number');
    expect(score!.score).toBeGreaterThan(0);
  });

  it('returns 0 for symbols with no recent mentions', async () => {
    const scores = await computeStatScores(env.DB);
    expect(scores.size).toBe(0);
  });
});
