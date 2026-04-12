import { describe, it, expect } from 'vitest';
import {
  tokenizeTitle,
  jaccard,
  buildClusters,
  type ClusterInput,
} from '../../src/ingest/cluster-builder';

describe('tokenizeTitle', () => {
  it('emits CJK unigrams and bigrams', () => {
    expect(tokenizeTitle('台積電 Q1 營收創高')).toEqual(
      expect.arrayContaining(['台', '積', '電', '台積', '積電', '營收', '收創', '創高']),
    );
  });

  it('lowercases ASCII tokens', () => {
    expect(tokenizeTitle('TSMC reports RECORD revenue')).toEqual(
      expect.arrayContaining(['tsmc', 'reports', 'record', 'revenue']),
    );
  });

  it('returns empty array for blank titles', () => {
    expect(tokenizeTitle('   ')).toEqual([]);
  });

  it('falls back to full title when no tokens extracted', () => {
    const tokens = tokenizeTitle('X');
    expect(tokens.length).toBeGreaterThan(0);
  });
});

describe('jaccard', () => {
  it('returns 1.0 for identical sets', () => {
    expect(jaccard(new Set(['a', 'b']), new Set(['a', 'b']))).toBeCloseTo(1.0);
  });

  it('returns 0 for disjoint sets', () => {
    expect(jaccard(new Set(['a']), new Set(['b']))).toBe(0);
  });

  it('returns 0.5 for half overlap', () => {
    expect(jaccard(new Set(['a', 'b']), new Set(['b', 'c']))).toBeCloseTo(1 / 3);
  });
});

describe('buildClusters', () => {
  const base: Omit<ClusterInput, 'id' | 'title' | 'publishedAt'> = {
    sourceType: 'news',
    symbols: [],
  };

  it('groups similar titles into same cluster', () => {
    const inputs: ClusterInput[] = [
      { ...base, id: 'n1', title: '伊朗以色列衝突升溫 原油飆漲', publishedAt: '2026-04-12T08:00:00Z' },
      { ...base, id: 'n2', title: '伊朗以色列衝突再升溫 國際油價大漲', publishedAt: '2026-04-12T09:00:00Z' },
      { ...base, id: 'n3', title: '鴻海 Q1 營收創高', publishedAt: '2026-04-12T10:00:00Z' },
    ];
    const clusters = buildClusters(inputs, { threshold: 0.35 });
    expect(clusters.length).toBe(2);
    const iranCluster = clusters.find((c) => c.memberIds.includes('n1'))!;
    expect(iranCluster.memberIds.sort()).toEqual(['n1', 'n2']);
  });

  it('respects 24h window — older items start new cluster', () => {
    const inputs: ClusterInput[] = [
      { ...base, id: 'a', title: '伊朗以色列衝突升溫', publishedAt: '2026-04-10T08:00:00Z' },
      { ...base, id: 'b', title: '伊朗以色列衝突升溫', publishedAt: '2026-04-12T08:00:00Z' },
    ];
    const clusters = buildClusters(inputs, { threshold: 0.35, windowHours: 24 });
    expect(clusters.length).toBe(2);
  });

  it('sets representative = first (earliest) and first/last seen bounds', () => {
    const inputs: ClusterInput[] = [
      { ...base, id: 'late', title: '伊朗以色列衝突再升溫', publishedAt: '2026-04-12T12:00:00Z' },
      { ...base, id: 'early', title: '伊朗以色列衝突升溫', publishedAt: '2026-04-12T08:00:00Z' },
    ];
    const clusters = buildClusters(inputs, { threshold: 0.35 });
    expect(clusters[0]!.representativeId).toBe('early');
    expect(clusters[0]!.firstSeenAt).toBe('2026-04-12T08:00:00Z');
    expect(clusters[0]!.lastSeenAt).toBe('2026-04-12T12:00:00Z');
  });
});
