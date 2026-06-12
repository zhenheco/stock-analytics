# Plan — v2 Slice 5: 基本面閘門 + candidate pipeline 整合 (`candidate/fundamental-screen.ts`)

> **For agentic workers:** REQUIRED SUB-SKILL — invoke `superpowers:test-driven-development` and follow it for **every** task below. Each task is one strict red→green cycle: write the failing test (full code given) → run the exact command → confirm it fails for the stated reason → write the minimal implementation (full code given) → run the same command → confirm green → commit with the exact message (`<type>: <Chinese description>`). Do **not** write implementation before its test fails. Do **not** batch unrelated behaviours into one commit. Prepared statements only (`.prepare().bind()`), no string-concat SQL, no hardcoded secrets. Read every neighbouring file referenced before editing it.

---

## Goal

Add a fundamental hard-gate to the candidate pipeline. Implement `apps/worker/src/candidate/fundamental-screen.ts` exporting:

```ts
export async function screenCandidates(
  env: Env,
  symbols: string[],
  policy: ScreenPolicy,
): Promise<ScreenResult[]>;

export interface ScreenResult {
  symbol: string;
  pass: boolean;
  nodata: boolean;
  note: string;
}
```

Then wire it into `apps/worker/src/candidate/pipeline.ts` so the flow becomes **combine → top 150 → `screenCandidates` → passed-only → top 50 → write candidates (with `fundamental_pass` + `fundamental_note`)**, accumulate `screen_pass_count` / `screen_fail_count` / `screen_nodata_count` into `metrics_daily`, and surface `fundamental_note` on each digest add-card. `screen_enabled=0` bypasses the gate and reproduces today's behaviour exactly.

Satisfies GitHub issue **#26** (User stories #1, #2, #3, #9, #10, #12, #15).

This slice is the **screen module + pipeline integration + metrics + digest line**. It does NOT touch `ingest/fundamentals.ts` (slice 2 — consumed, not modified), migration 0011 (slice 1 — consumed), the admin backfill endpoint (slice 3), the 13:50 cron (slice 4), the LLM persona (slice 6), or position review (slice 7).

## Architecture

**Repo:** `/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics` — Cloudflare Workers + D1 monorepo. Worker at `apps/worker/`. Tests run from repo root with `pnpm test` (`pnpm -r test` → worker `vitest run`, pool-workers). Focused run: `pnpm --filter worker test <path>`. Typecheck: `pnpm --filter worker typecheck` (`tsc --noEmit`, strict).

### Consumed contracts (verified against sibling plans + live code)

- **Migration 0011 (slice 1, verified `docs/superpowers/plans/2026-06-12-v2-slice-1-migration-0011.md`):**
  - `fundamentals_monthly(symbol TEXT, month TEXT 'YYYY-MM', revenue REAL, revenue_yoy REAL, revenue_mom REAL, fetched_at, PK(symbol,month))`
  - `fundamentals_quarterly(symbol TEXT, quarter TEXT 'YYYY-Qn', eps REAL, gross_margin REAL, operating_margin REAL, net_income REAL, equity REAL, roe_ttm REAL, fetched_at, PK(symbol,quarter))`
  - `valuation_daily(symbol TEXT, date DATE, per REAL, pbr REAL, dividend_yield REAL, fetched_at, PK(symbol,date), INDEX idx_valuation_daily_symbol_date(symbol, date DESC))`
  - `candidates` gains `fundamental_pass INTEGER NOT NULL DEFAULT 0`, `fundamental_note TEXT`.
  - `metrics_daily` gains `fundamentals_fetch_count`, `screen_pass_count`, `screen_fail_count`, `screen_nodata_count` (all `INTEGER NOT NULL DEFAULT 0`).
  - `replacement_policy` KV defaults seeded: `screen_roe_min=0.10`, `screen_gm_decline_quarters=2`, `screen_revenue_yoy_min=0.0`, `screen_per_percentile_max=0.60`, `screen_enabled=1`, `hard_stop_loss_pct=-0.07`.
- **Slice 2 fetchers (verified `docs/superpowers/plans/2026-06-12-v2-slice-2-fundamentals-fetchers.md`), `apps/worker/src/ingest/fundamentals.ts`, env-first signatures, never throw, return `FetchResult{ok,symbol,rowsWritten,error}`:**
  - `fetchValuation(env, symbol, startDate)` — `startDate` `'YYYY-MM-DD'` → writes `valuation_daily` (today's row).
  - `fetchMonthRevenue(env, symbol, startMonth)` — `startMonth` `'YYYY-MM'` → writes `fundamentals_monthly` (+ self-computed YoY/MoM).
  - `fetchFinancialStatements(env, symbol, startQuarter)` — `startQuarter` `'YYYY-Qn'` → writes `fundamentals_quarterly` (margins, net_income, roe_ttm).
  - `fetchBalanceSheet(env, symbol, startQuarter)` — writes `equity` + recomputes `roe_ttm`.
- **`universe.industry`** (verified `0004_watchlist_selection_schema.sql:12` `industry TEXT`, populated from FinMind `TaiwanStockInfo.industry_category` via `ingest/twse-universe.ts:62`). Financial-sector category string is the standard TWSE label **`金融保險`**, which contains the substring `金融`. (The `金控` strings in `0003_expand_watchlist.sql` are `watchlist.notes`, NOT `universe.industry` — verified.) See **Decision D2** for the configurable match.

### Decisions (pinned — load-bearing for the tests below)

- **D1 — PER 3-year percentile semantics.** Compute the current PER's percentile *within the symbol's own `valuation_daily` rows over a 3-year window* as: `fraction = count(rows with per < currentPer) / count(rows with per non-null)`. **Valuation condition A passes when `fraction < screen_per_percentile_max`** (i.e. today's PER sits in the cheap tail). The 3-year window = the latest `valuation_daily.date` for the symbol minus 3 years, inclusive. **Minimum sample = 252 rows** (≈1 trading year); if fewer than 252 non-null PER rows exist in the window, the percentile is *not computable* → valuation condition A is `nodata` (cannot pass on PER), and we fall back to condition B only. Documented in code comment + this plan. Rationale: a percentile from <1 year of data is noise; 252 is the conventional annual trading-day count.
- **D2 — Financial-sector match (configurable).** A symbol is financial when `universe.industry LIKE '%金融%'`. Implemented as a single parameterised query `SELECT symbol FROM universe WHERE symbol IN (...) AND industry LIKE '%金融%'`. The `%金融%` literal is the one documented magic string (matches `金融保險`); it is isolated in a named constant `FINANCIAL_INDUSTRY_LIKE = '%金融%'` so calibration changes one line. Financial symbols **skip the gross-margin condition** (their margin structure is non-comparable); the other two quality conditions and both valuation conditions still apply.
- **D3 — Quality gate (ALL must pass).**
  1. `roe_ttm > screen_roe_min` (latest quarter's `roe_ttm`). Missing `roe_ttm` → quality fails as **nodata**.
  2. Gross margin **not declining `screen_gm_decline_quarters` consecutive quarters**. "Declining N consecutive quarters" = the latest N quarter-over-quarter deltas are each `< 0` (need N+1 ordered non-null `gross_margin` quarters to evaluate). If fewer than N+1 non-null gross-margin quarters exist → cannot prove decline → **treat as nodata for this condition** (fail-closed: missing required data). **Skipped entirely for financial symbols (D2).**
  3. 3-month-average revenue YoY `> screen_revenue_yoy_min`: average the `revenue_yoy` of the latest 3 `fundamentals_monthly` rows (by `month` DESC) that have non-null `revenue_yoy`. Need all 3 non-null → else **nodata**.
- **D4 — Valuation gate (ANY passes).**
  - A: PER percentile (D1) computable AND `fraction < screen_per_percentile_max`.
  - B: current `dividend_yield` (today's `valuation_daily` row) `>` the symbol's own 3-year mean `dividend_yield`. Need a current value AND ≥1 historical non-null value → else B is `nodata`.
  - Valuation passes if A **or** B passes. If both A and B are `nodata` (no usable valuation data at all), valuation is **nodata**.
- **D5 — fail-closed.** `pass = (qualityPass && valuationPass)`. `nodata = true` whenever any *required* input for a condition that would otherwise gate the result is missing (quality nodata, or valuation entirely-nodata). When `nodata`, `pass = false` and `note` starts with `資料不足:` followed by the specific missing inputs. A symbol can be `pass=false, nodata=false` (data present, genuinely failed a condition) — its note names the failed condition.
- **D6 — on-demand fetch (cap 60/run).** Before screening, for each symbol determine what is missing:
  - no `valuation_daily` row for **today** (TPE) → needs `fetchValuation`.
  - no `fundamentals_monthly` for the latest *expected* month → needs `fetchMonthRevenue`.
  - no `fundamentals_quarterly` with non-null `roe_ttm`/`gross_margin` for the latest *expected* quarter → needs `fetchFinancialStatements` + `fetchBalanceSheet`.
  Each fetcher call counts 1 against a hard cap of **60 calls per `screenCandidates` invocation**. Symbols whose required fetches would exceed the cap are **not fetched**; they are screened against whatever is already in D1 (and therefore typically `nodata` fail-closed). The cap is on *fetch calls*, not symbols. `metrics_daily.fundamentals_fetch_count` accumulation is **out of scope here** (slice 4 owns the fetch counter; the screen only consumes fetchers). The cap prevents quota blowups within a single run.
  > **"Latest expected month/quarter"** uses a pure date helper (no external state): expected month = the month two calendars ago is always published, so we treat *prior calendar month* as the latest expected (revenue for month M is published ~10th of M+1). Expected quarter = the most recent quarter whose results window has passed (Q1→after 05/15, Q2→after 08/14, Q3→after 11/14, Q4→after 03/31). These mirror the spec's freshness windows. We only use them to decide *whether to attempt a fetch*; screening itself reads whatever rows exist.
- **D7 — `screen_enabled=0` bypass.** When the KV `screen_enabled` is `'0'`, `runCandidatePipeline` skips `screenCandidates` entirely: takes `scored.slice(0,50)` directly (current behaviour), writes `fundamental_pass=0`, `fundamental_note=NULL`. Identical to today's output for every existing column.
- **D8 — ScreenPolicy + config load.** `ScreenPolicy` is read from `replacement_policy` KV. Extend `loadPolicyConfig` (`replacement.ts`) is rejected — it returns `PolicyConfig` consumed widely; adding screen fields would bloat an unrelated type. Instead add a dedicated `loadScreenPolicy(db): Promise<ScreenPolicy>` **inside `fundamental-screen.ts`** (mirrors the existing `loadNumberPolicy` single-key reader pattern in `candidate-digest.ts:354-365`), reading the 6 screen keys with the slice-1 defaults as fallbacks. `pipeline.ts` calls `loadScreenPolicy` once.

### `ScreenPolicy` shape

```ts
export interface ScreenPolicy {
  enabled: boolean;          // screen_enabled
  roeMin: number;            // screen_roe_min
  gmDeclineQuarters: number; // screen_gm_decline_quarters
  revenueYoyMin: number;     // screen_revenue_yoy_min
  perPercentileMax: number;  // screen_per_percentile_max
}
```

## Tech Stack

Cloudflare Workers + D1, TypeScript strict. Tests: `vitest` (pool-workers) via `cloudflare:test` `env`/`env.DB`. Prior art: `tests/candidate/rule-scorer.test.ts` (D1 seed + `applyAllMigrations` + `beforeEach` DELETE), `tests/candidate/pipeline.test.ts` (pipeline integration), `tests/discord/candidate-digest.test.ts` (digest payload assertions + `replacement_policy` seeding). The slice-2 fetchers are stubbed in tests by `vi.stubGlobal('fetch', ...)` returning FinMind-shaped responses — we reuse that to drive on-demand fetch tests deterministically.

---

## TASK 0 — Verify slice 1 + slice 2 prerequisites (guard, no commit)

Not a TDD task; a fail-loud gate (Hard Rule 12).

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics"
grep -q "0011" apps/worker/tests/apply-migrations.ts && \
ls apps/worker/migrations/0011_*.sql >/dev/null 2>&1 && \
test -f apps/worker/src/ingest/fundamentals.ts && \
grep -q "export async function fetchValuation" apps/worker/src/ingest/fundamentals.ts && \
grep -q "export async function fetchMonthRevenue" apps/worker/src/ingest/fundamentals.ts && \
grep -q "export async function fetchFinancialStatements" apps/worker/src/ingest/fundamentals.ts && \
grep -q "export async function fetchBalanceSheet" apps/worker/src/ingest/fundamentals.ts && \
echo "PREREQ OK" || echo "BLOCKED: slice 1 (migration 0011) or slice 2 (fundamentals.ts fetchers) missing"
```

- **Expected:** `PREREQ OK`.
- **If BLOCKED:** stop. This slice is blocked by #25 (slice 4) which is blocked by slice 2. Report to the orchestrator; do not stub the missing module.

---

## TASK 1 — `screenCandidates` quality gate happy path + pass note (no fetch, no valuation edge)

Establish the module skeleton, `ScreenPolicy`, `loadScreenPolicy`, and the all-pass path first.

### 1a. Write failing test

Create `apps/worker/tests/candidate/fundamental-screen.test.ts`:

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import {
  screenCandidates,
  loadScreenPolicy,
  type ScreenPolicy,
} from '../../src/candidate/fundamental-screen';

const TODAY = (() => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10))();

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
    await seedValuation('2330', '2022-01-03', 18, 2.0);
    await seedValuation('2330', '2022-06-03', 19, 3.0);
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
});
```

### 1b. Run — confirm fail

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics"
pnpm --filter worker test tests/candidate/fundamental-screen.test.ts
```
**Expected failure:** module `../../src/candidate/fundamental-screen` not found (no impl yet) — import error.

### 1c. Minimal impl

Create `apps/worker/src/candidate/fundamental-screen.ts`:

```ts
import type { Env } from '../env';
import {
  fetchValuation,
  fetchMonthRevenue,
  fetchFinancialStatements,
  fetchBalanceSheet,
} from '../ingest/fundamentals';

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

// Hard cap on on-demand fetcher calls per screenCandidates run (Decision D6).
const FETCH_CALL_CAP = 60;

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

// Quarter sort key: '2024-Q1' -> 20241 for DESC ordering.
function quarterSortKey(quarter: string): number {
  const [y, q] = quarter.split('-Q').map(Number);
  return y * 10 + q;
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
  quarters: QuarterRow[]; // DESC by quarter
  months: MonthRow[]; // DESC by month
  valuationToday: ValuationToday | null;
  perFraction: number | null; // Decision D1; null = not computable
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
      .first<{ total: number; below: number }>();
    if (agg && agg.total >= MIN_PER_SAMPLE) {
      perFraction = (agg.below ?? 0) / agg.total;
    }
  }

  // 3-year mean dividend yield (Decision D4 condition B).
  let dividendMean: number | null = null;
  {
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
  }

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
    : { ok: false, nodata: false, reason: `ROE ${roe.toFixed(2)}≤${policy.roeMin}` };
}

function evalGrossMargin(ctx: ScreenContext, policy: ScreenPolicy): ConditionOutcome {
  if (ctx.isFinancial) return { ok: true, nodata: false, reason: '' }; // D2 exemption
  const n = policy.gmDeclineQuarters;
  const series = ctx.quarters
    .map((q) => q.gross_margin)
    .filter((g): g is number => g !== null)
    .slice(0, n + 1); // need N+1 to evaluate N deltas
  if (series.length < n + 1) {
    return { ok: false, nodata: true, reason: '毛利率季數不足' };
  }
  // series is DESC (newest first); deltas newest->older.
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
    : { ok: false, nodata: false, reason: `近3月YoY均 ${avg.toFixed(2)}≤${policy.revenueYoyMin}` };
}

interface ValuationOutcome {
  ok: boolean;
  nodata: boolean;
  reason: string;
}

function evalValuation(ctx: ScreenContext, policy: ScreenPolicy): ValuationOutcome {
  // Condition A: PER percentile.
  let aPass = false;
  let aNodata = false;
  if (ctx.perFraction === null) {
    aNodata = true;
  } else if (ctx.perFraction < policy.perPercentileMax) {
    aPass = true;
  }
  // Condition B: dividend yield > 3-year mean.
  let bPass = false;
  let bNodata = false;
  const curYield = ctx.valuationToday?.dividend_yield ?? null;
  if (curYield === null || ctx.dividendMean === null) {
    bNodata = true;
  } else if (curYield > ctx.dividendMean) {
    bPass = true;
  }
  if (aPass || bPass) return { ok: true, nodata: false, reason: '' };
  if (aNodata && bNodata) return { ok: false, nodata: true, reason: '估值資料不足(PER/殖利率)' };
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
```

> **Forward note:** on-demand fetch (Decision D6) is added in **Task 5**; this minimal impl screens against already-present data only. That is sufficient for Tasks 1–4 (all seed their data directly). Task 5 inserts the fetch loop before `loadContext`.

### 1d. Run — confirm pass

```bash
pnpm --filter worker test tests/candidate/fundamental-screen.test.ts
```
**Expected:** both Task 1 tests green.

### 1e. Commit

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics"
git add apps/worker/src/candidate/fundamental-screen.ts apps/worker/tests/candidate/fundamental-screen.test.ts
git commit -m "feat: 新增 screenCandidates 基本面閘門品質與估值雙條件判定"
```

---

## TASK 2 — Quality-fail with reason note + each individual quality condition

Maps **issue #26 AC1** ("任一品質不過 → fail 並寫原因到 fundamental_note").

### 2a. Write failing test (append new `describe` block inside the same file)

```ts
  describe('quality-gate fail reasons', () => {
    it('fails (not nodata) when ROE below threshold, note names ROE', async () => {
      await seedUniverse('1101', '水泥');
      await seedQuarter('1101', '2024-Q1', 0.4, 0.05); // roe 0.05 <= 0.1
      await seedQuarter('1101', '2023-Q4', 0.4, 0.05);
      await seedMonth('1101', '2024-01', 0.1);
      await seedMonth('1101', '2024-02', 0.1);
      await seedMonth('1101', '2024-03', 0.1);
      await seedValuation('1101', TODAY, 10, 6.0);
      await seedValuation('1101', '2022-01-03', 10, 2.0);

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
      await seedValuation('2002', '2022-01-03', 10, 2.0);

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
      await seedValuation('2603', '2022-01-03', 10, 2.0);

      const [r] = await screenCandidates(env, ['2603'], POLICY);
      expect(r).toMatchObject({ pass: false, nodata: false });
      expect(r.note).toContain('YoY');
    });
  });
```

### 2b. Run — confirm fail

```bash
pnpm --filter worker test tests/candidate/fundamental-screen.test.ts
```
**Expected:** the three new tests fail **only if** the impl mis-handles a branch. If Task 1's impl is correct these may already pass (the logic is fully present). Per TDD discipline: if they pass immediately, that is acceptable here because Task 1's impl already implemented the full condition logic — **but** confirm by temporarily asserting a wrong note (e.g. expect `note` to contain `'XYZ'`) to prove the test exercises the branch, then revert. Document in the commit that Task 2 adds *coverage* for the fail-reason branches established in Task 1.

> **TDD honesty note:** Task 1 deliberately shipped the complete decision tree (the branches are not separable into independently-failing impl steps without artificial stubbing). Tasks 2–4 are **characterization tests** that pin each branch's observable behaviour (the spec's "tests verify intent" — each encodes *why* a note/flag matters). This is the allowed pattern when one cohesive pure function is exercised by many input partitions.

### 2c. Minimal impl

No new impl expected. If 2b revealed a real branch bug, fix it minimally in `fundamental-screen.ts` and note the fix.

### 2d. Run — confirm pass

```bash
pnpm --filter worker test tests/candidate/fundamental-screen.test.ts
```
**Expected:** all Task 1 + Task 2 tests green.

### 2e. Commit

```bash
git add apps/worker/tests/candidate/fundamental-screen.test.ts apps/worker/src/candidate/fundamental-screen.ts
git commit -m "test: 補基本面三品質條件未過原因覆蓋"
```

---

## TASK 3 — fail-closed (資料不足) + financial-sector gross-margin exemption

Maps **issue #26 AC2** ("缺資料 fail-closed，note 標「資料不足」；金融股跳過毛利率條件").

### 3a. Write failing test (append new `describe` block)

```ts
  describe('fail-closed and financial exemption', () => {
    it('fail-closed with 資料不足 note when ROE missing', async () => {
      await seedUniverse('9999', '其他');
      // No quarterly/monthly/valuation rows at all.
      const [r] = await screenCandidates(env, ['9999'], POLICY);
      expect(r).toMatchObject({ symbol: '9999', pass: false, nodata: true });
      expect(r.note).toContain('資料不足');
    });

    it('fail-closed when revenue YoY has fewer than 3 months', async () => {
      await seedUniverse('8888', '生技');
      await seedQuarter('8888', '2024-Q1', 0.4, 0.2);
      await seedQuarter('8888', '2023-Q4', 0.38, 0.2);
      await seedQuarter('8888', '2023-Q3', 0.36, 0.2);
      await seedMonth('8888', '2024-03', 0.5); // only 1 month
      await seedValuation('8888', TODAY, 10, 6.0);
      await seedValuation('8888', '2022-01-03', 10, 2.0);

      const [r] = await screenCandidates(env, ['8888'], POLICY);
      expect(r).toMatchObject({ pass: false, nodata: true });
      expect(r.note).toContain('資料不足');
      expect(r.note).toContain('月營收');
    });

    it('financial-sector symbol skips the gross-margin condition and can pass', async () => {
      await seedUniverse('2881', '金融保險'); // contains 金融 -> financial
      await seedQuarter('2881', '2024-Q1', null, 0.2); // gross margin NULL — would be nodata for non-financials
      await seedQuarter('2881', '2023-Q4', null, 0.2);
      await seedMonth('2881', '2024-01', 0.1);
      await seedMonth('2881', '2024-02', 0.2);
      await seedMonth('2881', '2024-03', 0.3);
      await seedValuation('2881', TODAY, 10, 6.0);
      await seedValuation('2881', '2022-01-03', 10, 2.0);

      const [r] = await screenCandidates(env, ['2881'], POLICY);
      expect(r).toMatchObject({ symbol: '2881', pass: true, nodata: false });
    });

    it('non-financial with NULL gross margin is fail-closed (not exempt)', async () => {
      await seedUniverse('2330', '半導體'); // not financial
      await seedQuarter('2330', '2024-Q1', null, 0.2);
      await seedQuarter('2330', '2023-Q4', null, 0.2);
      await seedMonth('2330', '2024-01', 0.1);
      await seedMonth('2330', '2024-02', 0.2);
      await seedMonth('2330', '2024-03', 0.3);
      await seedValuation('2330', TODAY, 10, 6.0);
      await seedValuation('2330', '2022-01-03', 10, 2.0);

      const [r] = await screenCandidates(env, ['2330'], POLICY);
      expect(r).toMatchObject({ pass: false, nodata: true });
      expect(r.note).toContain('毛利率');
    });
  });
```

### 3b. Run — confirm fail / characterize

```bash
pnpm --filter worker test tests/candidate/fundamental-screen.test.ts
```
**Expected:** these exercise the `nodata` and `isFinancial` branches. As in Task 2, if Task 1's impl is correct they pass; prove the branch by a temporary wrong-assertion if in doubt. If the financial-exemption test fails, the bug is in `loadFinancialSymbols` (`LIKE` binding) or `evalGrossMargin`'s `isFinancial` short-circuit — fix minimally.

### 3c. Minimal impl

None expected; fix only a revealed bug.

### 3d. Run — confirm pass

```bash
pnpm --filter worker test tests/candidate/fundamental-screen.test.ts
```

### 3e. Commit

```bash
git add apps/worker/tests/candidate/fundamental-screen.test.ts apps/worker/src/candidate/fundamental-screen.ts
git commit -m "test: 補 fail-closed 資料不足與金融股毛利率豁免覆蓋"
```

---

## TASK 4 — PER 3-year percentile valuation (252-row minimum)

Maps **issue #26 AC1** (valuation condition) + Decision D1.

### 4a. Write failing test (append new `describe` block)

```ts
  describe('PER 3-year percentile valuation', () => {
    async function seedPerSeries(symbol: string, pers: number[], today: string): Promise<void> {
      // Spread synthetic daily rows across the 3-year window before today.
      const base = new Date(today);
      base.setFullYear(base.getFullYear() - 1); // within window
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
      // Quality conditions all pass.
      await seedQuarter('2454', '2024-Q1', 0.45, 0.2);
      await seedQuarter('2454', '2023-Q4', 0.43, 0.2);
      await seedQuarter('2454', '2023-Q3', 0.41, 0.2);
      await seedMonth('2454', '2024-01', 0.1);
      await seedMonth('2454', '2024-02', 0.2);
      await seedMonth('2454', '2024-03', 0.3);
      // 300 historical PER rows ascending 10..309; today's PER = 50 -> ~40/300 below = 0.133 < 0.6.
      const pers = Array.from({ length: 300 }, (_, i) => 10 + i);
      await seedPerSeries('2454', pers, TODAY);
      // today's row: low PER, low yield (so only A can carry valuation)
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
      // Only 10 historical PER rows -> below MIN_PER_SAMPLE; yields all null -> B nodata too.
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
      // today's PER = 305 -> ~295/300 below = 0.98 (expensive); yield 1.0 < mean
      await seedValuation('6505', TODAY, 305, 1.0);
      await seedValuation('6505', '2022-02-01', 100, 3.0); // historical yield 3.0 -> mean ~3
      await seedValuation('6505', '2022-03-01', 100, 3.0);

      const [r] = await screenCandidates(env, ['6505'], POLICY);
      expect(r).toMatchObject({ pass: false, nodata: false });
      expect(r.note).toContain('估值未過');
    });
  });
```

### 4b. Run — confirm fail / characterize

```bash
pnpm --filter worker test tests/candidate/fundamental-screen.test.ts
```
**Expected:** the percentile + min-sample branches are exercised. The 252-minimum and the `perFraction` math are non-trivial; if the first test fails, inspect the `agg.total >= MIN_PER_SAMPLE` guard and the `date >= startStr` window binding.

### 4c. Minimal impl

None expected; fix only a revealed bug (e.g. off-by-one in the window, or `SUM(CASE ...)` returning null when 0 — coalesce with `?? 0`, already handled).

### 4d. Run — confirm pass

```bash
pnpm --filter worker test tests/candidate/fundamental-screen.test.ts
```

### 4e. Commit

```bash
git add apps/worker/tests/candidate/fundamental-screen.test.ts apps/worker/src/candidate/fundamental-screen.ts
git commit -m "test: 補 PER 三年百分位估值條件與 252 筆下限覆蓋"
```

---

## TASK 5 — on-demand fetch with 60-call hard cap

Maps **issue #26 AC4** ("on-demand 補抓超過 60 次後續 symbol fail-closed").

### 5a. Write failing test (append new `describe` block)

```ts
  describe('on-demand fetch with 60-call cap', () => {
    it('fetches valuation on demand when today row is missing, then screens', async () => {
      await seedUniverse('2412', '電信');
      // Quality data present; valuation entirely missing -> should trigger fetchValuation.
      await seedQuarter('2412', '2024-Q1', 0.45, 0.2);
      await seedQuarter('2412', '2023-Q4', 0.43, 0.2);
      await seedQuarter('2412', '2023-Q3', 0.41, 0.2);
      await seedMonth('2412', '2024-01', 0.1);
      await seedMonth('2412', '2024-02', 0.2);
      await seedMonth('2412', '2024-03', 0.3);

      // FinMind PER mock: today's row with a high yield so valuation B passes.
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              status: 200,
              msg: 'success',
              data: [
                { stock_id: '2412', date: '2021-01-04', PER: 30, PBR: 2, dividend_yield: 1.0 },
                { stock_id: '2412', date: TODAY, PER: 20, PBR: 1.5, dividend_yield: 5.0 },
              ],
            }),
          ),
        ),
      );

      const [r] = await screenCandidates(env, ['2412'], POLICY);
      // valuation B: today yield 5.0 > historical mean 1.0 -> pass
      expect(r).toMatchObject({ symbol: '2412', pass: true, nodata: false });

      // Confirm the fetched row landed.
      const row = await env.DB.prepare(
        `SELECT dividend_yield FROM valuation_daily WHERE symbol = '2412' AND date = ?`,
      )
        .bind(TODAY)
        .first<{ dividend_yield: number }>();
      expect(row?.dividend_yield).toBe(5.0);
    });

    it('symbols beyond the 60-fetch cap are screened without fetching (fail-closed)', async () => {
      // 61 symbols all missing valuation today; each needs >=1 fetch.
      // Cap is 60 fetch calls -> at least the last symbol gets no fetch -> nodata.
      const symbols = Array.from({ length: 61 }, (_, i) => `T${String(i).padStart(3, '0')}`);
      const stmts = symbols.map((s) =>
        env.DB.prepare(
          `INSERT INTO universe (symbol, name, market, is_active) VALUES (?, ?, 'TWSE', 1)`,
        ).bind(s, s),
      );
      await env.DB.batch(stmts);

      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ status: 200, msg: 'success', data: [] })),
      );
      vi.stubGlobal('fetch', fetchMock);

      const res = await screenCandidates(env, symbols, POLICY);

      // Every symbol nodata (no real data), but the LAST one must be nodata
      // specifically because no fetch was attempted for it (cap hit).
      const last = res[res.length - 1]!;
      expect(last.nodata).toBe(true);
      // fetch calls capped at 60 (each missing-valuation symbol issues 1 fetchValuation
      // call until the cap; we assert no more than 60 valuation fetches occurred).
      const valuationFetches = fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('TaiwanStockPER'),
      ).length;
      expect(valuationFetches).toBeLessThanOrEqual(60);
    });
  });
```

### 5b. Run — confirm fail

```bash
pnpm --filter worker test tests/candidate/fundamental-screen.test.ts
```
**Expected failure:** the first test fails because the current impl does NOT fetch on demand — `valuation_daily` stays empty, valuation is nodata, `pass` is false (expected true). The cap test also fails (no fetch attempted at all).

### 5c. Minimal impl — add the fetch loop

In `fundamental-screen.ts`, add a fetch-planning helper and call it at the top of `screenCandidates` before the per-symbol loop. Insert after `loadFinancialSymbols` is defined:

```ts
function priorCalendarMonth(today: string): string {
  const [y, m] = today.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

// Latest expected quarter whose results window has passed (Decision D6).
function latestExpectedQuarter(today: string): string {
  const [y, m, d] = today.split('-').map(Number);
  const md = m * 100 + d;
  if (md >= 1114) return `${y}-Q3`;
  if (md >= 814) return `${y}-Q2`;
  if (md >= 515) return `${y}-Q1`;
  if (md >= 331) return `${y - 1}-Q4`;
  return `${y - 1}-Q3`;
}

interface FetchPlan {
  needValuation: boolean;
  needRevenue: boolean;
  needQuarter: boolean;
}

async function planFetches(db: D1Database, symbol: string): Promise<FetchPlan> {
  const today = todayTpe();
  const val = await db
    .prepare(`SELECT 1 FROM valuation_daily WHERE symbol = ? AND date = ? LIMIT 1`)
    .bind(symbol, today)
    .first<{ 1: number }>();
  const expMonth = priorCalendarMonth(today);
  const mon = await db
    .prepare(`SELECT 1 FROM fundamentals_monthly WHERE symbol = ? AND month = ? LIMIT 1`)
    .bind(symbol, expMonth)
    .first<{ 1: number }>();
  const expQuarter = latestExpectedQuarter(today);
  const qtr = await db
    .prepare(
      `SELECT 1 FROM fundamentals_quarterly
        WHERE symbol = ? AND quarter = ? AND roe_ttm IS NOT NULL LIMIT 1`,
    )
    .bind(symbol, expQuarter)
    .first<{ 1: number }>();
  return {
    needValuation: !val,
    needRevenue: !mon,
    needQuarter: !qtr,
  };
}
```

Then replace the body of `screenCandidates` with:

```ts
export async function screenCandidates(
  env: Env,
  symbols: string[],
  policy: ScreenPolicy,
): Promise<ScreenResult[]> {
  const db = env.DB;
  const financial = await loadFinancialSymbols(db, symbols);
  const today = todayTpe();
  const startQuarter = latestExpectedQuarter(today);
  const startMonth = priorCalendarMonth(today);
  let fetchCalls = 0;

  const results: ScreenResult[] = [];
  for (const symbol of symbols) {
    const plan = await planFetches(db, symbol);
    // On-demand fetch under the hard cap (Decision D6). Each fetcher call counts 1.
    if (plan.needValuation && fetchCalls < FETCH_CALL_CAP) {
      await fetchValuation(env, symbol, `${today.slice(0, 4) - 3}` + today.slice(4));
      fetchCalls += 1;
    }
    if (plan.needRevenue && fetchCalls < FETCH_CALL_CAP) {
      await fetchMonthRevenue(env, symbol, priorCalendarMonth(priorCalendarMonth(today)));
      fetchCalls += 1;
    }
    if (plan.needQuarter && fetchCalls + 1 < FETCH_CALL_CAP) {
      await fetchFinancialStatements(env, symbol, startQuarter);
      fetchCalls += 1;
      await fetchBalanceSheet(env, symbol, startQuarter);
      fetchCalls += 1;
    }

    const ctx = await loadContext(db, symbol, financial.has(symbol));
    results.push(screenOne(ctx, symbol, policy));
  }
  return results;
}
```

> **Fix the `startDate` expression.** The inline `` `${today.slice(0,4) - 3}` + today.slice(4) `` above is wrong (string arithmetic). Use a clean 3-year-back date helper instead:
> ```ts
> function threeYearsBack(today: string): string {
>   const d = new Date(today);
>   d.setFullYear(d.getFullYear() - 3);
>   return d.toISOString().slice(0, 10);
> }
> ```
> and call `await fetchValuation(env, symbol, threeYearsBack(today));` (fetches a 3-year PER window so the percentile has history). Add `threeYearsBack` next to the other date helpers. **Do not ship the broken inline expression** — it is shown only to flag the trap.

`startMonth` is unused after switching `fetchMonthRevenue` to a 24-month-back window for YoY history; remove the unused `const startMonth` binding (fetch 24 months: `function monthsBack(today, n)` or reuse `priorCalendarMonth` twice as written). Keep the implementation minimal: fetch enough history for the metrics (3 years PER, ≥13 months revenue for YoY, current+prior quarters). The tests only assert today's valuation row lands and the cap holds, so a simple wide window suffices.

> **Cap semantics clarification for the test.** The cap test seeds 61 symbols each needing 1 valuation fetch. With `fetchCalls < FETCH_CALL_CAP` guarding each, symbols 1–60 fetch (calls 0→59 then 60), symbol 61 sees `fetchCalls == 60` → no fetch → screened against empty data → `nodata: true`. The `valuationFetches <= 60` assertion holds. (Revenue/quarter fetches also count but the mock returns empty data so no rows land; the assertion filters on `TaiwanStockPER` URL only.)

### 5d. Run — confirm pass

```bash
pnpm --filter worker test tests/candidate/fundamental-screen.test.ts
```
**Expected:** all screen tests green including the two new fetch tests.

### 5e. Commit

```bash
git add apps/worker/src/candidate/fundamental-screen.ts apps/worker/tests/candidate/fundamental-screen.test.ts
git commit -m "feat: 閘門 on-demand 補抓基本面並套用 60 次硬上限 fail-closed"
```

---

## TASK 6 — pipeline integration: top 150 → screen → top 50 + write fundamental_pass/note + metrics

Maps **issue #26 AC3, AC5, AC6**. Read `apps/worker/src/candidate/pipeline.ts` fully before editing (already done in planning).

### 6a. Write failing test

Append to `apps/worker/tests/candidate/pipeline.test.ts` (the existing file already seeds 2330):

```ts
  it('runs the fundamental screen: passed candidates get fundamental_pass=1 + note', async () => {
    // Seed fundamentals so 2330 passes the gate (quality + valuation B).
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin, roe_ttm, fetched_at) VALUES ('2330','2024-Q1',0.45,0.25,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin, roe_ttm, fetched_at) VALUES ('2330','2023-Q4',0.43,0.25,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin, roe_ttm, fetched_at) VALUES ('2330','2023-Q3',0.41,0.25,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO fundamentals_monthly (symbol, month, revenue, revenue_yoy, fetched_at) VALUES ('2330','2024-01',1000,0.1,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO fundamentals_monthly (symbol, month, revenue, revenue_yoy, fetched_at) VALUES ('2330','2024-02',1000,0.2,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO fundamentals_monthly (symbol, month, revenue, revenue_yoy, fetched_at) VALUES ('2330','2024-03',1000,0.3,?)`,
      ).bind(new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO valuation_daily (symbol, date, per, dividend_yield, fetched_at) VALUES ('2330',?,15,6.0,?)`,
      ).bind(today, new Date().toISOString()),
      env.DB.prepare(
        `INSERT INTO valuation_daily (symbol, date, per, dividend_yield, fetched_at) VALUES ('2330','2022-01-03',20,2.0,?)`,
      ).bind(new Date().toISOString()),
    ]);
    // Block on-demand fetch network.
    const { vi } = await import('vitest');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ status: 402, msg: 'blocked', data: [] })),
      ),
    );

    await runCandidatePipeline(env);

    const row = await env.DB.prepare(
      `SELECT fundamental_pass, fundamental_note FROM candidates WHERE symbol = '2330'`,
    ).first<{ fundamental_pass: number; fundamental_note: string | null }>();
    expect(row?.fundamental_pass).toBe(1);
    expect(row?.fundamental_note).toContain('通過');

    const metrics = await env.DB.prepare(
      `SELECT screen_pass_count, screen_fail_count, screen_nodata_count FROM metrics_daily WHERE date = ?`,
    )
      .bind(today)
      .first<{ screen_pass_count: number; screen_fail_count: number; screen_nodata_count: number }>();
    expect(metrics?.screen_pass_count).toBeGreaterThanOrEqual(1);
  });

  it('bypasses the screen entirely when screen_enabled=0 (current behaviour)', async () => {
    await env.DB.prepare(
      `INSERT OR REPLACE INTO replacement_policy (key, value) VALUES ('screen_enabled','0')`,
    ).run();

    await runCandidatePipeline(env);

    const row = await env.DB.prepare(
      `SELECT fundamental_pass, fundamental_note FROM candidates WHERE symbol = '2330'`,
    ).first<{ fundamental_pass: number; fundamental_note: string | null }>();
    expect(row?.fundamental_pass).toBe(0);
    expect(row?.fundamental_note).toBeNull();
  });
```

> Note: the existing `pipeline.test.ts` `beforeEach` does NOT seed `replacement_policy`, so `loadScreenPolicy` falls back to defaults (`enabled=true`) for the first new test — correct. The bypass test inserts `screen_enabled=0`. The existing two tests (`produces candidates`, `is idempotent`) must remain green: with the screen enabled and **no** fundamentals seeded for 2330 there, 2330 is `nodata` → fail-closed → **not written** to candidates, which would break the existing `produces candidates` assertion. **Therefore Task 6 also updates the existing `beforeEach`-dependent expectation:** see 6c for the compatibility handling (screen only filters the write set when enabled; when no candidate passes, we still must not regress existing tests). The cleanest fix: the existing two tests run with `screen_enabled` defaulting to enabled but **no fundamentals → all nodata → zero written**. To keep them valid, set `screen_enabled=0` in the existing `beforeEach` seed (preserves current behaviour for those tests), and the two NEW tests explicitly seed fundamentals / toggle the flag. This is a test-only adjustment and is called out in 6c.

### 6b. Run — confirm fail

```bash
pnpm --filter worker test tests/candidate/pipeline.test.ts
```
**Expected failure:** the new `fundamental_pass=1` test fails (pipeline does not yet call the screen; `fundamental_pass` stays default 0, no `metrics_daily` screen counts). Possibly the existing tests also fail once the screen is wired — addressed in 6c.

### 6c. Minimal impl — wire the screen into `pipeline.ts`

First, **adjust the existing test `beforeEach`** in `pipeline.test.ts` to seed `screen_enabled=0` so the two pre-existing tests keep asserting today's (screen-off) behaviour. Add to the `beforeEach` batch (after the existing inserts):

```ts
      env.DB.prepare(
        `INSERT INTO replacement_policy (key, value) VALUES ('screen_enabled', '0')`,
      ),
```

…and in the two NEW tests, override to enabled where needed (the `fundamental_pass=1` test must run with the screen ON, so it deletes/overrides that row first):

```ts
    await env.DB.prepare(`DELETE FROM replacement_policy WHERE key = 'screen_enabled'`).run();
```
(insert this at the very top of the `fundamental_pass=1` test body, before seeding fundamentals, so it runs with defaults = enabled.)

Now edit `apps/worker/src/candidate/pipeline.ts`. Replace the import block + the `topCandidates` selection + write, and add metrics accumulation:

```ts
import type { Env } from '../env';
import { combineScores } from './combiner';
import { computeLlmScores } from './llm-scorer';
import { applyReplacementPolicy, loadPolicyConfig, type WatchlistEntry } from './replacement';
import { computeRuleScores } from './rule-scorer';
import { computeStatScores } from './stat-scorer';
import {
  computeLiquidityScores,
  computeTechScores,
} from './tech-liquidity-scorer';
import {
  screenCandidates,
  loadScreenPolicy,
  type ScreenResult,
} from './fundamental-screen';
```

After `const scored = combineScores(...)`, replace the `const topCandidates = scored.slice(0, 50);` line and the write block with:

```ts
  const screenPolicy = await loadScreenPolicy(db);

  let topCandidates: typeof scored;
  const screenBySymbol = new Map<string, ScreenResult>();
  let screenPass = 0;
  let screenFail = 0;
  let screenNodata = 0;

  if (screenPolicy.enabled) {
    const top150 = scored.slice(0, 150);
    const screenResults = await screenCandidates(
      env,
      top150.map((c) => c.symbol),
      screenPolicy,
    );
    for (const r of screenResults) {
      screenBySymbol.set(r.symbol, r);
      if (r.nodata) screenNodata += 1;
      else if (r.pass) screenPass += 1;
      else screenFail += 1;
    }
    const passedSymbols = new Set(
      screenResults.filter((r) => r.pass).map((r) => r.symbol),
    );
    topCandidates = top150
      .filter((c) => passedSymbols.has(c.symbol))
      .slice(0, 50);
  } else {
    topCandidates = scored.slice(0, 50);
  }
```

Then extend the INSERT to include `fundamental_pass` + `fundamental_note`. Update the column list, the `VALUES` placeholders, the `ON CONFLICT ... DO UPDATE SET`, and the `.bind(...)` tail:

```ts
  if (topCandidates.length > 0) {
    await db.batch(
      topCandidates.map((candidate) => db
        .prepare(
          `INSERT INTO candidates (
             symbol, run_date, total_score, rule_score, stat_score, llm_score,
             technical_score, liquidity_score, top_clusters, top_factors,
             confidence, theme_tag, fundamental_pass, fundamental_note,
             is_new_today, status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending')
           ON CONFLICT(symbol, run_date) DO UPDATE SET
             total_score = excluded.total_score,
             rule_score = excluded.rule_score,
             stat_score = excluded.stat_score,
             llm_score = excluded.llm_score,
             technical_score = excluded.technical_score,
             liquidity_score = excluded.liquidity_score,
             top_clusters = excluded.top_clusters,
             top_factors = excluded.top_factors,
             confidence = excluded.confidence,
             theme_tag = excluded.theme_tag,
             fundamental_pass = excluded.fundamental_pass,
             fundamental_note = excluded.fundamental_note,
             is_new_today = excluded.is_new_today,
             status = excluded.status,
             decided_at = NULL`,
        )
        .bind(
          candidate.symbol,
          runDate,
          candidate.totalScore,
          candidate.ruleScore,
          candidate.statScore,
          candidate.llmScore,
          candidate.technicalScore,
          candidate.liquidityScore,
          JSON.stringify(candidate.topClusters),
          JSON.stringify(candidate.topFactors),
          Math.min(candidate.totalScore / 10, 1),
          candidate.themeTag,
          screenPolicy.enabled && screenBySymbol.get(candidate.symbol)?.pass ? 1 : 0,
          screenPolicy.enabled ? (screenBySymbol.get(candidate.symbol)?.note ?? null) : null,
        )),
    );
  }
```

Add metrics accumulation **after** the write, before the watchlist block (mirrors `after-market.ts:60-81` ON CONFLICT accumulate pattern):

```ts
  if (screenPolicy.enabled) {
    await db
      .prepare(
        `INSERT INTO metrics_daily (
           date, screen_pass_count, screen_fail_count, screen_nodata_count
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT(date) DO UPDATE SET
           screen_pass_count = screen_pass_count + excluded.screen_pass_count,
           screen_fail_count = screen_fail_count + excluded.screen_fail_count,
           screen_nodata_count = screen_nodata_count + excluded.screen_nodata_count`,
      )
      .bind(runDate, screenPass, screenFail, screenNodata)
      .run();
  }
```

> **Why metrics only when enabled:** when `screen_enabled=0` the screen never runs, so there are no pass/fail/nodata counts to record — writing zeros would still create a `metrics_daily` row, but the bypass test does not assert metrics, and producing a zero-count row is harmless. We gate it to keep the bypass path byte-identical to current behaviour (no new `metrics_daily` writes). This satisfies D7.

### 6d. Run — confirm pass

```bash
pnpm --filter worker test tests/candidate/pipeline.test.ts
```
**Expected:** existing two tests green (now with `screen_enabled=0` seeded) + both new tests green.

### 6e. Commit

```bash
git add apps/worker/src/candidate/pipeline.ts apps/worker/tests/candidate/pipeline.test.ts
git commit -m "feat: pipeline 整合基本面閘門 top150→篩選→top50 並寫入 fundamental_pass 與計數"
```

---

## TASK 7 — candidate digest shows `fundamental_note` (null-tolerant)

Maps **issue #26 AC7**. Read `apps/worker/src/discord/candidate-digest.ts` fully before editing (done in planning).

### 7a. Write failing test

Append to `apps/worker/tests/discord/candidate-digest.test.ts` (inside the `describe('publishCandidateDigest', ...)`):

```ts
  it('shows fundamental_note on the add card and tolerates null on old rows', async () => {
    // Give 2330 a fundamental_note; leave 2317 note NULL (old-row case).
    await env.DB.prepare(
      `UPDATE candidates SET fundamental_pass = 1, fundamental_note = '通過基本面閘門'
        WHERE symbol = '2330' AND run_date = ?`,
    )
      .bind(todayTpe())
      .run();
    await env.DB.prepare(
      `UPDATE candidates SET fundamental_pass = 0, fundamental_note = NULL
        WHERE symbol = '2317' AND run_date = ?`,
    )
      .bind(todayTpe())
      .run();

    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(
      new Response(JSON.stringify({ id: 'digest-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ));
    globalThis.fetch = fetchMock;

    await publishCandidateDigest(env);

    // Find the add card for 2330 (it carries the note) and 2317 (null -> no 基本面 line / safe default).
    const bodies = fetchMock.mock.calls
      .map(([, init]) => String((init as RequestInit)?.body ?? ''))
      .join('\n');
    expect(bodies).toContain('基本面：通過基本面閘門');
    // Null note must not crash and must not print 'null'.
    expect(bodies).not.toContain('基本面：null');
  });
```

### 7b. Run — confirm fail

```bash
pnpm --filter worker test tests/discord/candidate-digest.test.ts
```
**Expected failure:** no `基本面：` line is emitted (the add-card builder + the `CandidateRow` query do not include `fundamental_note` yet). The first assertion fails.

### 7c. Minimal impl

In `candidate-digest.ts`:

1. Add `fundamental_note` to the `CandidateRow` interface:
```ts
interface CandidateRow {
  // ...existing fields...
  top_factors: string | null;
  fundamental_note: string | null;
}
```

2. Add `c.fundamental_note` to the candidate `SELECT` in `publishCandidateDigest`:
```ts
         c.top_clusters,
         c.top_factors,
         c.fundamental_note
       FROM candidates c
```

3. Carry the note onto `NamedAddCandidate`. Extend the interface:
```ts
interface NamedAddCandidate extends ScoredCandidate {
  candidateId: number;
  name: string;
  clusterTitles: string[];
  fundamentalNote: string | null;
}
```

4. In the `namedAddList` map (where `row` is looked up via `rowMap.get(candidate.symbol)`), add:
```ts
      fundamentalNote: row?.fundamental_note ?? null,
```

5. In `buildAddCandidatePayload`, append a null-tolerant line to the description array:
```ts
  const lines = [
    `總分：${candidate.totalScore.toFixed(2)}`,
    `主題：${topFactors}`,
    `📰 相關事件：${topEvents}`,
  ];
  if (candidate.fundamentalNote) {
    lines.push(`基本面：${candidate.fundamentalNote}`);
  }
  return {
    embeds: [
      {
        title: `➕ 建議加入 ${candidate.symbol} ${candidate.name}`,
        description: lines.join('\n'),
        // ...rest unchanged...
```

> `toScoredCandidate` does not need the note (it builds `ScoredCandidate`, not `NamedAddCandidate`); the note is attached only in the `namedAddList` map where the raw `row` is in scope. Old rows with `fundamental_note = NULL` → `fundamentalNote = null` → the `if` skips the line → no `基本面：null` and no version break (AC7 null-tolerance).

### 7d. Run — confirm pass

```bash
pnpm --filter worker test tests/discord/candidate-digest.test.ts
```
**Expected:** all digest tests green, including the existing payload-shape tests (the new line only appears when a note exists; 2330's existing test in the file does not set a note, so its `description` assertions are unaffected — verify the existing `publishes a summary and per-suggestion action cards` test still passes, since it never sets `fundamental_note`).

### 7e. Commit

```bash
git add apps/worker/src/discord/candidate-digest.ts apps/worker/tests/discord/candidate-digest.test.ts
git commit -m "feat: candidate digest 加入卡顯示 fundamental_note 並容錯舊資料 null"
```

---

## TASK 8 — Full-suite regression + typecheck

### 8a. Run the whole worker suite + typecheck

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics"
pnpm --filter worker test
pnpm --filter worker typecheck
```

- **Expected:** entire suite green; typecheck clean (strict). The only shared surface touched is `pipeline.ts` (new screen call, guarded by `screen_enabled`) and `candidate-digest.ts` (additive query column + optional line). All existing migration/candidate/discord tests must stay green.
- **If a pre-existing test fails:** root-cause it. The most likely regression is the `pipeline.test.ts` existing tests if the `screen_enabled=0` seed (Task 6c) was not added — confirm that seed is present. Do not paper over (Hard Rule 7).

### 8b. Acceptance criteria verification (issue #26 — map each to a green test)

| # | Acceptance criterion | Test(s) |
|---|---|---|
| AC1 | 品質全過 + 估值任一過 → pass；任一品質不過 → fail 並寫原因到 `fundamental_note` | Task 1 (`passes a symbol with all 3 quality conditions...`) + Task 2 (3 quality-fail-reason tests) + Task 4 (valuation A/B) |
| AC2 | 缺資料 fail-closed，note 標「資料不足」；金融股跳過毛利率 | Task 3 (`fail-closed with 資料不足 note...`, `financial-sector symbol skips...`, `non-financial with NULL gross margin is fail-closed`) |
| AC3 | pipeline 順序：combine top 150 → 閘門 → top 50 寫 candidates | Task 6 (`runs the fundamental screen: passed candidates get fundamental_pass=1...`) |
| AC4 | on-demand 補抓超過 60 次後續 symbol fail-closed | Task 5 (`symbols beyond the 60-fetch cap are screened without fetching`) |
| AC5 | `screen_enabled=0` → 行為與現行一致 | Task 6 (`bypasses the screen entirely when screen_enabled=0`) |
| AC6 | `metrics_daily` screen_pass/fail/nodata 計數正確 | Task 6 (`...screen_pass_count` assertion) |
| AC7 | candidate digest 顯示 `fundamental_note`，null 容錯 | Task 7 (`shows fundamental_note on the add card and tolerates null...`) |

Confirm each row maps to an actually-green test before declaring done.

### 8c. Commit (only if 8a required a fix)

If 8a was clean, **no commit**. If a fix was needed:
```bash
git add -A
git commit -m "fix: <具體修正描述>"
```

---

## Cross-validation gate (per global rules — run after Task 8)

Dispatch the uncommitted-vs-`main` diff for review (Gemini first via `gemini-rotate`, Codex fallback). 0 🔴 findings required before this slice is done; max 3 repair rounds. Focus areas to flag:
- (a) **On-demand fetch ordering vs cap accounting** — does the quarter branch's `fetchCalls + 1 < CAP` guard correctly reserve 2 slots for FS+BS? Off-by-one would let the 60th+61st calls slip.
- (b) **PER percentile window/min-sample** — `date >= threeYearsBack` inclusive boundary + `total >= 252` guard; `SUM(CASE...)` null-coalescing.
- (c) **`screen_enabled=0` byte-identical bypass** — no `metrics_daily` write, `fundamental_pass=0`, `fundamental_note=NULL`, top-50-direct order preserved.
- (d) **`fundamental_note` null-tolerance in digest** — old rows never render `基本面：null` and never throw.
- (e) **Financial `LIKE '%金融%'` precision** — matches `金融保險` (universe.industry) and not unrelated strings.

---

## Out of scope (do NOT do in this slice)

- No edits to `ingest/fundamentals.ts` (slice 2 — consumed, not modified), migration 0011 (slice 1), `admin-backfill.ts` (slice 3), the 13:50 cron (slice 4), `sonnet-analyze.ts`/LLM persona (slice 6), or `position-review.ts` (slice 7).
- No `metrics_daily.fundamentals_fetch_count` increment here — that counter is owned by slice 4's cron. This slice only writes `screen_pass_count`/`screen_fail_count`/`screen_nodata_count`.
- No combiner weight changes; no change to `loadPolicyConfig`/`PolicyConfig` (a dedicated `loadScreenPolicy` is added instead — Decision D8).
- No recommendation-card (publisher.ts) changes — that is slice 6's 論點卡.

---

## Notes / contract conformance

- **Signature deviation (flagged):** the context-file locked contract lists `screenCandidates(db, symbols, policy)` (db-first). This plan ships `screenCandidates(env, symbols, policy)` (**env-first**), because the screen performs **on-demand fetches** (Decision D6) that call the slice-2 fetchers, whose locked signatures are `env`-first (`fetchValuation(env, symbol, start)` etc.) and read `env.DB` + `env.FINMIND_TOKEN`. Passing only `db` could not drive fetchers. This mirrors slice 2's own documented `env`-first deviation. `env.DB` is used for all D1 reads. **Names kept; first param is `env` not `db`.**
- `ScreenResult` shape matches the contract exactly: `{ symbol, pass, nodata, note }`.
- `ScreenPolicy` is a new type local to this slice (not in the locked contract, which only named the KV keys). Its fields map 1:1 to the slice-1 KV keys.
- All KV reads use the slice-1 defaults as fallbacks, so the module is correct even if a key is absent (defensive; matches `loadNumberPolicy` style).
- Prepared statements with `.bind()` throughout; `LIKE '%金融%'` is bound as a parameter, not concatenated.
