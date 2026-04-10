import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { analyzeWeeklyPerformance } from '../../src/review/analyzer';

describe('analyzeWeeklyPerformance', () => {
  beforeEach(async () => {
    // Clean tables
    await env.DB.exec('DELETE FROM positions');
    await env.DB.exec('DELETE FROM recommendations');
    await env.DB.exec('DELETE FROM signal_weights');
  });

  async function seedSignalWeight(key: string, weight: number): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO signal_weights (signal_key, weight, lower_bound, upper_bound, hit_count, miss_count)
       VALUES (?, ?, 0, 5, 0, 0)`,
    ).bind(key, weight).run();
  }

  async function seedRecommendation(
    id: number,
    symbol: string,
    signals: string[],
  ): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO recommendations (id, symbol, session, action, star_rating, triggered_signals)
       VALUES (?, ?, 'pre_market', 'buy', 3, ?)`,
    ).bind(id, symbol, JSON.stringify(signals)).run();
  }

  async function seedPosition(
    recId: number,
    symbol: string,
    pnlPct: number,
    exitDaysAgo: number,
  ): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO positions (portfolio, recommendation_id, symbol, entry_date, entry_price, shares, exit_date, exit_price, pnl_pct)
       VALUES ('sim', ?, ?, date('now', '-10 days'), 100, 10, date('now', '-' || ? || ' days'), 110, ?)`,
    ).bind(recId, symbol, exitDaysAgo, pnlPct).run();
  }

  it('returns empty map when no closed positions exist', async () => {
    const result = await analyzeWeeklyPerformance(env.DB);
    expect(result.size).toBe(0);
  });

  it('counts hits for profitable positions', async () => {
    await seedSignalWeight('rsi_oversold', 1.0);
    await seedRecommendation(1, '2330', ['rsi_oversold']);
    await seedPosition(1, '2330', 5.0, 2); // profitable, 2 days ago

    const result = await analyzeWeeklyPerformance(env.DB);
    expect(result.get('rsi_oversold')).toEqual({ hits: 1, misses: 0 });
  });

  it('counts misses for unprofitable positions', async () => {
    await seedSignalWeight('macd_cross', 1.0);
    await seedRecommendation(1, '2330', ['macd_cross']);
    await seedPosition(1, '2330', -3.0, 2); // unprofitable, 2 days ago

    const result = await analyzeWeeklyPerformance(env.DB);
    expect(result.get('macd_cross')).toEqual({ hits: 0, misses: 1 });
  });

  it('handles multiple signals per position', async () => {
    await seedSignalWeight('rsi_oversold', 1.0);
    await seedSignalWeight('volume_spike', 1.5);
    await seedRecommendation(1, '2330', ['rsi_oversold', 'volume_spike']);
    await seedPosition(1, '2330', 5.0, 2); // profitable

    const result = await analyzeWeeklyPerformance(env.DB);
    expect(result.get('rsi_oversold')).toEqual({ hits: 1, misses: 0 });
    expect(result.get('volume_spike')).toEqual({ hits: 1, misses: 0 });
  });

  it('aggregates across multiple positions', async () => {
    await seedSignalWeight('rsi_oversold', 1.0);
    await seedRecommendation(1, '2330', ['rsi_oversold']);
    await seedRecommendation(2, '2454', ['rsi_oversold']);
    await seedPosition(1, '2330', 5.0, 2);  // hit
    await seedPosition(2, '2454', -2.0, 3); // miss

    const result = await analyzeWeeklyPerformance(env.DB);
    expect(result.get('rsi_oversold')).toEqual({ hits: 1, misses: 1 });
  });

  it('ignores positions closed more than 7 days ago', async () => {
    await seedSignalWeight('rsi_oversold', 1.0);
    await seedRecommendation(1, '2330', ['rsi_oversold']);
    await seedPosition(1, '2330', 5.0, 10); // 10 days ago - out of range

    const result = await analyzeWeeklyPerformance(env.DB);
    expect(result.size).toBe(0);
  });

  it('updates hit_count and miss_count in signal_weights', async () => {
    await seedSignalWeight('rsi_oversold', 1.0);
    await seedRecommendation(1, '2330', ['rsi_oversold']);
    await seedRecommendation(2, '2454', ['rsi_oversold']);
    await seedPosition(1, '2330', 5.0, 2);  // hit
    await seedPosition(2, '2454', -2.0, 3); // miss

    await analyzeWeeklyPerformance(env.DB);

    const row = await env.DB.prepare(
      'SELECT hit_count, miss_count FROM signal_weights WHERE signal_key = ?',
    ).bind('rsi_oversold').first<{ hit_count: number; miss_count: number }>();

    expect(row).toBeTruthy();
    expect(row!.hit_count).toBe(1);
    expect(row!.miss_count).toBe(1);
  });

  it('skips positions with null triggered_signals', async () => {
    await env.DB.prepare(
      `INSERT INTO recommendations (id, symbol, session, action, star_rating, triggered_signals)
       VALUES (1, '2330', 'pre_market', 'buy', 3, NULL)`,
    ).run();
    await seedPosition(1, '2330', 5.0, 2);

    const result = await analyzeWeeklyPerformance(env.DB);
    expect(result.size).toBe(0);
  });
});
