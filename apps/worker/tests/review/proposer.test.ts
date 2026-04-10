import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { generateProposals } from '../../src/review/proposer';

describe('generateProposals', () => {
  beforeEach(async () => {
    await env.DB.exec('DELETE FROM positions');
    await env.DB.exec('DELETE FROM recommendations');
    await env.DB.exec('DELETE FROM signal_weights');
    await env.DB.exec('DELETE FROM weight_proposals');
  });

  async function seedSignalWeight(
    key: string,
    weight: number,
    lower = 0,
    upper = 5,
  ): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO signal_weights (signal_key, weight, lower_bound, upper_bound, hit_count, miss_count)
       VALUES (?, ?, ?, ?, 0, 0)`,
    ).bind(key, weight, lower, upper).run();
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

  it('returns empty proposals when no data exists', async () => {
    await seedSignalWeight('rsi_oversold', 1.0);
    const proposals = await generateProposals(env.DB);
    expect(proposals).toHaveLength(0);
  });

  it('generates proposal for signal with significant weight change', async () => {
    await seedSignalWeight('rsi_oversold', 1.0);
    await seedRecommendation(1, '2330', ['rsi_oversold']);
    await seedRecommendation(2, '2454', ['rsi_oversold']);
    // 2 hits, 0 misses -> hitRate = 1.0, increase
    await seedPosition(1, '2330', 5.0, 2);
    await seedPosition(2, '2454', 3.0, 3);

    const proposals = await generateProposals(env.DB);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.signal_key).toBe('rsi_oversold');
    expect(proposals[0]!.proposed_weight).toBeGreaterThan(1.0);
    expect(proposals[0]!.hits).toBe(2);
    expect(proposals[0]!.misses).toBe(0);
    expect(proposals[0]!.reason).toContain('increase');
  });

  it('generates decrease proposal for poor performing signal', async () => {
    await seedSignalWeight('macd_cross', 1.0);
    await seedRecommendation(1, '2330', ['macd_cross']);
    await seedRecommendation(2, '2454', ['macd_cross']);
    // 0 hits, 2 misses -> hitRate = 0.0, decrease
    await seedPosition(1, '2330', -5.0, 2);
    await seedPosition(2, '2454', -3.0, 3);

    const proposals = await generateProposals(env.DB);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.signal_key).toBe('macd_cross');
    expect(proposals[0]!.proposed_weight).toBeLessThan(1.0);
    expect(proposals[0]!.reason).toContain('decrease');
  });

  it('writes proposals to weight_proposals table', async () => {
    await seedSignalWeight('rsi_oversold', 1.0);
    await seedRecommendation(1, '2330', ['rsi_oversold']);
    await seedPosition(1, '2330', 5.0, 2);

    await generateProposals(env.DB);

    const rows = await env.DB.prepare(
      `SELECT signal_key, current_weight, proposed_weight, status FROM weight_proposals`,
    ).all<{ signal_key: string; current_weight: number; proposed_weight: number; status: string }>();

    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]!.signal_key).toBe('rsi_oversold');
    expect(rows.results[0]!.current_weight).toBe(1.0);
    expect(rows.results[0]!.status).toBe('pending');
  });

  it('skips signals without performance data', async () => {
    await seedSignalWeight('rsi_oversold', 1.0);
    await seedSignalWeight('volume_spike', 1.5);
    // Only rsi_oversold has data
    await seedRecommendation(1, '2330', ['rsi_oversold']);
    await seedPosition(1, '2330', 5.0, 2);

    const proposals = await generateProposals(env.DB);
    const signalKeys = proposals.map((p) => p.signal_key);
    expect(signalKeys).toContain('rsi_oversold');
    expect(signalKeys).not.toContain('volume_spike');
  });

  it('skips proposals where weight change is < 0.01', async () => {
    await seedSignalWeight('rsi_oversold', 1.0);
    await seedRecommendation(1, '2330', ['rsi_oversold']);
    await seedRecommendation(2, '2454', ['rsi_oversold']);
    // 1 hit, 1 miss -> hitRate = 0.5, no adjustment
    await seedPosition(1, '2330', 5.0, 2);
    await seedPosition(2, '2454', -3.0, 3);

    const proposals = await generateProposals(env.DB);
    expect(proposals).toHaveLength(0);
  });
});
