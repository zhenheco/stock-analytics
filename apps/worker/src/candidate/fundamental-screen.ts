import type { Env } from '../env';

export interface ScreenResult {
  symbol: string;
  pass: boolean;
  nodata: boolean;
  note: string;
}

export interface ScreenPolicy {
  enabled: boolean;
  roeMin: number;
  gmDeclineQuarters: number;
  revenueYoyMin: number;
  perPercentileMax: number;
}

// Configurable financial-sector match (Decision D2). universe.industry for
// financials is FinMind's '金融保險', which contains '金融'. One-line calibration.
const FINANCIAL_INDUSTRY_LIKE = '%金融%';

// Minimum sample for a meaningful 3-year PER percentile (Decision D1):
// ~252 trading days = 1 year. Fewer rows -> PER condition is nodata.
const MIN_PER_SAMPLE = 252;

function todayTpe(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}

export async function loadScreenPolicy(db: D1Database): Promise<ScreenPolicy> {
  const rows = await db
    .prepare(
      `SELECT key, value FROM replacement_policy
        WHERE key IN (
          'screen_enabled','screen_roe_min','screen_gm_decline_quarters',
          'screen_revenue_yoy_min','screen_per_percentile_max'
        )`,
    )
    .all<{ key: string; value: string }>();
  const v = new Map(rows.results.map((r) => [r.key, r.value]));
  return {
    enabled: (v.get('screen_enabled') ?? '1') !== '0',
    roeMin: Number(v.get('screen_roe_min') ?? '0.10'),
    gmDeclineQuarters: Number(v.get('screen_gm_decline_quarters') ?? '2'),
    revenueYoyMin: Number(v.get('screen_revenue_yoy_min') ?? '0.0'),
    perPercentileMax: Number(v.get('screen_per_percentile_max') ?? '0.60'),
  };
}

interface QuarterRow {
  quarter: string;
  gross_margin: number | null;
  roe_ttm: number | null;
}

interface MonthRow {
  month: string;
  revenue_yoy: number | null;
}

interface ValuationToday {
  per: number | null;
  dividend_yield: number | null;
  date: string;
}

function quarterSortKey(quarter: string): number {
  const [yearPart, quarterPart] = quarter.split('-Q');
  return Number(yearPart) * 10 + Number(quarterPart);
}

async function loadFinancialSymbols(
  db: D1Database,
  symbols: string[],
): Promise<Set<string>> {
  if (symbols.length === 0) return new Set();
  const placeholders = symbols.map(() => '?').join(',');
  const rows = await db
    .prepare(
      `SELECT symbol FROM universe
        WHERE symbol IN (${placeholders}) AND industry LIKE ?`,
    )
    .bind(...symbols, FINANCIAL_INDUSTRY_LIKE)
    .all<{ symbol: string }>();
  return new Set(rows.results.map((r) => r.symbol));
}

interface ScreenContext {
  isFinancial: boolean;
  quarters: QuarterRow[];
  months: MonthRow[];
  valuationToday: ValuationToday | null;
  perFraction: number | null;
  dividendMean: number | null;
}

async function loadContext(
  db: D1Database,
  symbol: string,
  isFinancial: boolean,
): Promise<ScreenContext> {
  const today = todayTpe();
  const quarters = (
    await db
      .prepare(
        `SELECT quarter, gross_margin, roe_ttm FROM fundamentals_quarterly
          WHERE symbol = ?`,
      )
      .bind(symbol)
      .all<QuarterRow>()
  ).results
    .slice()
    .sort((a, b) => quarterSortKey(b.quarter) - quarterSortKey(a.quarter));

  const months = (
    await db
      .prepare(
        `SELECT month, revenue_yoy FROM fundamentals_monthly
          WHERE symbol = ? ORDER BY month DESC LIMIT 12`,
      )
      .bind(symbol)
      .all<MonthRow>()
  ).results;

  const valuationToday = await db
    .prepare(
      `SELECT per, dividend_yield, date FROM valuation_daily
        WHERE symbol = ? AND date = ?`,
    )
    .bind(symbol, today)
    .first<ValuationToday>();

  // PER percentile over the symbol's own 3-year window (Decision D1).
  let perFraction: number | null = null;
  if (valuationToday && valuationToday.per !== null) {
    const windowStart = new Date(today);
    windowStart.setFullYear(windowStart.getFullYear() - 3);
    const startStr = windowStart.toISOString().slice(0, 10);
    const agg = await db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN per < ? THEN 1 ELSE 0 END) AS below
         FROM valuation_daily
        WHERE symbol = ? AND date >= ? AND date <= ? AND per IS NOT NULL`,
      )
      .bind(valuationToday.per, symbol, startStr, today)
      .first<{ total: number; below: number | null }>();
    if (agg && agg.total >= MIN_PER_SAMPLE) {
      perFraction = (agg.below ?? 0) / agg.total;
    }
  }

  let dividendMean: number | null = null;
  const windowStart = new Date(today);
  windowStart.setFullYear(windowStart.getFullYear() - 3);
  const startStr = windowStart.toISOString().slice(0, 10);
  const agg = await db
    .prepare(
      `SELECT AVG(dividend_yield) AS mean, COUNT(dividend_yield) AS n
       FROM valuation_daily
      WHERE symbol = ? AND date >= ? AND date <= ? AND dividend_yield IS NOT NULL`,
    )
    .bind(symbol, startStr, today)
    .first<{ mean: number | null; n: number }>();
  if (agg && agg.n > 0) dividendMean = agg.mean;

  return {
    isFinancial,
    quarters,
    months,
    valuationToday: valuationToday ?? null,
    perFraction,
    dividendMean,
  };
}

interface ConditionOutcome {
  ok: boolean;
  nodata: boolean;
  reason: string;
}

function evalRoe(ctx: ScreenContext, policy: ScreenPolicy): ConditionOutcome {
  const roe = ctx.quarters[0]?.roe_ttm ?? null;
  if (roe === null) return { ok: false, nodata: true, reason: 'ROE 缺' };
  return roe > policy.roeMin
    ? { ok: true, nodata: false, reason: '' }
    : { ok: false, nodata: false, reason: `ROE ${roe.toFixed(2)}<=${policy.roeMin}` };
}

function evalGrossMargin(ctx: ScreenContext, policy: ScreenPolicy): ConditionOutcome {
  if (ctx.isFinancial) return { ok: true, nodata: false, reason: '' };
  const n = policy.gmDeclineQuarters;
  const series = ctx.quarters
    .map((q) => q.gross_margin)
    .filter((g): g is number => g !== null)
    .slice(0, n + 1);
  if (series.length < n + 1) {
    return { ok: false, nodata: true, reason: '毛利率季數不足' };
  }
  let declining = true;
  for (let i = 0; i < n; i += 1) {
    if (!(series[i]! < series[i + 1]!)) {
      declining = false;
      break;
    }
  }
  return declining
    ? { ok: false, nodata: false, reason: `毛利率連${n}季下滑` }
    : { ok: true, nodata: false, reason: '' };
}

function evalRevenueYoy(ctx: ScreenContext, policy: ScreenPolicy): ConditionOutcome {
  const yoys = ctx.months
    .map((m) => m.revenue_yoy)
    .filter((v): v is number => v !== null)
    .slice(0, 3);
  if (yoys.length < 3) return { ok: false, nodata: true, reason: '月營收 YoY 不足 3 月' };
  const avg = yoys.reduce((a, b) => a + b, 0) / 3;
  return avg > policy.revenueYoyMin
    ? { ok: true, nodata: false, reason: '' }
    : {
        ok: false,
        nodata: false,
        reason: `近3月YoY均 ${avg.toFixed(2)}<=${policy.revenueYoyMin}`,
      };
}

function evalValuation(ctx: ScreenContext, policy: ScreenPolicy): ConditionOutcome {
  let perPass = false;
  let perNodata = false;
  if (ctx.perFraction === null) {
    perNodata = true;
  } else if (ctx.perFraction < policy.perPercentileMax) {
    perPass = true;
  }

  let yieldPass = false;
  let yieldNodata = false;
  const curYield = ctx.valuationToday?.dividend_yield ?? null;
  if (curYield === null || ctx.dividendMean === null) {
    yieldNodata = true;
  } else if (curYield > ctx.dividendMean) {
    yieldPass = true;
  }

  if (perPass || yieldPass) return { ok: true, nodata: false, reason: '' };
  if (perNodata && yieldNodata) {
    return { ok: false, nodata: true, reason: '估值資料不足(PER/殖利率)' };
  }
  return { ok: false, nodata: false, reason: '估值未過(PER 偏貴且殖利率偏低)' };
}

function screenOne(ctx: ScreenContext, symbol: string, policy: ScreenPolicy): ScreenResult {
  const roe = evalRoe(ctx, policy);
  const gm = evalGrossMargin(ctx, policy);
  const rev = evalRevenueYoy(ctx, policy);
  const val = evalValuation(ctx, policy);

  const nodataReasons: string[] = [];
  if (roe.nodata) nodataReasons.push(roe.reason);
  if (gm.nodata) nodataReasons.push(gm.reason);
  if (rev.nodata) nodataReasons.push(rev.reason);
  if (val.nodata) nodataReasons.push(val.reason);

  if (nodataReasons.length > 0) {
    return {
      symbol,
      pass: false,
      nodata: true,
      note: `資料不足: ${nodataReasons.join('、')}`,
    };
  }

  const qualityPass = roe.ok && gm.ok && rev.ok;
  const valuationPass = val.ok;
  if (qualityPass && valuationPass) {
    return { symbol, pass: true, nodata: false, note: '通過基本面閘門' };
  }

  const fails = [roe, gm, rev, val].filter((c) => !c.ok).map((c) => c.reason);
  return { symbol, pass: false, nodata: false, note: fails.join('、') };
}

export async function screenCandidates(
  env: Env,
  symbols: string[],
  policy: ScreenPolicy,
): Promise<ScreenResult[]> {
  const db = env.DB;
  const financial = await loadFinancialSymbols(db, symbols);
  const results: ScreenResult[] = [];
  for (const symbol of symbols) {
    const ctx = await loadContext(db, symbol, financial.has(symbol));
    results.push(screenOne(ctx, symbol, policy));
  }
  return results;
}
