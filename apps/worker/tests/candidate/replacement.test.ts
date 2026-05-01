import { describe, it, expect } from 'vitest';
import {
  applyReplacementPolicy,
  type PolicyConfig,
  type WatchlistEntry,
} from '../../src/candidate/replacement';
import type { ScoredCandidate } from '../../src/candidate/combiner';

const defaultPolicy: PolicyConfig = {
  maxSlots: 100,
  pinnedReserveMax: 30,
  dailyMaxNew: 10,
  perThemeMax: 15,
  staleDaysThreshold: 14,
  staleDaysToDropInDays: 30,
  minConfidenceToKeep: 0.3,
};

describe('applyReplacementPolicy', () => {
  it('suggests adding top candidates not in watchlist', () => {
    const watchlist: WatchlistEntry[] = [
      {
        symbol: '2330',
        isPinned: 1,
        confidence: 0.8,
        lastEvidenceAt: new Date().toISOString(),
        themeTag: null,
      },
    ];
    const candidates: ScoredCandidate[] = [
      {
        symbol: 'NEW1',
        totalScore: 8,
        ruleScore: 5,
        statScore: 3,
        llmScore: 1,
        technicalScore: 2,
        liquidityScore: 5,
        themeTag: 'semiconductor',
        topClusters: [],
        topFactors: [],
      },
      {
        symbol: '2330',
        totalScore: 7,
        ruleScore: 4,
        statScore: 3,
        llmScore: 1,
        technicalScore: 2,
        liquidityScore: 5,
        themeTag: 'semiconductor',
        topClusters: [],
        topFactors: [],
      },
    ];

    const result = applyReplacementPolicy(watchlist, candidates, defaultPolicy);

    expect(result.addList.map((a) => a.symbol)).toContain('NEW1');
    expect(result.addList.map((a) => a.symbol)).not.toContain('2330');
  });

  it('suggests removing stale non-pinned entries', () => {
    const staleDate = new Date(Date.now() - 31 * 24 * 3600_000).toISOString();
    const watchlist: WatchlistEntry[] = [
      {
        symbol: 'STALE',
        isPinned: 0,
        confidence: 0.2,
        lastEvidenceAt: staleDate,
        themeTag: null,
      },
    ];

    const result = applyReplacementPolicy(watchlist, [], defaultPolicy);

    expect(result.removeList.map((r) => r.symbol)).toContain('STALE');
  });

  it('never suggests removing pinned entries', () => {
    const staleDate = new Date(Date.now() - 31 * 24 * 3600_000).toISOString();
    const watchlist: WatchlistEntry[] = [
      {
        symbol: 'PINNED',
        isPinned: 1,
        confidence: 0.1,
        lastEvidenceAt: staleDate,
        themeTag: null,
      },
    ];

    const result = applyReplacementPolicy(watchlist, [], defaultPolicy);

    expect(result.removeList.map((r) => r.symbol)).not.toContain('PINNED');
  });

  it('respects dailyMaxNew limit', () => {
    const candidates: ScoredCandidate[] = Array.from({ length: 20 }, (_, i) => ({
      symbol: `NEW${i}`,
      totalScore: 10 - i * 0.1,
      ruleScore: 5,
      statScore: 3,
      llmScore: 1,
      technicalScore: 2,
      liquidityScore: 5,
      themeTag: i % 2 === 0 ? 'ai' : 'consumer',
      topClusters: [],
      topFactors: [],
    }));

    const result = applyReplacementPolicy([], candidates, {
      ...defaultPolicy,
      dailyMaxNew: 5,
    });

    expect(result.addList.length).toBeLessThanOrEqual(5);
  });

  it('respects maxSlots limit', () => {
    const watchlist: WatchlistEntry[] = Array.from({ length: 100 }, (_, i) => ({
      symbol: `W${i}`,
      isPinned: 0,
      confidence: 0.8,
      lastEvidenceAt: new Date().toISOString(),
      themeTag: null,
    }));
    const candidates: ScoredCandidate[] = [
      {
        symbol: 'NEW',
        totalScore: 9,
        ruleScore: 5,
        statScore: 3,
        llmScore: 1,
        technicalScore: 2,
        liquidityScore: 5,
        themeTag: 'semiconductor',
        topClusters: [],
        topFactors: [],
      },
    ];

    const result = applyReplacementPolicy(watchlist, candidates, defaultPolicy);

    expect(result.addList.length).toBe(0);
  });

  it('does not block a candidate when the theme still has room', () => {
    const watchlist: WatchlistEntry[] = [
      {
        symbol: '2330',
        isPinned: 0,
        confidence: 0.8,
        lastEvidenceAt: new Date().toISOString(),
        themeTag: 'ai',
      },
    ];
    const candidates: ScoredCandidate[] = [
      {
        symbol: '3017',
        totalScore: 8.8,
        ruleScore: 5,
        statScore: 3,
        llmScore: 1,
        technicalScore: 2,
        liquidityScore: 5,
        themeTag: 'ai',
        topClusters: [],
        topFactors: ['ai'],
      },
    ];

    const result = applyReplacementPolicy(watchlist, candidates, {
      ...defaultPolicy,
      perThemeMax: 2,
    });

    expect(result.addList.map((entry) => entry.symbol)).toEqual(['3017']);
  });

  it('filters out a candidate when the theme is already full', () => {
    const watchlist: WatchlistEntry[] = [
      {
        symbol: '2330',
        isPinned: 0,
        confidence: 0.8,
        lastEvidenceAt: new Date().toISOString(),
        themeTag: 'ai',
      },
      {
        symbol: '2382',
        isPinned: 0,
        confidence: 0.8,
        lastEvidenceAt: new Date().toISOString(),
        themeTag: 'ai',
      },
    ];
    const candidates: ScoredCandidate[] = [
      {
        symbol: '3017',
        totalScore: 8.8,
        ruleScore: 5,
        statScore: 3,
        llmScore: 1,
        technicalScore: 2,
        liquidityScore: 5,
        themeTag: 'ai',
        topClusters: [],
        topFactors: ['ai'],
      },
    ];

    const result = applyReplacementPolicy(watchlist, candidates, {
      ...defaultPolicy,
      perThemeMax: 2,
    });

    expect(result.addList).toHaveLength(0);
  });

  it('frees a theme seat when a same-theme watchlist entry is in removeList', () => {
    const staleDate = new Date(Date.now() - 31 * 24 * 3600_000).toISOString();
    const watchlist: WatchlistEntry[] = [
      {
        symbol: '2330',
        isPinned: 0,
        confidence: 0.2,
        lastEvidenceAt: staleDate,
        themeTag: 'ai',
      },
      {
        symbol: '2382',
        isPinned: 0,
        confidence: 0.8,
        lastEvidenceAt: new Date().toISOString(),
        themeTag: 'ai',
      },
    ];
    const candidates: ScoredCandidate[] = [
      {
        symbol: '3017',
        totalScore: 8.8,
        ruleScore: 5,
        statScore: 3,
        llmScore: 1,
        technicalScore: 2,
        liquidityScore: 5,
        themeTag: 'ai',
        topClusters: [],
        topFactors: ['ai'],
      },
    ];

    const result = applyReplacementPolicy(watchlist, candidates, {
      ...defaultPolicy,
      perThemeMax: 2,
    });

    expect(result.removeList.map((entry) => entry.symbol)).toContain('2330');
    expect(result.addList.map((entry) => entry.symbol)).toEqual(['3017']);
  });

  it('treats null theme as unthemed instead of inheriting another full theme', () => {
    const watchlist: WatchlistEntry[] = [
      {
        symbol: '2330',
        isPinned: 0,
        confidence: 0.8,
        lastEvidenceAt: new Date().toISOString(),
        themeTag: 'ai',
      },
      {
        symbol: '2382',
        isPinned: 0,
        confidence: 0.8,
        lastEvidenceAt: new Date().toISOString(),
        themeTag: 'ai',
      },
    ];
    const candidates: ScoredCandidate[] = [
      {
        symbol: '4938',
        totalScore: 7.9,
        ruleScore: 4,
        statScore: 3,
        llmScore: 1,
        technicalScore: 2,
        liquidityScore: 4,
        themeTag: null,
        topClusters: [],
        topFactors: [],
      },
    ];

    const result = applyReplacementPolicy(watchlist, candidates, {
      ...defaultPolicy,
      perThemeMax: 2,
    });

    expect(result.addList.map((entry) => entry.symbol)).toEqual(['4938']);
  });
});
