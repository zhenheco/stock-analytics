import { describe, expect, it } from 'vitest';

// @ts-ignore Runtime-tested .mjs automation module.
import { buildUsageReport, computeUsageMetrics } from '../../scripts/lib/usage-report.mjs';

describe('v1.6 usage report', () => {
  it('aggregates candidate, NL, paper, LLM, and watchlist usage metrics', () => {
    const rows = {
      digestRuns: [
        { sent: 1, full_card_count: 3, summarized_card_count: 2 },
      ],
      digestActions: [
        { status: 'sent' },
        { status: 'consumed' },
        { status: 'expired' },
      ],
      decisions: [
        { action: 'add', reason_code: 'candidate_digest', cnt: 2 },
        { action: 'remove', reason_code: 'stale_evidence', cnt: 1 },
        { action: 'ignore', reason_code: 'not_relevant', cnt: 3 },
        { action: 'ignore', reason_code: 'keep_current', cnt: 1 },
      ],
      nl: [
        { outcome_reason: 'executed', cnt: 7 },
        { outcome_reason: 'low_confidence', cnt: 3 },
      ],
      paper: [
        { kind: 'trade', source: 'slash', cnt: 5 },
        { kind: 'query', source: 'slash', cnt: 2 },
      ],
      metricsDaily: [
        { llm_calls_haiku: 1, llm_calls_deepseek: 10, llm_cost_usd: 0.03 },
      ],
      watchlist: [
        { bucket: 'current', cnt: 61 },
        { bucket: 'added', cnt: 2 },
        { bucket: 'removed', cnt: 1 },
      ],
    };

    const metrics = computeUsageMetrics(rows);

    expect(metrics.digestDelivered).toBe(1);
    expect(metrics.fullCards).toBe(3);
    expect(metrics.summarizedCards).toBe(2);
    expect(metrics.candidateActionsConsumed).toBe(1);
    expect(metrics.candidateActionsExpired).toBe(1);
    expect(metrics.candidateAdds).toBe(2);
    expect(metrics.candidateRemoves).toBe(1);
    expect(metrics.candidateIgnores).toBe(4);
    expect(metrics.candidateKeeps).toBe(1);
    expect(metrics.nlExecutionRate).toBe(0.7);
    expect(metrics.paperTradeCount).toBe(5);
    expect(metrics.paperCommandCount).toBe(7);
    expect(metrics.llmCostVerified).toBe(true);
    expect(metrics.watchlistChurn).toBe(3);
  });

  it('renders readiness gates and marks missing LLM cost as unverified', () => {
    const report = buildUsageReport({
      generatedAt: '2026-05-17T00:00:00.000Z',
      rows: {
        digestRuns: [{ sent: 1, full_card_count: 2, summarized_card_count: 1 }],
        digestActions: [{ status: 'sent' }],
        decisions: [],
        nl: [{ outcome_reason: 'low_confidence', cnt: 1 }],
        paper: [],
        metricsDaily: [{ llm_calls_haiku: 0, llm_calls_deepseek: 10, llm_cost_usd: 0 }],
        watchlist: [{ bucket: 'current', cnt: 61 }],
      },
    });

    expect(report).toContain('# v1.6 Weekly Usage Report');
    expect(report).toContain('| LLM cost | $0.0000 (unverified) |');
    expect(report).toContain('`replacement_policy.auto_execute_enabled`: 未達標；維持 dry-run。');
    expect(report).toContain('v2 real trade tracking: 未達標；先累積 paper trading 與 NL 使用。');
  });
});
