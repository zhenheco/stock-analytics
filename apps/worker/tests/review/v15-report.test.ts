import { describe, expect, it } from 'vitest';

// @ts-ignore Runtime-tested .mjs automation module.
import { buildReviewReport, computeReviewMetrics, parseWranglerJson } from '../../scripts/lib/v15-report.mjs';

describe('v1.5 review report automation', () => {
  it('computes dashboard metrics from the review query rows', () => {
    const metrics = computeReviewMetrics({
      q1: [
        { status: 'accepted', cnt: 99 },
        { status: 'rejected', cnt: 474 },
        { status: 'pending', cnt: 2 },
      ],
      q2: [
        { bucket: 'current', cnt: 96 },
        { bucket: 'added_14d', cnt: 7 },
        { bucket: 'removed_14d', cnt: 2 },
      ],
      q3: [
        { parsed_intent: 'track', total: 6, executed_cnt: 5, avg_conf: 0.82 },
        { parsed_intent: 'paper_buy', total: 4, executed_cnt: 2, avg_conf: 0.68 },
      ],
      q4: [
        { side: 'buy', source: 'slash', cnt: 8, gross: 120000 },
        { side: 'sell', source: 'stop_loss', cnt: 1, gross: 18000 },
        { side: 'sell', source: 'take_profit', cnt: 1, gross: 22000 },
      ],
      q5: [{ user_id: 'u1', cash_balance: 880000, equity_value: 1030000, realized_pnl_total: 12000, total_pnl: 30000, total_pnl_pct: 3 }],
      q6: [{ haiku_total: 20, deepseek_total: 8, cost_usd_total: 2.4, days_with_data: 12 }],
      a1: [
        { action: 'add', reason_code: 'candidate_digest', cnt: 3 },
        { action: 'remove', reason_code: 'stale', cnt: 1 },
        { action: 'ignore', reason_code: 'not_relevant', cnt: 6 },
      ],
      a2: [{ action_type: 'paper_buy', total: 5, consumed: 4, expired_unconsumed: 1 }],
    });

    expect(metrics.acceptanceRate).toBe(0.4);
    expect(metrics.watchlistNetChange).toBe(5);
    expect(metrics.nlExecutedRate).toBe(0.7);
    expect(metrics.nlAvgConfidence).toBe(0.76);
    expect(metrics.paperTradeCount).toBe(10);
    expect(metrics.stopLossTakeProfitCount).toBe(2);
    expect(metrics.llmCostUsd).toBe(2.4);
    expect(metrics.autoExecuteRecommendation).toBe('consider_enable');
    expect(metrics.v2Recommendation).toBe('consider_after_user_confirmation');
  });

  it('does not treat auto-rejected candidate rows as user decisions', () => {
    const metrics = computeReviewMetrics({
      q1: [{ status: 'rejected', cnt: 474 }],
      q2: [{ bucket: 'current', cnt: 61 }, { bucket: 'added_14d', cnt: 0 }, { bucket: 'removed_14d', cnt: 0 }],
      q3: [],
      q4: [],
      q5: [],
      q6: [],
      a1: [],
      a2: [],
    });

    expect(metrics.accepted).toBe(0);
    expect(metrics.rejected).toBe(0);
    expect(metrics.candidateStatusRejected).toBe(474);
    expect(metrics.acceptanceRate).toBe(0);
  });

  it('marks zero-cost LLM rows with calls as unverified', () => {
    const rows = {
      q1: [],
      q2: [],
      q3: [],
      q4: [],
      q5: [],
      q6: [{ haiku_total: 0, deepseek_total: 500, cost_usd_total: 0, days_with_data: 10 }],
      a1: [],
      a2: [],
    };
    const metrics = computeReviewMetrics(rows);

    expect(metrics.llmCallsDeepseek).toBe(500);
    expect(metrics.llmCostVerified).toBe(false);

    const report = buildReviewReport({
      generatedAt: '2026-05-16T01:00:00.000Z',
      rows,
    });

    expect(report).toContain('| LLM 成本（14 天） | <= $5 | $0.00 | 資料不足 |');
    expect(report).toContain('metrics_daily 有 LLM call count 但成本為 0');
  });

  it('renders a markdown report with decision recommendations', () => {
    const report = buildReviewReport({
      generatedAt: '2026-05-16T01:00:00.000Z',
      rows: {
        q1: [{ status: 'accepted', cnt: 1 }, { status: 'rejected', cnt: 9 }],
        q2: [{ bucket: 'current', cnt: 91 }, { bucket: 'added_14d', cnt: 1 }, { bucket: 'removed_14d', cnt: 0 }],
        q3: [{ parsed_intent: 'track', total: 3, executed_cnt: 1, avg_conf: 0.6 }],
        q4: [{ side: 'buy', source: 'slash', cnt: 2, gross: 20000 }],
        q5: [],
        q6: [{ haiku_total: 5, deepseek_total: 1, cost_usd_total: 0.5, days_with_data: 2 }],
        a1: [{ action: 'add', reason_code: 'candidate_digest', cnt: 1 }, { action: 'ignore', reason_code: 'not_relevant', cnt: 9 }],
        a2: [],
      },
    });

    expect(report).toContain('# v1.5 2 週評估報告');
    expect(report).toContain('| Candidates accepted/rejected ratio | >= 30% | 10.0% | 未達標 |');
    expect(report).toContain('replacement_policy.auto_execute_enabled`：不建議啟用');
    expect(report).toContain('v2 real trade tracking：暫緩');
  });

  it('parses wrangler json output from common result shapes', () => {
    expect(parseWranglerJson(JSON.stringify([{ results: [{ status: 'accepted', cnt: 1 }] }]))).toEqual([
      { status: 'accepted', cnt: 1 },
    ]);

    expect(parseWranglerJson(JSON.stringify({ result: [{ results: [{ bucket: 'current', cnt: 99 }] }] }))).toEqual([
      { bucket: 'current', cnt: 99 },
    ]);
  });
});
