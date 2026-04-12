import { describe, it, expect } from 'vitest';
import { combineScores, type ScoredCandidate } from '../../src/candidate/combiner';
import type { RuleScoreEntry } from '../../src/candidate/rule-scorer';

describe('combineScores', () => {
  it('computes weighted total_score from 5 layers', () => {
    const rule = new Map<string, RuleScoreEntry>([
      ['2330', { score: 8, topClusters: ['c1'], topFactors: ['ai_server_capex'] }],
    ]);
    const stat = new Map([
      ['2330', { score: 6, mentionCount7d: 10, mentionCount30d: 20 }],
    ]);
    const llm = new Map([['2330', { score: 3 }]]);
    const tech = new Map([['2330', { score: 4 }]]);
    const liquidity = new Map([['2330', { score: 7, avgVolume: 100000000 }]]);

    const candidates = combineScores(rule, stat, llm, tech, liquidity);
    expect(candidates.length).toBe(1);
    const c = candidates[0] as ScoredCandidate;
    expect(c.symbol).toBe('2330');
    expect(c.totalScore).toBeCloseTo(6.2, 1);
    expect(c.ruleScore).toBeCloseTo(8, 1);
    expect(c.topClusters).toEqual(['c1']);
  });

  it('includes symbols from any scorer even if missing from others', () => {
    const rule = new Map<string, RuleScoreEntry>([
      ['2330', { score: 5, topClusters: [], topFactors: [] }],
    ]);
    const stat = new Map();
    const llm = new Map();
    const tech = new Map();
    const liquidity = new Map();

    const candidates = combineScores(rule, stat, llm, tech, liquidity);

    expect(candidates.length).toBe(1);
    expect(candidates[0]?.totalScore).toBeCloseTo(0.40 * 5, 1);
  });

  it('sorts by totalScore descending', () => {
    const rule = new Map<string, RuleScoreEntry>([
      ['LOW', { score: 1, topClusters: [], topFactors: [] }],
      ['HIGH', { score: 9, topClusters: [], topFactors: [] }],
    ]);

    const candidates = combineScores(rule, new Map(), new Map(), new Map(), new Map());

    expect(candidates[0]?.symbol).toBe('HIGH');
  });
});
