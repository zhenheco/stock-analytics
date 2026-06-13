import type { Env } from '../env';
import {
  fetchValuation,
  fetchMonthRevenue,
  fetchFinancialStatements,
  fetchBalanceSheet,
} from '../ingest/fundamentals';

// Earnings filing anchors (TPE month/day) and the quarter each one makes "due".
// 5/15 -> current-year Q1, 8/14 -> Q2, 11/14 -> Q3, 3/31 -> previous-year Q4 (annual).
interface EarningsAnchor {
  month: number; // 1-12
  day: number;
  quarterOf: (tpeYear: number) => string; // -> 'YYYY-Q<n>'
}

const EARNINGS_ANCHORS: EarningsAnchor[] = [
  { month: 5, day: 15, quarterOf: (y) => `${y}-Q1` },
  { month: 8, day: 14, quarterOf: (y) => `${y}-Q2` },
  { month: 11, day: 14, quarterOf: (y) => `${y}-Q3` },
  { month: 3, day: 31, quarterOf: (y) => `${y - 1}-Q4` },
];

const EARNINGS_WINDOW_DAYS = 7;
const MONTH_REVENUE_DAY_MAX = 10;

function tpeNow(): Date {
  return new Date(Date.now() + 8 * 3600_000);
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function previousMonth(tpe: Date): string {
  const year = tpe.getUTCFullYear();
  const month = tpe.getUTCMonth();
  const prev = new Date(Date.UTC(year, month - 1, 1));
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
}

function expectedQuarterForWindow(tpe: Date): string | null {
  const year = tpe.getUTCFullYear();
  const tpeMidnightMs = Date.UTC(year, tpe.getUTCMonth(), tpe.getUTCDate());
  for (const anchor of EARNINGS_ANCHORS) {
    const anchorMs = Date.UTC(year, anchor.month - 1, anchor.day);
    const diffDays = Math.abs(tpeMidnightMs - anchorMs) / 86_400_000;
    if (diffDays <= EARNINGS_WINDOW_DAYS) {
      return anchor.quarterOf(year);
    }
  }
  return null;
}

async function listWatchlistSymbols(env: Env): Promise<string[]> {
  const rows = await env.DB.prepare('SELECT symbol FROM watchlist').all<{ symbol: string }>();
  return rows.results.map((r) => r.symbol);
}

async function hasMonthRow(env: Env, symbol: string, month: string): Promise<boolean> {
  const row = await env.DB
    .prepare('SELECT 1 AS one FROM fundamentals_monthly WHERE symbol = ? AND month = ? LIMIT 1')
    .bind(symbol, month)
    .first<{ one: number }>();
  return row != null;
}

interface QuarterCompleteness {
  hasFinancialStatements: boolean;
  hasBalanceSheet: boolean;
}

async function getQuarterCompleteness(
  env: Env,
  symbol: string,
  quarter: string,
): Promise<QuarterCompleteness> {
  const row = await env.DB
    .prepare(
      'SELECT eps, net_income, equity FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ? LIMIT 1',
    )
    .bind(symbol, quarter)
    .first<{ eps: number | null; net_income: number | null; equity: number | null }>();
  return {
    hasFinancialStatements: row?.eps != null && row.net_income != null,
    hasBalanceSheet: row?.equity != null,
  };
}

async function accumulateFetchCount(env: Env, date: string, count: number): Promise<void> {
  await env.DB
    .prepare(
      `INSERT INTO metrics_daily (date, fundamentals_fetch_count)
       VALUES (?, ?)
       ON CONFLICT(date) DO UPDATE SET
         fundamentals_fetch_count = fundamentals_fetch_count + excluded.fundamentals_fetch_count`,
    )
    .bind(date, count)
    .run();
}

async function countedFetch(label: string, fn: () => Promise<unknown>): Promise<number> {
  try {
    const result = await fn();
    if (
      result &&
      typeof result === 'object' &&
      'ok' in result &&
      result.ok === false
    ) {
      console.error(`[fundamentals-refresh] ${label} failed:`, result);
      return 0;
    }
    return 1;
  } catch (err) {
    console.error(`[fundamentals-refresh] ${label} failed:`, err);
    return 0;
  }
}

export async function runFundamentalsRefresh(env: Env): Promise<void> {
  const now = tpeNow();
  const today = isoDate(now);
  const dayOfMonth = now.getUTCDate();

  const symbols = await listWatchlistSymbols(env);

  const runMonthRevenue = dayOfMonth >= 1 && dayOfMonth <= MONTH_REVENUE_DAY_MAX;
  const expectedMonth = runMonthRevenue ? previousMonth(now) : null;
  const expectedQuarter = expectedQuarterForWindow(now);

  let fetchCount = 0;

  for (const symbol of symbols) {
    fetchCount += await countedFetch(`valuation:${symbol}`, () =>
      fetchValuation(env, symbol, today),
    );

    if (expectedMonth && !(await hasMonthRow(env, symbol, expectedMonth))) {
      fetchCount += await countedFetch(`month-revenue:${symbol}:${expectedMonth}`, () =>
        fetchMonthRevenue(env, symbol, expectedMonth),
      );
    }

    if (expectedQuarter) {
      const quarterCompleteness = await getQuarterCompleteness(env, symbol, expectedQuarter);
      if (!quarterCompleteness.hasFinancialStatements) {
        fetchCount += await countedFetch(`financials:${symbol}:${expectedQuarter}`, () =>
          fetchFinancialStatements(env, symbol, expectedQuarter),
        );
      }
      if (!quarterCompleteness.hasBalanceSheet) {
        fetchCount += await countedFetch(`balance-sheet:${symbol}:${expectedQuarter}`, () =>
          fetchBalanceSheet(env, symbol, expectedQuarter),
        );
      }
    }
  }

  await accumulateFetchCount(env, today, fetchCount);
}
