import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import {
  computeLiquidityScores,
  computeTechScores,
} from '../../src/candidate/tech-liquidity-scorer';

describe('computeTechScores', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM signals`);
  });

  it('sums weighted_value from latest signals run per symbol', async () => {
    const runAt = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO signals (symbol, run_at, session, signal_key, raw_value, weighted_value) VALUES ('2330',?,'post_market','rsi_oversold',1.0,2.5)`,
      ).bind(runAt),
      env.DB.prepare(
        `INSERT INTO signals (symbol, run_at, session, signal_key, raw_value, weighted_value) VALUES ('2330',?,'post_market','macd_golden_cross',1.0,1.5)`,
      ).bind(runAt),
    ]);

    const scores = await computeTechScores(env.DB);
    const score = scores.get('2330');

    expect(score).toBeDefined();
    expect(score!.score).toBeCloseTo(4.0, 1);
  });
});

describe('computeLiquidityScores', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM price_daily`);
  });

  it('computes sigmoid of average daily volume', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await env.DB
      .prepare(
        `INSERT INTO price_daily (symbol, date, close, volume) VALUES ('2330',?,500,50000000)`,
      )
      .bind(today)
      .run();

    const scores = await computeLiquidityScores(env.DB);
    const score = scores.get('2330');

    expect(score).toBeDefined();
    expect(score!.score).toBeGreaterThan(0);
    expect(score!.score).toBeLessThanOrEqual(10);
  });

  it('returns empty for no price data', async () => {
    const scores = await computeLiquidityScores(env.DB);

    expect(scores.size).toBe(0);
  });
});
