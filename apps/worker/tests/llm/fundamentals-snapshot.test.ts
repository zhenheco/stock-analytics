import { describe, it, expect } from 'vitest';
import { buildFundamentalsSnapshot } from '../../src/llm/pipeline';

describe('buildFundamentalsSnapshot', () => {
  it('formats quarterly, monthly and valuation rows into a snapshot', () => {
    const snapshot = buildFundamentalsSnapshot(
      [
        { quarter: '2025-Q3', eps: 9.8, gross_margin: 0.54, roe_ttm: 0.27 },
        { quarter: '2025-Q2', eps: 9.2, gross_margin: 0.53, roe_ttm: 0.26 },
        { quarter: '2025-Q1', eps: 8.7, gross_margin: 0.53, roe_ttm: 0.26 },
        { quarter: '2024-Q4', eps: 8.1, gross_margin: 0.52, roe_ttm: 0.25 },
      ],
      [
        { month: '2025-09', revenue_yoy: 0.38 },
        { month: '2025-08', revenue_yoy: 0.31 },
        { month: '2025-07', revenue_yoy: 0.22 },
      ],
      {
        per: 22.5,
        per_percentile_3y: 0.48,
        pbr: 6.1,
        dividend_yield: 0.018,
        dividend_yield_mean_3y: 0.021,
      },
    );

    expect(snapshot).toContain('近 4 季 EPS');
    expect(snapshot).toContain('9.8');
    expect(snapshot).toContain('毛利率');
    expect(snapshot).toContain('ROE(TTM)');
    expect(snapshot).toContain('近 3 月營收 YoY');
    expect(snapshot).toContain('+38%');
    expect(snapshot).toContain('PER 22.5');
    expect(snapshot).toContain('3 年百分位 48%');
    expect(snapshot).toContain('殖利率');
  });

  it('renders FinMind dividend_yield percentage numbers without multiplying by 100', () => {
    const snapshot = buildFundamentalsSnapshot(
      [],
      [],
      {
        per: 18.2,
        per_percentile_3y: 0.48,
        pbr: 2.4,
        dividend_yield: 2.1,
        dividend_yield_mean_3y: 2.0,
      },
    );

    expect(snapshot).toContain('殖利率 2.1%');
    expect(snapshot).toContain('3 年均 2.0%');
    expect(snapshot).not.toContain('210%');
  });

  it('returns 基本面資料不足 when all inputs empty/null', () => {
    const snapshot = buildFundamentalsSnapshot([], [], null);
    expect(snapshot).toBe('基本面資料不足');
  });

  it('returns 基本面資料不足 when quarterly present but monthly and valuation missing is partial — still builds what it can', () => {
    const snapshot = buildFundamentalsSnapshot(
      [{ quarter: '2025-Q3', eps: 9.8, gross_margin: 0.54, roe_ttm: 0.27 }],
      [],
      null,
    );
    expect(snapshot).toContain('近 4 季 EPS');
    expect(snapshot).toContain('營收資料不足');
    expect(snapshot).toContain('估值資料不足');
  });
});
