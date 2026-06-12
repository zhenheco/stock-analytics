import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import {
  screenCandidates,
  loadScreenPolicy,
  type ScreenPolicy,
} from '../../src/candidate/fundamental-screen';

const TODAY = (() => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10))();

function monthsAgo(months: number): string {
  const d = new Date(Date.now() + 8 * 3600_000);
  d.setMonth(d.getMonth() - months);
  return d.toISOString().slice(0, 10);
}

async function seedUniverse(symbol: string, industry: string | null): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO universe (symbol, name, market, industry, is_active)
     VALUES (?, ?, 'TWSE', ?, 1)
     ON CONFLICT(symbol) DO UPDATE SET industry = excluded.industry`,
  )
    .bind(symbol, symbol, industry)
    .run();
}

async function seedQuarter(
  symbol: string,
  quarter: string,
  gross: number | null,
  roe: number | null,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin, roe_ttm, fetched_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(symbol, quarter, gross, roe, new Date().toISOString())
    .run();
}

async function seedMonth(symbol: string, month: string, yoy: number | null): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO fundamentals_monthly (symbol, month, revenue, revenue_yoy, fetched_at)
     VALUES (?, ?, 1000, ?, ?)`,
  )
    .bind(symbol, month, yoy, new Date().toISOString())
    .run();
}

async function seedValuation(
  symbol: string,
  date: string,
  per: number | null,
  yld: number | null,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO valuation_daily (symbol, date, per, dividend_yield, fetched_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(symbol, date, per, yld, new Date().toISOString())
    .run();
}

// Block all real network so on-demand fetch never hits FinMind in these
// "data already present" tests (a fetch would be a quota error / non-determinism).
function blockFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 402, msg: 'blocked in test', data: [] })),
    ),
  );
}

const POLICY: ScreenPolicy = {
  enabled: true,
  roeMin: 0.1,
  gmDeclineQuarters: 2,
  revenueYoyMin: 0.0,
  perPercentileMax: 0.6,
};

describe('screenCandidates', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(
      'DELETE FROM universe; DELETE FROM fundamentals_quarterly; ' +
        'DELETE FROM fundamentals_monthly; DELETE FROM valuation_daily; ' +
        'DELETE FROM replacement_policy; DELETE FROM ingest_jobs;',
    );
    blockFetch();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes a symbol with all 3 quality conditions + a valuation condition met', async () => {
    await seedUniverse('2330', '半導體');
    // Quality 1: roe_ttm 0.25 > 0.1
    // Quality 2: gross margin rising (0.40 -> 0.42 -> 0.45), not declining
    await seedQuarter('2330', '2023-Q3', 0.4, 0.25);
    await seedQuarter('2330', '2023-Q4', 0.42, 0.25);
    await seedQuarter('2330', '2024-Q1', 0.45, 0.25);
    // Quality 3: 3-month-avg YoY = (0.1+0.2+0.3)/3 = 0.2 > 0
    await seedMonth('2330', '2024-01', 0.1);
    await seedMonth('2330', '2024-02', 0.2);
    await seedMonth('2330', '2024-03', 0.3);
    // Valuation B: today's yield 5.0 > 3-year mean (2.0,3.0 => mean 2.5)
    await seedValuation('2330', monthsAgo(12), 18, 2.0);
    await seedValuation('2330', monthsAgo(6), 19, 3.0);
    await seedValuation('2330', TODAY, 17, 5.0);

    const res = await screenCandidates(env, ['2330'], POLICY);

    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ symbol: '2330', pass: true, nodata: false });
    expect(res[0]!.note).toContain('通過');
  });

  it('loadScreenPolicy reads KV with slice-1 defaults', async () => {
    // No KV rows seeded -> all fall back to defaults.
    const p = await loadScreenPolicy(env.DB);
    expect(p).toEqual({
      enabled: true,
      roeMin: 0.1,
      gmDeclineQuarters: 2,
      revenueYoyMin: 0.0,
      perPercentileMax: 0.6,
    });

    await env.DB.prepare(
      `INSERT INTO replacement_policy (key, value) VALUES ('screen_enabled','0')`,
    ).run();
    const p2 = await loadScreenPolicy(env.DB);
    expect(p2.enabled).toBe(false);
  });

  describe('quality-gate fail reasons', () => {
    it('fails (not nodata) when ROE below threshold, note names ROE', async () => {
      await seedUniverse('1101', '水泥');
      await seedQuarter('1101', '2024-Q1', 0.4, 0.05);
      await seedQuarter('1101', '2023-Q4', 0.4, 0.05);
      await seedQuarter('1101', '2023-Q3', 0.4, 0.05);
      await seedMonth('1101', '2024-01', 0.1);
      await seedMonth('1101', '2024-02', 0.1);
      await seedMonth('1101', '2024-03', 0.1);
      await seedValuation('1101', TODAY, 10, 6.0);
      await seedValuation('1101', monthsAgo(12), 10, 2.0);

      const [r] = await screenCandidates(env, ['1101'], POLICY);
      expect(r).toMatchObject({ symbol: '1101', pass: false, nodata: false });
      expect(r.note).toContain('ROE');
      expect(r.note).not.toContain('資料不足');
    });

    it('fails when gross margin declined gmDeclineQuarters consecutive quarters', async () => {
      await seedUniverse('2002', '鋼鐵');
      // DESC: 0.30 < 0.35 < 0.40 => declining 2 consecutive quarters newest-first
      await seedQuarter('2002', '2024-Q1', 0.3, 0.2);
      await seedQuarter('2002', '2023-Q4', 0.35, 0.2);
      await seedQuarter('2002', '2023-Q3', 0.4, 0.2);
      await seedMonth('2002', '2024-01', 0.1);
      await seedMonth('2002', '2024-02', 0.1);
      await seedMonth('2002', '2024-03', 0.1);
      await seedValuation('2002', TODAY, 10, 6.0);
      await seedValuation('2002', monthsAgo(12), 10, 2.0);

      const [r] = await screenCandidates(env, ['2002'], POLICY);
      expect(r).toMatchObject({ pass: false, nodata: false });
      expect(r.note).toContain('毛利率連2季下滑');
    });

    it('fails when 3-month-avg revenue YoY not above min', async () => {
      await seedUniverse('2603', '航運');
      await seedQuarter('2603', '2024-Q1', 0.45, 0.2);
      await seedQuarter('2603', '2023-Q4', 0.42, 0.2);
      await seedQuarter('2603', '2023-Q3', 0.4, 0.2);
      // avg YoY = (-0.1 + -0.2 + -0.3)/3 = -0.2 <= 0
      await seedMonth('2603', '2024-01', -0.1);
      await seedMonth('2603', '2024-02', -0.2);
      await seedMonth('2603', '2024-03', -0.3);
      await seedValuation('2603', TODAY, 10, 6.0);
      await seedValuation('2603', monthsAgo(12), 10, 2.0);

      const [r] = await screenCandidates(env, ['2603'], POLICY);
      expect(r).toMatchObject({ pass: false, nodata: false });
      expect(r.note).toContain('YoY');
    });
  });

  describe('fail-closed and financial exemption', () => {
    it('fail-closed with data-insufficient note when ROE missing', async () => {
      await seedUniverse('9999', '其他');
      const [r] = await screenCandidates(env, ['9999'], POLICY);
      expect(r).toMatchObject({ symbol: '9999', pass: false, nodata: true });
      expect(r.note).toContain('資料不足');
    });

    it('fail-closed when revenue YoY has fewer than 3 months', async () => {
      await seedUniverse('8888', '生技');
      await seedQuarter('8888', '2024-Q1', 0.4, 0.2);
      await seedQuarter('8888', '2023-Q4', 0.38, 0.2);
      await seedQuarter('8888', '2023-Q3', 0.36, 0.2);
      await seedMonth('8888', '2024-03', 0.5);
      await seedValuation('8888', TODAY, 10, 6.0);
      await seedValuation('8888', monthsAgo(12), 10, 2.0);

      const [r] = await screenCandidates(env, ['8888'], POLICY);
      expect(r).toMatchObject({ pass: false, nodata: true });
      expect(r.note).toContain('資料不足');
      expect(r.note).toContain('月營收');
    });

    it('financial-sector symbol skips the gross-margin condition and can pass', async () => {
      await seedUniverse('2881', '金融保險');
      await seedQuarter('2881', '2024-Q1', null, 0.2);
      await seedQuarter('2881', '2023-Q4', null, 0.2);
      await seedMonth('2881', '2024-01', 0.1);
      await seedMonth('2881', '2024-02', 0.2);
      await seedMonth('2881', '2024-03', 0.3);
      await seedValuation('2881', TODAY, 10, 6.0);
      await seedValuation('2881', monthsAgo(12), 10, 2.0);

      const [r] = await screenCandidates(env, ['2881'], POLICY);
      expect(r).toMatchObject({ symbol: '2881', pass: true, nodata: false });
    });

    it('non-financial with NULL gross margin is fail-closed (not exempt)', async () => {
      await seedUniverse('2330', '半導體');
      await seedQuarter('2330', '2024-Q1', null, 0.2);
      await seedQuarter('2330', '2023-Q4', null, 0.2);
      await seedMonth('2330', '2024-01', 0.1);
      await seedMonth('2330', '2024-02', 0.2);
      await seedMonth('2330', '2024-03', 0.3);
      await seedValuation('2330', TODAY, 10, 6.0);
      await seedValuation('2330', monthsAgo(12), 10, 2.0);

      const [r] = await screenCandidates(env, ['2330'], POLICY);
      expect(r).toMatchObject({ pass: false, nodata: true });
      expect(r.note).toContain('毛利率');
    });
  });

  describe('PER 3-year percentile valuation', () => {
    async function seedPerSeries(symbol: string, pers: number[], today: string): Promise<void> {
      const base = new Date(today);
      base.setFullYear(base.getFullYear() - 1);
      const stmts = pers.map((per, i) => {
        const d = new Date(base.getTime() + i * 24 * 3600_000).toISOString().slice(0, 10);
        return env.DB.prepare(
          `INSERT OR IGNORE INTO valuation_daily (symbol, date, per, dividend_yield, fetched_at)
           VALUES (?, ?, ?, NULL, ?)`,
        ).bind(symbol, d, per, new Date().toISOString());
      });
      await env.DB.batch(stmts);
    }

    it('passes valuation A when current PER sits below perPercentileMax of own 3-year history', async () => {
      await seedUniverse('2454', '半導體');
      await seedQuarter('2454', '2024-Q1', 0.45, 0.2);
      await seedQuarter('2454', '2023-Q4', 0.43, 0.2);
      await seedQuarter('2454', '2023-Q3', 0.41, 0.2);
      await seedMonth('2454', '2024-01', 0.1);
      await seedMonth('2454', '2024-02', 0.2);
      await seedMonth('2454', '2024-03', 0.3);
      const pers = Array.from({ length: 300 }, (_, i) => 10 + i);
      await seedPerSeries('2454', pers, TODAY);
      await seedValuation('2454', TODAY, 50, 0.0);

      const [r] = await screenCandidates(env, ['2454'], POLICY);
      expect(r).toMatchObject({ symbol: '2454', pass: true, nodata: false });
    });

    it('valuation is nodata when fewer than 252 PER rows and no usable yield', async () => {
      await seedUniverse('3008', '光電');
      await seedQuarter('3008', '2024-Q1', 0.45, 0.2);
      await seedQuarter('3008', '2023-Q4', 0.43, 0.2);
      await seedQuarter('3008', '2023-Q3', 0.41, 0.2);
      await seedMonth('3008', '2024-01', 0.1);
      await seedMonth('3008', '2024-02', 0.2);
      await seedMonth('3008', '2024-03', 0.3);
      const pers = Array.from({ length: 10 }, (_, i) => 10 + i);
      await seedPerSeries('3008', pers, TODAY);
      await seedValuation('3008', TODAY, 50, null);

      const [r] = await screenCandidates(env, ['3008'], POLICY);
      expect(r).toMatchObject({ pass: false, nodata: true });
      expect(r.note).toContain('估值資料不足');
    });

    it('fails valuation (not nodata) when PER expensive and yield below mean', async () => {
      await seedUniverse('6505', '塑膠');
      await seedQuarter('6505', '2024-Q1', 0.45, 0.2);
      await seedQuarter('6505', '2023-Q4', 0.43, 0.2);
      await seedQuarter('6505', '2023-Q3', 0.41, 0.2);
      await seedMonth('6505', '2024-01', 0.1);
      await seedMonth('6505', '2024-02', 0.2);
      await seedMonth('6505', '2024-03', 0.3);
      const pers = Array.from({ length: 300 }, (_, i) => 10 + i);
      await seedPerSeries('6505', pers, TODAY);
      await seedValuation('6505', TODAY, 305, 1.0);
      await seedValuation('6505', monthsAgo(30), 100, 3.0);
      await seedValuation('6505', monthsAgo(24), 100, 3.0);

      const [r] = await screenCandidates(env, ['6505'], POLICY);
      expect(r).toMatchObject({ pass: false, nodata: false });
      expect(r.note).toContain('估值未過');
    });
  });
});
