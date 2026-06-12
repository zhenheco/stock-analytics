import type { Env } from '../env';
import { startJob, finishJob } from '../lib/job-logger';

const FINMIND_BASE = 'https://api.finmindtrade.com/api/v4/data';

interface FinMindResponse<T> {
  status: number;
  msg: string;
  data: T[];
}

export interface FetchResult {
  ok: boolean;
  symbol: string;
  rowsWritten: number;
  error: string | null;
}

// Mirror of finmind.ts:finmindFetch (that helper is not exported). Same contract:
// throws on status !== 200; callers below catch and convert to a logged failure.
async function finmindFetch<T>(
  token: string,
  dataset: string,
  stockId: string,
  startDate: string,
  endDate: string,
): Promise<T[]> {
  const url = new URL(FINMIND_BASE);
  url.searchParams.set('dataset', dataset);
  url.searchParams.set('data_id', stockId);
  url.searchParams.set('start_date', startDate);
  url.searchParams.set('end_date', endDate);

  const resp = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await resp.json()) as FinMindResponse<T>;
  if (body.status !== 200) {
    throw new Error(`FinMind API error (${body.status}): ${body.msg}`);
  }
  return body.data;
}

function todayDate(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}

// Execute prepared statements in batches of <=100 (D1 limit).
async function batchWrite(db: D1Database, stmts: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < stmts.length; i += 100) {
    await db.batch(stmts.slice(i, i + 100));
  }
}

interface FinMindPerRecord {
  stock_id: string;
  date: string;
  PER: number;
  PBR: number;
  dividend_yield: number;
}

export async function fetchValuation(
  env: Env,
  symbol: string,
  startDate: string,
): Promise<FetchResult> {
  const db = env.DB;
  const jobId = await startJob(db, `fundamentals-valuation:${symbol}`);
  try {
    const data = await finmindFetch<FinMindPerRecord>(
      env.FINMIND_TOKEN,
      'TaiwanStockPER',
      symbol,
      startDate,
      todayDate(),
    );
    const now = new Date().toISOString();
    const stmts = data.map((row) =>
      db
        .prepare(
          `INSERT INTO valuation_daily (symbol, date, per, pbr, dividend_yield, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(symbol, date) DO UPDATE SET
             per = excluded.per,
             pbr = excluded.pbr,
             dividend_yield = excluded.dividend_yield,
             fetched_at = excluded.fetched_at`,
        )
        .bind(symbol, row.date, row.PER ?? null, row.PBR ?? null, row.dividend_yield ?? null, now),
    );
    if (stmts.length > 0) await batchWrite(db, stmts);
    await finishJob(db, jobId, 'success', stmts.length);
    return { ok: true, symbol, rowsWritten: stmts.length, error: null };
  } catch (err) {
    const message = (err as Error).message;
    await finishJob(db, jobId, 'failed', 0, message);
    return { ok: false, symbol, rowsWritten: 0, error: message };
  }
}

interface FinMindRevenueRecord {
  stock_id: string;
  date: string;
  revenue: number;
  revenue_year: number;
  revenue_month: number;
}

function monthKey(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}`;
}

function priorYearMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return monthKey(y - 1, m);
}

function priorMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? monthKey(y - 1, 12) : monthKey(y, m - 1);
}

function ratioOrNull(curr: number, base: number | null | undefined): number | null {
  if (base === null || base === undefined || base === 0) return null;
  return (curr - base) / base;
}

export async function fetchMonthRevenue(
  env: Env,
  symbol: string,
  startMonth: string,
): Promise<FetchResult> {
  const db = env.DB;
  const jobId = await startJob(db, `fundamentals-revenue:${symbol}`);
  try {
    const data = await finmindFetch<FinMindRevenueRecord>(
      env.FINMIND_TOKEN,
      'TaiwanStockMonthRevenue',
      symbol,
      `${startMonth}-01`,
      todayDate(),
    );

    const batch = new Map<string, number>();
    for (const row of data) {
      batch.set(monthKey(row.revenue_year, row.revenue_month), row.revenue);
    }

    async function lookupRevenue(month: string): Promise<number | null> {
      if (batch.has(month)) return batch.get(month)!;
      const r = await db
        .prepare('SELECT revenue FROM fundamentals_monthly WHERE symbol = ? AND month = ?')
        .bind(symbol, month)
        .first<{ revenue: number }>();
      return r ? r.revenue : null;
    }

    const now = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];
    for (const row of data) {
      const month = monthKey(row.revenue_year, row.revenue_month);
      const yoy = ratioOrNull(row.revenue, await lookupRevenue(priorYearMonth(month)));
      const mom = ratioOrNull(row.revenue, await lookupRevenue(priorMonth(month)));
      stmts.push(
        db
          .prepare(
            `INSERT INTO fundamentals_monthly (symbol, month, revenue, revenue_yoy, revenue_mom, fetched_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(symbol, month) DO UPDATE SET
               revenue = excluded.revenue,
               revenue_yoy = excluded.revenue_yoy,
               revenue_mom = excluded.revenue_mom,
               fetched_at = excluded.fetched_at`,
          )
          .bind(symbol, month, row.revenue, yoy, mom, now),
      );
    }
    if (stmts.length > 0) await batchWrite(db, stmts);
    await finishJob(db, jobId, 'success', stmts.length);
    return { ok: true, symbol, rowsWritten: stmts.length, error: null };
  } catch (err) {
    const message = (err as Error).message;
    await finishJob(db, jobId, 'failed', 0, message);
    return { ok: false, symbol, rowsWritten: 0, error: message };
  }
}

export const fetchFinancialStatements = undefined as unknown as (
  env: Env,
  symbol: string,
  startQuarter: string,
) => Promise<FetchResult>;

export const fetchBalanceSheet = undefined as unknown as (
  env: Env,
  symbol: string,
  startQuarter: string,
) => Promise<FetchResult>;
