import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  threeYearsAgoDate,
  twentyFourMonthsAgoMonth,
  eightQuartersAgoQuarter,
} from '../../src/http/admin-backfill';

afterEach(() => {
  vi.useRealTimers();
});

describe('admin-backfill date windows', () => {
  const now = new Date('2026-06-12T00:00:00Z');

  it('threeYearsAgoDate returns YYYY-MM-DD three years before now', () => {
    expect(threeYearsAgoDate(now)).toBe('2023-06-12');
  });

  it('threeYearsAgoDate clamps leap day to the target month max day', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2028-02-29T00:00:00Z'));

    expect(threeYearsAgoDate(new Date())).toBe('2025-02-28');
  });

  it('twentyFourMonthsAgoMonth returns YYYY-MM 24 months before now', () => {
    // 2026-06 minus 24 months = 2024-06
    expect(twentyFourMonthsAgoMonth(now)).toBe('2024-06');
  });

  it('eightQuartersAgoQuarter returns YYYY-Qn eight quarters before now', () => {
    // 2026-06 is Q2 2026; 8 quarters back = Q2 2024
    expect(eightQuartersAgoQuarter(now)).toBe('2024-Q2');
  });

  it('eightQuartersAgoQuarter wraps year boundary correctly', () => {
    // 2026-01 is Q1 2026; 8 quarters back = Q1 2024
    expect(eightQuartersAgoQuarter(new Date('2026-01-15T00:00:00Z'))).toBe('2024-Q1');
  });

  it('eightQuartersAgoQuarter handles mid-year non-aligned month', () => {
    // 2026-08 is Q3 2026; 8 quarters back = Q3 2024
    expect(eightQuartersAgoQuarter(new Date('2026-08-01T00:00:00Z'))).toBe('2024-Q3');
  });
});
