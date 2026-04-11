import { describe, it, expect } from 'vitest';
import {
  buildClusterSummaryPrompt,
  parseClusterSummaryResponse,
  CLUSTER_SUMMARIZER_VERSION,
} from '../../src/llm/cluster-summarizer';

describe('buildClusterSummaryPrompt', () => {
  it('includes all member titles and factor whitelist', () => {
    const p = buildClusterSummaryPrompt({
      clusterId: 'c1',
      titles: ['伊朗以色列衝突升溫', '以軍空襲'],
    });
    expect(p).toContain('伊朗以色列衝突升溫');
    expect(p).toContain('以軍空襲');
    expect(p).toContain('oil_price');
    expect(p).toContain('affected_factors');
  });
});

describe('parseClusterSummaryResponse', () => {
  it('parses valid JSON with all fields', () => {
    const raw = JSON.stringify({
      title: '中東衝突升溫推升油價',
      summary: '伊朗與以色列互相升級攻擊',
      event_type: 'geopolitical',
      importance: 7.5,
      affected_factors: ['oil_price', 'defense_budget'],
    });
    const parsed = parseClusterSummaryResponse(raw);
    expect(parsed.title).toBe('中東衝突升溫推升油價');
    expect(parsed.event_type).toBe('geopolitical');
    expect(parsed.importance).toBe(7.5);
    expect(parsed.affected_factors).toEqual(['oil_price', 'defense_budget']);
    expect(parsed.prompt_version).toBe(CLUSTER_SUMMARIZER_VERSION);
  });

  it('filters unknown factors off whitelist', () => {
    const raw = JSON.stringify({
      title: 't',
      summary: 's',
      event_type: 'supply_chain',
      importance: 5,
      affected_factors: ['oil_price', 'not_a_real_factor'],
    });
    expect(parseClusterSummaryResponse(raw).affected_factors).toEqual(['oil_price']);
  });

  it('clamps importance to [0, 10]', () => {
    expect(
      parseClusterSummaryResponse(
        JSON.stringify({
          title: 't',
          summary: 's',
          event_type: 'x',
          importance: 99,
          affected_factors: [],
        }),
      ).importance,
    ).toBe(10);
    expect(
      parseClusterSummaryResponse(
        JSON.stringify({
          title: 't',
          summary: 's',
          event_type: 'x',
          importance: -5,
          affected_factors: [],
        }),
      ).importance,
    ).toBe(0);
  });

  it('throws on invalid JSON', () => {
    expect(() => parseClusterSummaryResponse('not json')).toThrow();
  });

  it('throws on missing required fields', () => {
    expect(() => parseClusterSummaryResponse(JSON.stringify({ title: 't' }))).toThrow();
  });
});
