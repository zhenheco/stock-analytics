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
});
