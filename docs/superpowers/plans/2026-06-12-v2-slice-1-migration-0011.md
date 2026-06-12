# Plan — v2 Slice 1: Migration 0011 基本面 schema + KV 參數

> **For agentic workers:** REQUIRED SUB-SKILL — invoke `superpowers:test-driven-development` and follow it for every task below. Write the failing test first, confirm it fails for the right reason, then write the minimal migration SQL, confirm it passes, then commit. No implementation code may be written before its test exists and has been observed failing. Use prepared statements with `.bind()` everywhere (no string-concat SQL). No hardcoded secrets.

## Goal

Create `apps/worker/migrations/0011_v2_fundamentals_schema.sql` and wire it into the test harness so that:

- Three new tables exist with correct PK and indexes: `fundamentals_monthly`, `fundamentals_quarterly`, `valuation_daily`.
- `candidates` gains `fundamental_pass INTEGER NOT NULL DEFAULT 0` and `fundamental_note TEXT`.
- `recommendations` gains `thesis TEXT`, `catalysts TEXT`, `invalidation_conditions TEXT`.
- `metrics_daily` gains `fundamentals_fetch_count`, `screen_pass_count`, `screen_fail_count`, `screen_nodata_count` (all `INTEGER NOT NULL DEFAULT 0`, matching existing `metrics_daily` count-column convention).
- `replacement_policy` gains 6 KV defaults via `INSERT OR IGNORE` (rerun-safe): `screen_roe_min=0.10`, `screen_gm_decline_quarters=2`, `screen_revenue_yoy_min=0.0`, `screen_per_percentile_max=0.60`, `screen_enabled=1`, `hard_stop_loss_pct=-0.07`.
- Existing full test suite stays green.

This slice is schema + seed only. No worker logic, no fetchers, no cron. Slices 2–7 consume this schema.

## Architecture

**Repo:** `/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics` — Cloudflare Workers + D1 monorepo. Worker at `apps/worker/`. Tests run from repo root with `pnpm test` (`pnpm -r test` → worker `vitest run`, pool-workers).

**Migration conventions (verified against 0001–0010):**
- Numbered SQL files: `apps/worker/migrations/000N_<snake_description>.sql`. Next number is `0011`. Naming style matches `0010_v16_usage_loop_observability.sql` → use `0011_v2_fundamentals_schema.sql`.
- Header comment block: `-- 0011_...` + one-line purpose, optional `-- Spec:` line (matches 0004/0010).
- `CREATE TABLE` with explicit PK; `CREATE INDEX idx_<table>_<cols> ON <table>(...)`. DESC indexes are used in-repo (`0010` line 18 `CREATE INDEX ... ON candidate_digest_runs(run_date DESC)`) so `date DESC` is valid in this SQLite.
- KV seeds use `INSERT OR IGNORE INTO replacement_policy (key, value) VALUES (...)` — exactly the 0010 pattern (0010 lines 81–86), so reruns are safe and idempotent.
- All KV values are stored as TEXT strings (`replacement_policy.value TEXT NOT NULL`), so numeric defaults are quoted string literals: `'0.10'`, `'2'`, etc.

**Existing column-type conventions (verified, `0004_watchlist_selection_schema.sql`):**
- `candidates` integer flags: `INTEGER NOT NULL DEFAULT <n>` (e.g. `is_new_today INTEGER NOT NULL DEFAULT 1`, line 115). So `fundamental_pass INTEGER NOT NULL DEFAULT 0` matches. `candidates` nullable text: bare `TEXT` (e.g. `reasoning_summary TEXT`, line 112). So `fundamental_note TEXT` matches.
- `recommendations` nullable text columns are bare `TEXT` (e.g. `reasoning TEXT`, `risks TEXT`, lines 97–98). So `thesis/catalysts/invalidation_conditions TEXT` match. `catalysts` and `invalidation_conditions` will hold JSON arrays serialized by slice 6; the column type is plain `TEXT` (no JSON type in this SQLite usage).
- `metrics_daily` count columns are uniformly `INTEGER NOT NULL DEFAULT 0` (lines 156–162). So the 4 new counts use `INTEGER NOT NULL DEFAULT 0` — matches the task's "match existing metrics_daily column type conventions" requirement.

**Test harness (verified, `apps/worker/tests/apply-migrations.ts`):**
- Each migration is imported via Vite `?raw` and concatenated into `orderedMigrations`. `applyAllMigrations(db)` runs every migration through `splitSqlStatements()` (`apps/worker/src/lib/split-sql.ts`) and executes each statement with `db.prepare(stmt).run()`.
- `splitSqlStatements` strips `-- line comments`, respects single-quote string literals (including `''` escapes), and splits on `;`. It does NOT support block comments `/* */` — do not use them in the migration.
- **CRITICAL WIRING:** a new migration file is invisible to tests until it is (a) imported as `?raw` and (b) appended to the `orderedMigrations` array in `apply-migrations.ts`. This plan includes that wiring as part of the implementation step — without it the migration never runs and the new test would fail.
- Column-existence is asserted via `PRAGMA table_info(<table>)` then mapping `results` to `name` (pattern from `0007_ingest_pipeline_schema.test.ts`). Table-existence via `sqlite_master` query (pattern from `0010_usage_loop_observability.test.ts`). Index-existence via `PRAGMA index_list(<table>)` or `sqlite_master WHERE type='index'`.

**Slice-5 dependency finding (universe.industry):** Verified `universe.industry TEXT` exists (`0004_watchlist_selection_schema.sql` line 12) with index `idx_universe_industry` (line 19). The spec's assumption `universe.industry` is correct — slice 5 (金融股豁免毛利率, fail-closed screen) can read `universe.industry` directly with no rename needed. No schema change to `universe` is required in this slice.

## Tech Stack

- SQLite (Cloudflare D1) DDL.
- Vitest + `@cloudflare/vitest-pool-workers` (`cloudflare:test` `env.DB`).
- TypeScript test files under `apps/worker/tests/migrations/`.
- Test command (from repo root): `pnpm test`. Single-file run (from `apps/worker`): `pnpm exec vitest run tests/migrations/0011_fundamentals_schema.test.ts`.

---

## Task 1 — Write the failing migration test

**Sub-skill:** `superpowers:test-driven-development` (RED step).

- [ ] Create the test file `apps/worker/tests/migrations/0011_fundamentals_schema.test.ts` with the complete code below. It asserts all four acceptance criteria: 3 tables exist with correct PK/index, all ALTER columns exist, 6 KV defaults present.

```ts
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

describe('migration 0011: v2 fundamentals schema + KV params', () => {
  it('creates fundamentals_monthly, fundamentals_quarterly, valuation_daily tables', async () => {
    await applyAllMigrations(env.DB);

    const tables = await env.DB.prepare(
      `SELECT name
         FROM sqlite_master
        WHERE type = 'table'
          AND name IN (
            'fundamentals_monthly',
            'fundamentals_quarterly',
            'valuation_daily'
          )
        ORDER BY name`,
    ).all<{ name: string }>();

    expect(tables.results.map((row) => row.name)).toEqual([
      'fundamentals_monthly',
      'fundamentals_quarterly',
      'valuation_daily',
    ]);
  });

  it('fundamentals_monthly has composite PK (symbol, month) and expected columns', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(fundamentals_monthly)`,
    ).all<{ name: string; pk: number }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'symbol',
        'month',
        'revenue',
        'revenue_yoy',
        'revenue_mom',
        'fetched_at',
      ]),
    );
    // Composite PK on (symbol, month): both flagged as PK members.
    const pkCols = cols.results
      .filter((r) => r.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((r) => r.name);
    expect(pkCols).toEqual(['symbol', 'month']);
  });

  it('fundamentals_quarterly has composite PK (symbol, quarter) and expected columns', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(fundamentals_quarterly)`,
    ).all<{ name: string; pk: number }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'symbol',
        'quarter',
        'eps',
        'gross_margin',
        'operating_margin',
        'net_income',
        'equity',
        'roe_ttm',
        'fetched_at',
      ]),
    );
    const pkCols = cols.results
      .filter((r) => r.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((r) => r.name);
    expect(pkCols).toEqual(['symbol', 'quarter']);
  });

  it('valuation_daily has composite PK (symbol, date), expected columns, and a symbol+date index', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(valuation_daily)`,
    ).all<{ name: string; pk: number }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'symbol',
        'date',
        'per',
        'pbr',
        'dividend_yield',
        'fetched_at',
      ]),
    );
    const pkCols = cols.results
      .filter((r) => r.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((r) => r.name);
    expect(pkCols).toEqual(['symbol', 'date']);

    const indexes = await env.DB.prepare(
      `SELECT name
         FROM sqlite_master
        WHERE type = 'index'
          AND tbl_name = 'valuation_daily'
          AND name = 'idx_valuation_daily_symbol_date'`,
    ).all<{ name: string }>();
    expect(indexes.results.map((r) => r.name)).toEqual([
      'idx_valuation_daily_symbol_date',
    ]);
  });

  it('adds fundamental gate columns to candidates', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(candidates)`,
    ).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining(['fundamental_pass', 'fundamental_note']),
    );
  });

  it('adds thesis-card columns to recommendations', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(recommendations)`,
    ).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'thesis',
        'catalysts',
        'invalidation_conditions',
      ]),
    );
  });

  it('adds fundamentals/screen counters to metrics_daily', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(metrics_daily)`,
    ).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'fundamentals_fetch_count',
        'screen_pass_count',
        'screen_fail_count',
        'screen_nodata_count',
      ]),
    );
  });

  it('seeds the 6 v2 screen policy defaults', async () => {
    await applyAllMigrations(env.DB);

    const policies = await env.DB.prepare(
      `SELECT key, value
         FROM replacement_policy
        WHERE key IN (
          'screen_roe_min',
          'screen_gm_decline_quarters',
          'screen_revenue_yoy_min',
          'screen_per_percentile_max',
          'screen_enabled',
          'hard_stop_loss_pct'
        )
        ORDER BY key`,
    ).all<{ key: string; value: string }>();

    expect(policies.results).toEqual([
      { key: 'hard_stop_loss_pct', value: '-0.07' },
      { key: 'screen_enabled', value: '1' },
      { key: 'screen_gm_decline_quarters', value: '2' },
      { key: 'screen_per_percentile_max', value: '0.60' },
      { key: 'screen_revenue_yoy_min', value: '0.0' },
      { key: 'screen_roe_min', value: '0.10' },
    ]);
  });
});
```

> Note: the KV value assertions are exact string matches. The migration MUST insert the values exactly as `'0.10'`, `'2'`, `'0.0'`, `'0.60'`, `'1'`, `'-0.07'` so these comparisons pass. `applyAllMigrations` is memoized (single shared promise), so calling it in every `it` is safe — it applies once.

## Task 2 — Run the test and confirm it FAILS

**Sub-skill:** `superpowers:test-driven-development` (confirm RED).

- [ ] From `apps/worker`, run only the new test:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/migrations/0011_fundamentals_schema.test.ts
```

- [ ] **Expected:** the test FAILS. Because the 0011 migration file does not yet exist and is not wired into `apply-migrations.ts`, none of the new tables/columns/KV rows exist. Expect errors such as `no such table: fundamentals_monthly` (first test), empty `PRAGMA table_info` results for the new tables → `arrayContaining` assertions fail, and the policies query returning `[]` instead of the 6 rows. If the test ERRORS instead at the import line (`Cannot find module`), that also counts as red but verify it is the assertion-level failure after the file is syntactically valid — re-read Task 1 if so. Do not proceed to Task 3 until you have seen this test fail for the expected reason (missing schema), not for an unrelated reason.

## Task 3 — Write the migration SQL (minimal implementation)

**Sub-skill:** `superpowers:test-driven-development` (GREEN step).

- [ ] Create `apps/worker/migrations/0011_v2_fundamentals_schema.sql` with the complete content below. No block comments (`/* */`) — the splitter does not support them. All statements end with `;`.

```sql
-- ============================================================
-- 0011_v2_fundamentals_schema.sql
-- v2.0 投資人決策框架：基本面層 schema + 閘門 KV 參數
-- Spec: docs/superpowers/specs/2026-06-12-v2-investor-flow-design.md (Slice 1)
-- ============================================================

-- ── 月營收（FinMind TaiwanStockMonthRevenue）──
CREATE TABLE fundamentals_monthly (
  symbol TEXT NOT NULL,
  month TEXT NOT NULL,
  revenue REAL,
  revenue_yoy REAL,
  revenue_mom REAL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (symbol, month)
);

-- ── 季財報（EPS / 毛利 / 營益 / 淨利 / 權益 / ROE-TTM）──
CREATE TABLE fundamentals_quarterly (
  symbol TEXT NOT NULL,
  quarter TEXT NOT NULL,
  eps REAL,
  gross_margin REAL,
  operating_margin REAL,
  net_income REAL,
  equity REAL,
  roe_ttm REAL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (symbol, quarter)
);

-- ── 估值日頻（FinMind TaiwanStockPER：PER / PBR / 殖利率）──
CREATE TABLE valuation_daily (
  symbol TEXT NOT NULL,
  date DATE NOT NULL,
  per REAL,
  pbr REAL,
  dividend_yield REAL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (symbol, date)
);
CREATE INDEX idx_valuation_daily_symbol_date ON valuation_daily(symbol, date DESC);

-- ── candidates：基本面閘門結果 ──
ALTER TABLE candidates ADD COLUMN fundamental_pass INTEGER NOT NULL DEFAULT 0;
ALTER TABLE candidates ADD COLUMN fundamental_note TEXT;

-- ── recommendations：投資論點卡欄位（catalysts / invalidation_conditions 存 JSON array 字串）──
ALTER TABLE recommendations ADD COLUMN thesis TEXT;
ALTER TABLE recommendations ADD COLUMN catalysts TEXT;
ALTER TABLE recommendations ADD COLUMN invalidation_conditions TEXT;

-- ── metrics_daily：抓取次數 + 閘門通過率計數（沿用既有 INTEGER NOT NULL DEFAULT 0 慣例）──
ALTER TABLE metrics_daily ADD COLUMN fundamentals_fetch_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE metrics_daily ADD COLUMN screen_pass_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE metrics_daily ADD COLUMN screen_fail_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE metrics_daily ADD COLUMN screen_nodata_count INTEGER NOT NULL DEFAULT 0;

-- ── replacement_policy：v2 閘門參數預設（INSERT OR IGNORE → rerun-safe）──
INSERT OR IGNORE INTO replacement_policy (key, value) VALUES
  ('screen_roe_min', '0.10'),
  ('screen_gm_decline_quarters', '2'),
  ('screen_revenue_yoy_min', '0.0'),
  ('screen_per_percentile_max', '0.60'),
  ('screen_enabled', '1'),
  ('hard_stop_loss_pct', '-0.07');
```

- [ ] Wire the migration into the test harness `apps/worker/tests/apply-migrations.ts`. Add the `?raw` import after the 0010 import (line 13):

```ts
import usageLoopObservability from '../migrations/0010_v16_usage_loop_observability.sql?raw';
import fundamentalsSchema from '../migrations/0011_v2_fundamentals_schema.sql?raw';
```

  and append it to the end of the `orderedMigrations` array (after `usageLoopObservability,`):

```ts
const orderedMigrations = [
  migrations,
  seedMigration,
  expandWatchlist,
  watchlistSelectionSchema,
  seedFactorCatalog,
  seedPromptVersions,
  ingestPipelineSchema,
  ecmSourceIndex,
  interactiveExtensions,
  usageLoopObservability,
  fundamentalsSchema,
];
```

> Why this wiring is mandatory: `applyAllMigrations` only runs migrations present in `orderedMigrations`. Production D1 picks up `migrations/*.sql` by filename ordering via `wrangler d1 migrations apply` (the `db:migrate:*` scripts), but the vitest harness uses this explicit array. Forgetting the import/append leaves the new test red even though the SQL file is correct.

## Task 4 — Run the test and confirm it PASSES

**Sub-skill:** `superpowers:test-driven-development` (confirm GREEN).

- [ ] From `apps/worker`, run only the new test again:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/migrations/0011_fundamentals_schema.test.ts
```

- [ ] **Expected:** all 9 `it` blocks pass (3 tables exist; each of the 3 tables has the right composite PK + columns; valuation_daily index present; candidates/recommendations/metrics_daily ALTER columns present; 6 KV defaults exact-match). If any KV assertion fails, re-check the exact string literals in the migration (`'0.10'` not `'0.1'`, `'0.0'` not `'0'`, `'0.60'` not `'0.6'`, `'-0.07'`). If a PK assertion fails, confirm `PRIMARY KEY (symbol, month)` etc. is the composite table-constraint form (not a column-level `PRIMARY KEY`).

## Task 5 — Run the full test suite (regression gate)

**Sub-skill:** `superpowers:verification-before-completion`.

- [ ] From the repo root, run the entire suite to confirm no existing test broke (the new migration runs inside the shared `applyAllMigrations`, so every migration-dependent test now also applies 0011):

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && pnpm test
```

- [ ] **Expected:** full suite green, including all prior migration tests (0007, 0008, 0010, watchlist-selection) and any candidate/llm/discord tests that build on the shared DB. If a previously-green test now fails, suspect a column-name collision or an `ALTER TABLE ADD COLUMN` against a table that already has that column from an earlier migration — but per the verified schema, none of the new column names pre-exist on their target tables. Do not claim completion until you have observed this command succeed.

## Task 6 — Commit

**Sub-skill:** `superpowers:verification-before-completion` (commit only after green).

- [ ] Stage and commit exactly the three changed files. Commit message format `<type>: <Chinese description>`:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/migrations/0011_v2_fundamentals_schema.sql \
        apps/worker/tests/migrations/0011_fundamentals_schema.test.ts \
        apps/worker/tests/apply-migrations.ts && \
git commit -m "feat: 新增 migration 0011 基本面 schema 與閘門 KV 參數"
```

- [ ] Do not push or deploy in this slice (deploy/backfill is a later rollout step per spec §Further Notes). This slice ends at a green commit.

## Acceptance criteria (from issue #22)

- [ ] `fundamentals_monthly` / `fundamentals_quarterly` / `valuation_daily` exist with correct composite PK and the `valuation_daily(symbol, date DESC)` index — covered by Task 1 tests, verified in Task 4.
- [ ] `candidates`, `recommendations`, `metrics_daily` new columns exist — covered by Task 1 tests, verified in Task 4.
- [ ] `replacement_policy` contains the 6 new keys with exact default values — covered by Task 1 test, verified in Task 4.
- [ ] Existing full suite stays green — verified in Task 5 (`pnpm test`).

## Notes / contract conformance

- Contract (context file lines 33–36) specifies columns exactly as implemented: `fundamentals_monthly(symbol, month, revenue, revenue_yoy, revenue_mom, fetched_at, PK(symbol,month))`; `fundamentals_quarterly(symbol, quarter, eps, gross_margin, operating_margin, net_income, equity, roe_ttm, fetched_at, PK(symbol,quarter))`; `valuation_daily(symbol, date, per, pbr, dividend_yield, fetched_at, PK(symbol,date), INDEX symbol+date DESC)`. No deviation.
- `roe_ttm` is stored as a precomputed `REAL` column; the computation (近 4 季 net_income 合計 / 最新季 equity) belongs to slice 2's `fetchBalanceSheet`, not this migration.
- `take_profit` on `recommendations` already exists (`0001` line 94) and is retained (slice 6 stops writing it, always null). No ALTER needed here.
- `universe.industry` confirmed present — slice 5 financial-sector exemption reads it directly; no `universe` change in this slice.
