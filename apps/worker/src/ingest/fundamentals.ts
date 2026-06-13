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

async function finishFailedJobBestEffort(
  db: D1Database,
  jobId: number | null,
  message: string,
): Promise<void> {
  if (jobId === null) return;
  try {
    await finishJob(db, jobId, 'failed', 0, message);
  } catch {
    // Preserve the public fetcher contract: failure results should not throw.
  }
}

interface FinMindPerRecord {
  stock_id: string;
  date: string;
  PER: number;
  PBR: number;
  // FinMind dividend_yield is percentage points (0-100), not a fraction.
  dividend_yield: number;
}

export async function fetchValuation(
  env: Env,
  symbol: string,
  startDate: string,
): Promise<FetchResult> {
  const db = env.DB;
  let jobId: number | null = null;
  try {
    jobId = await startJob(db, `fundamentals-valuation:${symbol}`);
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
    await finishFailedJobBestEffort(db, jobId, message);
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

function parseMonthKey(month: string): { year: number; month: number } {
  const [yearPart, monthPart] = month.split('-');
  return { year: Number(yearPart), month: Number(monthPart) };
}

function priorYearMonth(month: string): string {
  const parsed = parseMonthKey(month);
  return monthKey(parsed.year - 1, parsed.month);
}

function priorMonth(month: string): string {
  const parsed = parseMonthKey(month);
  return parsed.month === 1
    ? monthKey(parsed.year - 1, 12)
    : monthKey(parsed.year, parsed.month - 1);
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
  let jobId: number | null = null;
  try {
    jobId = await startJob(db, `fundamentals-revenue:${symbol}`);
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

    const comparisonMonths = new Set<string>();
    for (const row of data) {
      const month = monthKey(row.revenue_year, row.revenue_month);
      comparisonMonths.add(priorYearMonth(month));
      comparisonMonths.add(priorMonth(month));
    }

    const missingComparisonMonths = [...comparisonMonths].filter((month) => !batch.has(month));
    const storedRevenues = new Map<string, number>();
    if (missingComparisonMonths.length > 0) {
      const placeholders = missingComparisonMonths.map(() => '?').join(', ');
      const rows = await db
        .prepare(
          `SELECT month, revenue FROM fundamentals_monthly
           WHERE symbol = ? AND month IN (${placeholders})`,
        )
        .bind(symbol, ...missingComparisonMonths)
        .all<{ month: string; revenue: number }>();
      for (const row of rows.results) {
        storedRevenues.set(row.month, row.revenue);
      }
    }

    function lookupRevenue(month: string): number | null {
      if (batch.has(month)) return batch.get(month)!;
      return storedRevenues.get(month) ?? null;
    }

    const now = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];
    for (const row of data) {
      const month = monthKey(row.revenue_year, row.revenue_month);
      const yoy = ratioOrNull(row.revenue, lookupRevenue(priorYearMonth(month)));
      const mom = ratioOrNull(row.revenue, lookupRevenue(priorMonth(month)));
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
    await finishFailedJobBestEffort(db, jobId, message);
    return { ok: false, symbol, rowsWritten: 0, error: message };
  }
}

interface FinMindLongRecord {
  stock_id: string;
  date: string;
  type: string;
  value: number;
  origin_name?: string;
}

export function quarterKeyFromDate(date: string): string | null {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(date);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  const q = Math.ceil(month / 3);
  return `${year}-Q${q}`;
}

function quarterStartDate(quarter: string): string {
  const [yearPart, quarterPart] = quarter.split('-Q');
  const startMonth = (Number(quarterPart) - 1) * 3 + 1;
  return `${Number(yearPart)}-${String(startMonth).padStart(2, '0')}-01`;
}

interface LongRowsByQuarter {
  byQuarter: Map<string, Map<string, number>>;
  parseErrors: number;
}

function groupLongByQuarter(data: FinMindLongRecord[]): LongRowsByQuarter {
  const out = new Map<string, Map<string, number>>();
  let parseErrors = 0;
  for (const row of data) {
    const q = quarterKeyFromDate(row.date);
    if (q === null) {
      parseErrors += 1;
      continue;
    }
    let inner = out.get(q);
    if (!inner) {
      inner = new Map<string, number>();
      out.set(q, inner);
    }
    inner.set(row.type, row.value);
  }
  return { byQuarter: out, parseErrors };
}

function parseErrorSummary(parseErrors: number): string | null {
  return parseErrors > 0 ? `parse_errors=${parseErrors}` : null;
}

function grossMargin(t: Map<string, number>): number | null {
  const revenue = t.get('Revenue');
  if (!revenue) return null;
  const gp = t.get('GrossProfit');
  if (gp !== undefined) return gp / revenue;
  const cogs = t.get('CostOfGoodsSold');
  if (cogs !== undefined) return (revenue - cogs) / revenue;
  return null;
}

function operatingMargin(t: Map<string, number>): number | null {
  const revenue = t.get('Revenue');
  const oi = t.get('OperatingIncome');
  if (!revenue || oi === undefined) return null;
  return oi / revenue;
}

export async function fetchFinancialStatements(
  env: Env,
  symbol: string,
  startQuarter: string,
): Promise<FetchResult> {
  const db = env.DB;
  let jobId: number | null = null;
  try {
    jobId = await startJob(db, `fundamentals-financials:${symbol}`);
    const data = await finmindFetch<FinMindLongRecord>(
      env.FINMIND_TOKEN,
      'TaiwanStockFinancialStatements',
      symbol,
      quarterStartDate(startQuarter),
      todayDate(),
    );
    const grouped = groupLongByQuarter(data);
    const now = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];
    for (const [quarter, t] of grouped.byQuarter) {
      const eps = t.get('EPS') ?? null;
      const netIncome = t.get('IncomeAfterTaxes') ?? null;
      stmts.push(
        db
          .prepare(
            `INSERT INTO fundamentals_quarterly
               (symbol, quarter, eps, gross_margin, operating_margin, net_income, fetched_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(symbol, quarter) DO UPDATE SET
               eps = excluded.eps,
               gross_margin = excluded.gross_margin,
               operating_margin = excluded.operating_margin,
               net_income = excluded.net_income,
               fetched_at = excluded.fetched_at`,
          )
          .bind(symbol, quarter, eps, grossMargin(t), operatingMargin(t), netIncome, now),
      );
    }
    if (stmts.length > 0) await batchWrite(db, stmts);
    await recomputeRoeTtmWithContext(db, symbol);
    await finishJob(db, jobId, 'success', stmts.length);
    return { ok: true, symbol, rowsWritten: stmts.length, error: parseErrorSummary(grouped.parseErrors) };
  } catch (err) {
    const message = (err as Error).message;
    await finishFailedJobBestEffort(db, jobId, message);
    return { ok: false, symbol, rowsWritten: 0, error: message };
  }
}

interface QuarterRow {
  quarter: string;
  net_income: number | null;
  equity: number | null;
}

function quarterSortKey(quarter: string): number {
  const [yearPart, quarterPart] = quarter.split('-Q');
  return Number(yearPart) * 10 + Number(quarterPart);
}

async function recomputeRoeTtm(db: D1Database, symbol: string): Promise<void> {
  const rows = await db
    .prepare('SELECT quarter, net_income, equity FROM fundamentals_quarterly WHERE symbol = ?')
    .bind(symbol)
    .all<QuarterRow>();
  const sorted = rows.results
    .slice()
    .sort((a, b) => quarterSortKey(a.quarter) - quarterSortKey(b.quarter));
  if (sorted.length === 0) return;

  const updates: D1PreparedStatement[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const current = sorted[i]!;
    const last4 = sorted.slice(Math.max(0, i - 3), i + 1);
    const netIncomes = last4
      .map((r) => r.net_income)
      .filter((v): v is number => v !== null && v !== undefined);

    let roe: number | null = null;
    if (last4.length === 4 && netIncomes.length === 4 && current.equity !== null && current.equity !== undefined && current.equity !== 0) {
      const sum = netIncomes.reduce((acc, v) => acc + v, 0);
      roe = sum / current.equity;
    }

    updates.push(
      db
        .prepare('UPDATE fundamentals_quarterly SET roe_ttm = ? WHERE symbol = ? AND quarter = ?')
        .bind(roe, symbol, current.quarter),
    );
  }

  await batchWrite(db, updates);
}

async function recomputeRoeTtmWithContext(db: D1Database, symbol: string): Promise<void> {
  try {
    await recomputeRoeTtm(db, symbol);
  } catch (err) {
    throw new Error(`ROE TTM recompute failed: ${(err as Error).message}`);
  }
}

export async function fetchBalanceSheet(
  env: Env,
  symbol: string,
  startQuarter: string,
): Promise<FetchResult> {
  const db = env.DB;
  let jobId: number | null = null;
  try {
    jobId = await startJob(db, `fundamentals-balancesheet:${symbol}`);
    const data = await finmindFetch<FinMindLongRecord>(
      env.FINMIND_TOKEN,
      'TaiwanStockBalanceSheet',
      symbol,
      quarterStartDate(startQuarter),
      todayDate(),
    );
    const grouped = groupLongByQuarter(data);
    const now = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];
    for (const [quarter, t] of grouped.byQuarter) {
      const equity = t.get('Equity');
      if (equity === undefined) continue;
      stmts.push(
        db
          .prepare(
            `INSERT INTO fundamentals_quarterly (symbol, quarter, equity, fetched_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(symbol, quarter) DO UPDATE SET
               equity = excluded.equity,
               fetched_at = excluded.fetched_at`,
          )
          .bind(symbol, quarter, equity, now),
      );
    }
    if (stmts.length > 0) await batchWrite(db, stmts);
    await recomputeRoeTtmWithContext(db, symbol);
    await finishJob(db, jobId, 'success', stmts.length);
    return { ok: true, symbol, rowsWritten: stmts.length, error: parseErrorSummary(grouped.parseErrors) };
  } catch (err) {
    const message = (err as Error).message;
    await finishFailedJobBestEffort(db, jobId, message);
    return { ok: false, symbol, rowsWritten: 0, error: message };
  }
}
