import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import {
  fetchValuation,
  fetchMonthRevenue,
  fetchFinancialStatements,
  fetchBalanceSheet,
} from '../../src/ingest/fundamentals';

function finmindResponse(data: unknown[]): Response {
  return new Response(JSON.stringify({ status: 200, msg: 'success', data }));
}

describe('ingest/fundamentals', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(
      'DELETE FROM valuation_daily; DELETE FROM fundamentals_monthly; ' +
        'DELETE FROM fundamentals_quarterly; DELETE FROM ingest_jobs;',
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('fetchValuation', () => {
    it('parses TaiwanStockPER rows into valuation_daily', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            { stock_id: '2330', date: '2024-01-02', PER: 18.5, PBR: 5.2, dividend_yield: 2.1 },
            { stock_id: '2330', date: '2024-01-03', PER: 18.8, PBR: 5.3, dividend_yield: 2.0 },
          ]),
        ),
      );

      const res = await fetchValuation(env, '2330', '2024-01-01');
      expect(res.ok).toBe(true);
      expect(res.rowsWritten).toBe(2);
      expect(res.error).toBeNull();

      const rows = await env.DB.prepare(
        'SELECT date, per, pbr, dividend_yield FROM valuation_daily WHERE symbol = ? ORDER BY date',
      )
        .bind('2330')
        .all<{ date: string; per: number; pbr: number; dividend_yield: number }>();
      expect(rows.results).toHaveLength(2);
      expect(rows.results[0]).toMatchObject({ date: '2024-01-02', per: 18.5, pbr: 5.2, dividend_yield: 2.1 });
    });

    it('logs a success ingest_jobs row', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([{ stock_id: '2330', date: '2024-01-02', PER: 18.5, PBR: 5.2, dividend_yield: 2.1 }]),
        ),
      );
      await fetchValuation(env, '2330', '2024-01-01');
      const job = await env.DB.prepare(
        "SELECT source, status, items_fetched FROM ingest_jobs WHERE source = 'fundamentals-valuation:2330'",
      ).first<{ source: string; status: string; items_fetched: number }>();
      expect(job).toMatchObject({ status: 'success', items_fetched: 1 });
    });

    it('on FinMind error: logs failed job, returns error result, does NOT throw', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ status: 402, msg: 'request limit exceeded', data: [] })),
        ),
      );
      const res = await fetchValuation(env, '2330', '2024-01-01');
      expect(res.ok).toBe(false);
      expect(res.error).toContain('FinMind API error');
      expect(res.rowsWritten).toBe(0);

      const job = await env.DB.prepare(
        "SELECT status, error FROM ingest_jobs WHERE source = 'fundamentals-valuation:2330'",
      ).first<{ status: string; error: string }>();
      expect(job?.status).toBe('failed');
      expect(job?.error).toContain('FinMind API error');
    });
  });

  describe('fetchMonthRevenue', () => {
    it('parses month revenue and self-computes YoY/MoM within the batch', async () => {
      // Two consecutive Januaries + a December: YoY uses prior-year Jan, MoM uses prior Dec.
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            { stock_id: '2330', date: '2023-02-10', revenue: 1000, revenue_year: 2023, revenue_month: 1 },
            { stock_id: '2330', date: '2024-01-10', revenue: 1500, revenue_year: 2023, revenue_month: 12 },
            { stock_id: '2330', date: '2024-02-10', revenue: 1200, revenue_year: 2024, revenue_month: 1 },
          ]),
        ),
      );

      const res = await fetchMonthRevenue(env, '2330', '2023-01');
      expect(res.ok).toBe(true);
      expect(res.rowsWritten).toBe(3);

      const jan2024 = await env.DB.prepare(
        'SELECT month, revenue, revenue_yoy, revenue_mom FROM fundamentals_monthly WHERE symbol = ? AND month = ?',
      )
        .bind('2330', '2024-01')
        .first<{ month: string; revenue: number; revenue_yoy: number; revenue_mom: number }>();
      expect(jan2024?.revenue).toBe(1200);
      // YoY = (1200 - 1000) / 1000 = 0.2 ; MoM = (1200 - 1500) / 1500 = -0.2
      expect(jan2024?.revenue_yoy).toBeCloseTo(0.2, 6);
      expect(jan2024?.revenue_mom).toBeCloseTo(-0.2, 6);
    });

    it('uses prior-year revenue already in DB when not in the current batch', async () => {
      await env.DB.prepare(
        'INSERT INTO fundamentals_monthly (symbol, month, revenue, fetched_at) VALUES (?,?,?,?)',
      )
        .bind('2330', '2023-01', 1000, new Date().toISOString())
        .run();
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            { stock_id: '2330', date: '2024-02-10', revenue: 1300, revenue_year: 2024, revenue_month: 1 },
          ]),
        ),
      );
      await fetchMonthRevenue(env, '2330', '2024-01');
      const row = await env.DB.prepare(
        'SELECT revenue_yoy FROM fundamentals_monthly WHERE symbol = ? AND month = ?',
      )
        .bind('2330', '2024-01')
        .first<{ revenue_yoy: number }>();
      expect(row?.revenue_yoy).toBeCloseTo(0.3, 6);
    });

    it('loads prior-month comparison revenues with one query instead of one query per row', async () => {
      const now = new Date().toISOString();
      for (const [month, revenue] of [
        ['2023-02', 900],
        ['2023-03', 1000],
        ['2024-01', 1100],
      ] as const) {
        await env.DB.prepare(
          'INSERT INTO fundamentals_monthly (symbol, month, revenue, fetched_at) VALUES (?,?,?,?)',
        )
          .bind('2330', month, revenue, now)
          .run();
      }

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            { stock_id: '2330', date: '2024-03-10', revenue: 1200, revenue_year: 2024, revenue_month: 2 },
            { stock_id: '2330', date: '2024-04-10', revenue: 1400, revenue_year: 2024, revenue_month: 3 },
          ]),
        ),
      );
      const originalPrepare = env.DB.prepare.bind(env.DB);
      let comparisonSelects = 0;
      vi.spyOn(env.DB, 'prepare').mockImplementation((query: string) => {
        if (query.includes('SELECT') && query.includes('revenue') && query.includes('FROM fundamentals_monthly')) {
          comparisonSelects += 1;
        }
        return originalPrepare(query);
      });

      const res = await fetchMonthRevenue(env, '2330', '2024-02');
      expect(res.ok).toBe(true);
      expect(comparisonSelects).toBe(1);
    });

    it('NULL YoY when prior-year revenue is absent', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            { stock_id: '2330', date: '2024-02-10', revenue: 1300, revenue_year: 2024, revenue_month: 1 },
          ]),
        ),
      );
      await fetchMonthRevenue(env, '2330', '2024-01');
      const row = await env.DB.prepare(
        'SELECT revenue_yoy FROM fundamentals_monthly WHERE symbol = ? AND month = ?',
      )
        .bind('2330', '2024-01')
        .first<{ revenue_yoy: number | null }>();
      expect(row?.revenue_yoy).toBeNull();
    });

    it('on FinMind error logs failed job, returns error result, no throw', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ status: 402, msg: 'limit', data: [] })),
        ),
      );
      const res = await fetchMonthRevenue(env, '2330', '2024-01');
      expect(res.ok).toBe(false);
      const job = await env.DB.prepare(
        "SELECT status FROM ingest_jobs WHERE source = 'fundamentals-revenue:2330'",
      ).first<{ status: string }>();
      expect(job?.status).toBe('failed');
    });
  });

  describe('fetchFinancialStatements', () => {
    function fsRows(date: string, types: Record<string, number>) {
      return Object.entries(types).map(([type, value]) => ({
        stock_id: '2330',
        date,
        type,
        value,
        origin_name: type,
      }));
    }

    it('parses long-format FS into eps/gross_margin/operating_margin/net_income', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse(
            fsRows('2024-03-31', {
              Revenue: 1000,
              CostOfGoodsSold: 600,
              GrossProfit: 400,
              OperatingIncome: 250,
              IncomeAfterTaxes: 200,
              EPS: 7.7,
            }),
          ),
        ),
      );

      const res = await fetchFinancialStatements(env, '2330', '2024-Q1');
      expect(res.ok).toBe(true);
      expect(res.rowsWritten).toBe(1);

      const q = await env.DB.prepare(
        'SELECT quarter, eps, gross_margin, operating_margin, net_income FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ quarter: string; eps: number; gross_margin: number; operating_margin: number; net_income: number }>();
      expect(q?.eps).toBe(7.7);
      expect(q?.gross_margin).toBeCloseTo(0.4, 6);
      expect(q?.operating_margin).toBeCloseTo(0.25, 6);
      expect(q?.net_income).toBe(200);
    });

    it('derives gross_margin from Revenue-COGS when GrossProfit row absent', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse(
            fsRows('2024-06-30', {
              Revenue: 2000,
              CostOfGoodsSold: 1400,
              OperatingIncome: 300,
              IncomeAfterTaxes: 250,
              EPS: 9.0,
            }),
          ),
        ),
      );
      await fetchFinancialStatements(env, '2330', '2024-Q2');
      const q = await env.DB.prepare(
        'SELECT gross_margin FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q2')
        .first<{ gross_margin: number }>();
      expect(q?.gross_margin).toBeCloseTo(0.3, 6);
    });

    it('groups multiple quarter dates into separate rows', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            ...fsRows('2024-03-31', { Revenue: 1000, GrossProfit: 400, OperatingIncome: 250, IncomeAfterTaxes: 200, EPS: 7.7 }),
            ...fsRows('2024-06-30', { Revenue: 1100, GrossProfit: 440, OperatingIncome: 260, IncomeAfterTaxes: 210, EPS: 8.0 }),
          ]),
        ),
      );
      const res = await fetchFinancialStatements(env, '2330', '2024-Q1');
      expect(res.rowsWritten).toBe(2);
      const rows = await env.DB.prepare(
        'SELECT quarter FROM fundamentals_quarterly WHERE symbol = ? ORDER BY quarter',
      )
        .bind('2330')
        .all<{ quarter: string }>();
      expect(rows.results.map((r) => r.quarter)).toEqual(['2024-Q1', '2024-Q2']);
    });

    it('on FinMind error logs failed job, returns error result, no throw', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 402, msg: 'limit', data: [] }))),
      );
      const res = await fetchFinancialStatements(env, '2330', '2024-Q1');
      expect(res.ok).toBe(false);
      const job = await env.DB.prepare(
        "SELECT status FROM ingest_jobs WHERE source = 'fundamentals-financials:2330'",
      ).first<{ status: string }>();
      expect(job?.status).toBe('failed');
    });
  });

  describe('fetchBalanceSheet', () => {
    function bsRows(date: string, types: Record<string, number>) {
      return Object.entries(types).map(([type, value]) => ({ stock_id: '2330', date, type, value, origin_name: type }));
    }

    it('writes equity onto fundamentals_quarterly without clobbering FS columns', async () => {
      await env.DB.prepare(
        'INSERT INTO fundamentals_quarterly (symbol, quarter, eps, net_income, fetched_at) VALUES (?,?,?,?,?)',
      )
        .bind('2330', '2024-Q1', 7.7, 200, new Date().toISOString())
        .run();

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(finmindResponse(bsRows('2024-03-31', { Equity: 5000 }))),
      );

      const res = await fetchBalanceSheet(env, '2330', '2024-Q1');
      expect(res.ok).toBe(true);

      const q = await env.DB.prepare(
        'SELECT eps, net_income, equity FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ eps: number; net_income: number; equity: number }>();
      expect(q?.equity).toBe(5000);
      expect(q?.eps).toBe(7.7);
      expect(q?.net_income).toBe(200);
    });

    it('inserts a new quarter row when none exists', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(finmindResponse(bsRows('2024-06-30', { Equity: 5200 }))),
      );
      await fetchBalanceSheet(env, '2330', '2024-Q2');
      const q = await env.DB.prepare(
        'SELECT equity FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q2')
        .first<{ equity: number }>();
      expect(q?.equity).toBe(5200);
    });

    it('on FinMind error logs failed job, returns error result, no throw', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 402, msg: 'limit', data: [] }))),
      );
      const res = await fetchBalanceSheet(env, '2330', '2024-Q1');
      expect(res.ok).toBe(false);
      const job = await env.DB.prepare(
        "SELECT status FROM ingest_jobs WHERE source = 'fundamentals-balancesheet:2330'",
      ).first<{ status: string }>();
      expect(job?.status).toBe('failed');
    });
  });

  describe('roe_ttm computation', () => {
    async function seedQuarter(
      quarter: string,
      netIncome: number | null,
      equity: number | null,
    ) {
      await env.DB.prepare(
        'INSERT INTO fundamentals_quarterly (symbol, quarter, net_income, equity, fetched_at) VALUES (?,?,?,?,?) ' +
          'ON CONFLICT(symbol,quarter) DO UPDATE SET net_income=excluded.net_income, equity=excluded.equity',
      )
        .bind('2330', quarter, netIncome, equity, new Date().toISOString())
        .run();
    }

    it('computes roe_ttm = sum(last 4 quarters net_income) / latest equity on FS fetch', async () => {
      await seedQuarter('2023-Q2', 100, 4000);
      await seedQuarter('2023-Q3', 110, 4100);
      await seedQuarter('2023-Q4', 120, 4200);
      await seedQuarter('2024-Q1', null, 5000);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            { stock_id: '2330', date: '2024-03-31', type: 'IncomeAfterTaxes', value: 130, origin_name: 'x' },
            { stock_id: '2330', date: '2024-03-31', type: 'EPS', value: 5.0, origin_name: 'x' },
          ]),
        ),
      );

      await fetchFinancialStatements(env, '2330', '2024-Q1');

      const q = await env.DB.prepare(
        'SELECT roe_ttm FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ roe_ttm: number }>();
      expect(q?.roe_ttm).toBeCloseTo(0.092, 6);
    });

    it('computes roe_ttm on balance-sheet fetch too (equity is the completing input)', async () => {
      await seedQuarter('2023-Q2', 100, 4000);
      await seedQuarter('2023-Q3', 110, 4100);
      await seedQuarter('2023-Q4', 120, 4200);
      await seedQuarter('2024-Q1', 130, null);

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([{ stock_id: '2330', date: '2024-03-31', type: 'Equity', value: 5000, origin_name: 'x' }]),
        ),
      );

      await fetchBalanceSheet(env, '2330', '2024-Q1');

      const q = await env.DB.prepare(
        'SELECT roe_ttm FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ roe_ttm: number }>();
      expect(q?.roe_ttm).toBeCloseTo(0.092, 6);
    });

    it('roe_ttm NULL when fewer than 4 quarters of net_income', async () => {
      await seedQuarter('2023-Q4', 120, 4200);
      await seedQuarter('2024-Q1', null, 5000);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([{ stock_id: '2330', date: '2024-03-31', type: 'IncomeAfterTaxes', value: 130, origin_name: 'x' }]),
        ),
      );
      await fetchFinancialStatements(env, '2330', '2024-Q1');
      const q = await env.DB.prepare(
        'SELECT roe_ttm FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ roe_ttm: number | null }>();
      expect(q?.roe_ttm).toBeNull();
    });

    it('roe_ttm NULL when latest equity is null or 0', async () => {
      await seedQuarter('2023-Q2', 100, 4000);
      await seedQuarter('2023-Q3', 110, 4100);
      await seedQuarter('2023-Q4', 120, 4200);
      await seedQuarter('2024-Q1', null, 0);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([{ stock_id: '2330', date: '2024-03-31', type: 'IncomeAfterTaxes', value: 130, origin_name: 'x' }]),
        ),
      );
      await fetchFinancialStatements(env, '2330', '2024-Q1');
      const q = await env.DB.prepare(
        'SELECT roe_ttm FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ roe_ttm: number | null }>();
      expect(q?.roe_ttm).toBeNull();
    });

    it('clears stale roe_ttm on older quarters when their own TTM inputs are incomplete', async () => {
      await seedQuarter('2023-Q1', null, 3900);
      await seedQuarter('2023-Q2', 100, 4000);
      await seedQuarter('2023-Q3', 110, 4100);
      await seedQuarter('2023-Q4', 120, 4200);
      await seedQuarter('2024-Q1', 130, 5000);
      await env.DB.prepare(
        'UPDATE fundamentals_quarterly SET roe_ttm = ? WHERE symbol = ? AND quarter = ?',
      )
        .bind(0.99, '2330', '2023-Q3')
        .run();

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([{ stock_id: '2330', date: '2024-03-31', type: 'IncomeAfterTaxes', value: 130, origin_name: 'x' }]),
        ),
      );
      await fetchFinancialStatements(env, '2330', '2024-Q1');

      const stale = await env.DB.prepare(
        'SELECT roe_ttm FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2023-Q3')
        .first<{ roe_ttm: number | null }>();
      const latest = await env.DB.prepare(
        'SELECT roe_ttm FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ roe_ttm: number | null }>();
      expect(stale?.roe_ttm).toBeNull();
      expect(latest?.roe_ttm).toBeCloseTo(0.092, 6);
    });
  });

  describe('roe_ttm recompute failure', () => {
    it.each([
      [
        'fetchFinancialStatements',
        () => fetchFinancialStatements(env, '2330', '2024-Q1'),
        [
          { stock_id: '2330', date: '2024-03-31', type: 'IncomeAfterTaxes', value: 130, origin_name: 'x' },
        ],
      ],
      [
        'fetchBalanceSheet',
        () => fetchBalanceSheet(env, '2330', '2024-Q1'),
        [
          { stock_id: '2330', date: '2024-03-31', type: 'Equity', value: 5000, origin_name: 'x' },
        ],
      ],
    ])('%s returns ok:false with ROE recompute context when recompute fails', async (_name, run, rows) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(finmindResponse(rows)));
      const originalPrepare = env.DB.prepare.bind(env.DB);
      vi.spyOn(env.DB, 'prepare').mockImplementation((query: string) => {
        if (query.includes('SELECT quarter, net_income, equity FROM fundamentals_quarterly')) {
          throw new Error('recompute unavailable');
        }
        return originalPrepare(query);
      });

      const res = await run();
      expect(res).toMatchObject({
        ok: false,
        symbol: '2330',
        rowsWritten: 0,
        error: expect.stringContaining('ROE TTM recompute failed'),
      });
      expect(res.error).toContain('recompute unavailable');
    });
  });

  describe('long-format date parsing', () => {
    it.each([
      [
        'fetchFinancialStatements',
        () => fetchFinancialStatements(env, '2330', '2024-Q1'),
        [
          { stock_id: '2330', date: '2024-03-31', type: 'IncomeAfterTaxes', value: 130, origin_name: 'x' },
          { stock_id: '2330', date: '2024-13-31', type: 'IncomeAfterTaxes', value: 999, origin_name: 'x' },
        ],
      ],
      [
        'fetchBalanceSheet',
        () => fetchBalanceSheet(env, '2330', '2024-Q1'),
        [
          { stock_id: '2330', date: '2024-03-31', type: 'Equity', value: 5000, origin_name: 'x' },
          { stock_id: '2330', date: '2024-13-31', type: 'Equity', value: 9999, origin_name: 'x' },
        ],
      ],
    ])('%s skips invalid month rows and reports parse errors', async (_name, run, rows) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(finmindResponse(rows)));

      const res = await run();
      expect(res.ok).toBe(true);
      expect(res.rowsWritten).toBe(1);
      expect(res.error).toBe('parse_errors=1');

      const quarters = await env.DB.prepare(
        'SELECT quarter FROM fundamentals_quarterly WHERE symbol = ? ORDER BY quarter',
      )
        .bind('2330')
        .all<{ quarter: string }>();
      expect(quarters.results.map((row) => row.quarter)).toEqual(['2024-Q1']);
    });
  });

  describe('job startup failure', () => {
    it.each([
      ['fetchValuation', () => fetchValuation(env, '2330', '2024-01-01')],
      ['fetchMonthRevenue', () => fetchMonthRevenue(env, '2330', '2024-01')],
      ['fetchFinancialStatements', () => fetchFinancialStatements(env, '2330', '2024-Q1')],
      ['fetchBalanceSheet', () => fetchBalanceSheet(env, '2330', '2024-Q1')],
    ])('%s returns an error result instead of throwing when startJob fails', async (_name, run) => {
      vi.spyOn(env.DB, 'prepare').mockImplementation(() => {
        throw new Error('job db unavailable');
      });

      await expect(run()).resolves.toMatchObject({
        ok: false,
        symbol: '2330',
        rowsWritten: 0,
        error: 'job db unavailable',
      });
    });
  });

  describe('failure job finalization', () => {
    it.each([
      ['fetchValuation', () => fetchValuation(env, '2330', '2024-01-01')],
      ['fetchMonthRevenue', () => fetchMonthRevenue(env, '2330', '2024-01')],
      ['fetchFinancialStatements', () => fetchFinancialStatements(env, '2330', '2024-Q1')],
      ['fetchBalanceSheet', () => fetchBalanceSheet(env, '2330', '2024-Q1')],
    ])('%s still returns the original failure result when finishJob rejects', async (_name, run) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 402, msg: 'limit', data: [] }))),
      );

      const originalPrepare = env.DB.prepare.bind(env.DB);
      vi.spyOn(env.DB, 'prepare').mockImplementation((query: string) => {
        if (query.includes('UPDATE ingest_jobs SET')) {
          throw new Error('finish failed');
        }
        return originalPrepare(query);
      });

      await expect(run()).resolves.toMatchObject({
        ok: false,
        symbol: '2330',
        rowsWritten: 0,
        error: expect.stringContaining('FinMind API error'),
      });
    });
  });
});
