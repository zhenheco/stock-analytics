import { describe, it, expect } from 'vitest';
import { filterCandidates, type SignalResult } from '../../src/signals/filter';

function sig(
  symbol: string,
  signal_key: string,
  raw_value: number,
  weighted_value: number,
): SignalResult {
  return { symbol, signal_key, raw_value, weighted_value, evidence: null };
}

describe('filterCandidates', () => {
  it('returns candidates with |totalScore| >= 2.5 and >= 2 categories', () => {
    const signals = new Map<string, SignalResult[]>();
    signals.set('2330', [
      sig('2330', 'rsi_oversold', 1, 1.0),         // technical
      sig('2330', 'macd_golden_cross', 1, 1.2),     // technical
      sig('2330', 'foreign_buy_3d', 1, 1.5),        // chips
    ]);
    // totalScore = 3.7, categories = {technical, chips} → qualifies

    const result = filterCandidates(signals);
    expect(result).toHaveLength(1);
    expect(result[0]!.symbol).toBe('2330');
    expect(result[0]!.totalScore).toBeCloseTo(3.7);
    expect(result[0]!.categories).toEqual(new Set(['technical', 'chips']));
  });

  it('rejects candidates with only 1 category', () => {
    const signals = new Map<string, SignalResult[]>();
    signals.set('2330', [
      sig('2330', 'rsi_oversold', 1, 1.0),
      sig('2330', 'macd_golden_cross', 1, 1.2),
      sig('2330', 'bb_lower_touch', 1, 0.6),
    ]);
    // totalScore = 2.8, but categories = {technical} only

    const result = filterCandidates(signals);
    expect(result).toHaveLength(0);
  });

  it('rejects candidates with |totalScore| < 2.5', () => {
    const signals = new Map<string, SignalResult[]>();
    signals.set('2330', [
      sig('2330', 'rsi_oversold', 1, 1.0),         // technical
      sig('2330', 'foreign_buy_3d', 1, 1.0),        // chips
    ]);
    // totalScore = 2.0, categories = 2 but score too low

    const result = filterCandidates(signals);
    expect(result).toHaveLength(0);
  });

  it('handles negative scores (bearish candidates)', () => {
    const signals = new Map<string, SignalResult[]>();
    signals.set('2454', [
      sig('2454', 'rsi_overbought', -1, -1.0),       // technical
      sig('2454', 'macd_death_cross', -1, -1.2),      // technical
      sig('2454', 'foreign_sell_3d', -1, -1.5),       // chips
    ]);
    // totalScore = -3.7, |totalScore| = 3.7

    const result = filterCandidates(signals);
    expect(result).toHaveLength(1);
    expect(result[0]!.totalScore).toBeCloseTo(-3.7);
  });

  it('excludes zero-value signals from category count', () => {
    const signals = new Map<string, SignalResult[]>();
    signals.set('2330', [
      sig('2330', 'rsi_oversold', 1, 1.0),         // technical (active)
      sig('2330', 'foreign_buy_3d', 0, 0),          // chips (inactive — raw=0)
      sig('2330', 'macd_golden_cross', 1, 1.2),     // technical
      sig('2330', 'social_heat_spike', 1, 0.8),     // social
    ]);
    // totalScore = 3.0, categories = {technical, social} (chips excluded)

    const result = filterCandidates(signals);
    expect(result).toHaveLength(1);
    expect(result[0]!.categories).toEqual(new Set(['technical', 'social']));
  });

  it('sorts by absolute score descending', () => {
    const signals = new Map<string, SignalResult[]>();
    signals.set('2330', [
      sig('2330', 'rsi_oversold', 1, 1.0),
      sig('2330', 'foreign_buy_3d', 1, 1.5),
      sig('2330', 'social_heat_spike', 1, 0.8),
    ]);
    signals.set('2454', [
      sig('2454', 'rsi_overbought', -1, -1.0),
      sig('2454', 'macd_death_cross', -1, -1.2),
      sig('2454', 'foreign_sell_3d', -1, -1.5),
      sig('2454', 'social_sentiment_negative', -1, -0.8),
    ]);

    const result = filterCandidates(signals);
    expect(result).toHaveLength(2);
    expect(Math.abs(result[0]!.totalScore)).toBeGreaterThanOrEqual(
      Math.abs(result[1]!.totalScore),
    );
  });

  it('returns empty for empty input', () => {
    expect(filterCandidates(new Map())).toHaveLength(0);
  });

  it('handles multiple symbols correctly', () => {
    const signals = new Map<string, SignalResult[]>();
    // Qualifies
    signals.set('2330', [
      sig('2330', 'rsi_oversold', 1, 1.0),
      sig('2330', 'foreign_buy_3d', 1, 1.5),
      sig('2330', 'social_heat_spike', 1, 0.8),
    ]);
    // Does NOT qualify (low score)
    signals.set('2317', [
      sig('2317', 'rsi_oversold', 1, 0.5),
      sig('2317', 'foreign_buy_3d', 1, 0.5),
    ]);

    const result = filterCandidates(signals);
    expect(result).toHaveLength(1);
    expect(result[0]!.symbol).toBe('2330');
  });
});
