# Plan 1: Foundation — Watchlist 選股系統基礎層

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建立新選股系統的 DB schema、universe 候選池、sensitive_factor catalog、replacement_policy，並把既有 60 支 watchlist 標記為 pinned，避免 v1 啟動時被動態流程移除。

**Architecture:** 以 migration 為單位逐步擴充 schema，universe 資料以 FinMind `TaiwanStockInfo` dataset 匯入（與既有 ingest 模組同一技術棧），cron 月度 refresh。既有 runtime 行為不變——這一 plan 只是「把新地基蓋好」，後續 Plan 2-5 才會開始讓新系統動起來。

**Tech Stack:**
- Cloudflare Workers + D1 (SQL)
- TypeScript (strict mode)
- Vitest + `cloudflare:test` (pool workers)
- FinMind API（既有 `apps/worker/src/ingest/finmind.ts` 擴充）

**Spec reference:** `docs/superpowers/specs/2026-04-11-watchlist-selection-design.md` § 2, § 6, § 9

**Out of scope:** Stock profile LLM 結構化、stock_aliases 種子資料、sensitive_factor_mapping seed、任何 cluster/candidate/digest 邏輯。這些進 Plan 2-4。

---

## File Structure

**Create:**
- `apps/worker/migrations/0004_watchlist_selection_schema.sql` — 所有新表 schema
- `apps/worker/migrations/0005_seed_factor_catalog_and_policy.sql` — factor catalog + replacement policy seed + 既有 watchlist pin
- `apps/worker/src/ingest/twse-universe.ts` — FinMind TaiwanStockInfo fetcher + 轉換
- `apps/worker/src/crons/refresh-universe.ts` — 月度 refresh cron handler
- `apps/worker/tests/migrations/watchlist-selection-schema.test.ts` — schema smoke test
- `apps/worker/tests/ingest/twse-universe.test.ts` — universe fetcher test（fetch mock）
- `apps/worker/tests/crons/refresh-universe.test.ts` — cron handler integration test

**Modify:**
- `apps/worker/tests/apply-migrations.ts` — 新增 0004 + 0005 import
- `apps/worker/src/index.ts` — 註冊 `refresh-universe` cron handler
- `apps/worker/wrangler.toml` — 新增月度 cron trigger

---

## Task 1: 新 Schema Migration

**Files:**
- Create: `apps/worker/migrations/0004_watchlist_selection_schema.sql`

### - [ ] Step 1.1: 撰寫 schema migration

寫入 `apps/worker/migrations/0004_watchlist_selection_schema.sql`：

```sql
-- ============================================================
-- 0004_watchlist_selection_schema.sql
-- Watchlist 動態選股系統：schema 擴充
-- Spec: docs/superpowers/specs/2026-04-11-watchlist-selection-design.md
-- ============================================================

-- ── Universe：候選池全量（TWSE 上市 + TPEx 上櫃）──
CREATE TABLE universe (
  symbol TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  market TEXT NOT NULL CHECK (market IN ('TWSE', 'TPEx', 'ESB')),
  industry TEXT,
  sub_industry TEXT,
  listed_at DATETIME,
  is_active INTEGER NOT NULL DEFAULT 1,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_universe_market ON universe(market);
CREATE INDEX idx_universe_industry ON universe(industry);

-- ── Stock Profile：精簡版（Plan 2 才會有資料）──
CREATE TABLE stock_profile (
  symbol TEXT PRIMARY KEY REFERENCES universe(symbol),
  key_products TEXT,             -- JSON array
  sensitive_factors TEXT,        -- JSON array of factor_key
  profile_source TEXT,
  confidence REAL NOT NULL DEFAULT 0.5,
  last_llm_version TEXT,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ── Entity / Alias Registry ──
CREATE TABLE stock_aliases (
  alias TEXT NOT NULL,
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  alias_type TEXT NOT NULL CHECK (alias_type IN ('name', 'short', 'en', 'product', 'subsidiary')),
  confidence REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (alias, symbol)
);
CREATE INDEX idx_aliases_lookup ON stock_aliases(alias);

CREATE TABLE alias_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alias TEXT NOT NULL,
  symbol TEXT NOT NULL,
  source TEXT NOT NULL,
  suggested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at DATETIME,
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'accepted', 'rejected'))
);

-- ── Sensitive Factor Catalog & Mapping ──
CREATE TABLE sensitive_factor_catalog (
  factor_key TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  description TEXT,
  data_source TEXT,
  direction_hint TEXT
);

CREATE TABLE sensitive_factor_mapping (
  factor_key TEXT NOT NULL REFERENCES sensitive_factor_catalog(factor_key),
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  direction TEXT NOT NULL CHECK (direction IN ('positive', 'negative')),
  order_of_effect INTEGER NOT NULL DEFAULT 1,
  confidence REAL NOT NULL DEFAULT 0.8,
  source TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (factor_key, symbol, direction)
);
CREATE INDEX idx_factor_mapping_symbol ON sensitive_factor_mapping(symbol);

-- ── Event Clusters ──
CREATE TABLE event_clusters (
  id TEXT PRIMARY KEY,
  cluster_key TEXT,
  title TEXT NOT NULL,
  summary TEXT,
  event_type TEXT,
  importance REAL NOT NULL,
  mention_count INTEGER NOT NULL DEFAULT 0,
  source_diversity INTEGER NOT NULL DEFAULT 0,
  first_seen_at DATETIME NOT NULL,
  last_seen_at DATETIME NOT NULL,
  affected_factors TEXT,         -- JSON array
  llm_prompt_version TEXT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_event_clusters_last_seen ON event_clusters(last_seen_at);
CREATE INDEX idx_event_clusters_importance ON event_clusters(importance);

CREATE TABLE event_cluster_members (
  cluster_id TEXT NOT NULL REFERENCES event_clusters(id),
  source_type TEXT NOT NULL CHECK (source_type IN ('news', 'post')),
  source_id TEXT NOT NULL,
  PRIMARY KEY (cluster_id, source_type, source_id)
);

-- ── Candidates ──
CREATE TABLE candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  run_date DATE NOT NULL,
  total_score REAL NOT NULL,
  rule_score REAL NOT NULL DEFAULT 0,
  stat_score REAL NOT NULL DEFAULT 0,
  llm_score REAL NOT NULL DEFAULT 0,
  liquidity_score REAL NOT NULL DEFAULT 0,
  technical_score REAL NOT NULL DEFAULT 0,
  top_clusters TEXT,             -- JSON array
  top_factors TEXT,              -- JSON array
  reasoning_summary TEXT,
  confidence REAL NOT NULL DEFAULT 0.5,
  theme_tag TEXT,
  is_new_today INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(symbol, run_date)
);
CREATE INDEX idx_candidates_run_date ON candidates(run_date);
CREATE INDEX idx_candidates_score ON candidates(total_score);

-- ── Decision Log ──
CREATE TABLE decision_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('add', 'remove', 'pin', 'unpin', 'ignore')),
  reason_code TEXT,
  reason_text TEXT,
  candidate_id INTEGER REFERENCES candidates(id),
  actor TEXT NOT NULL DEFAULT 'user',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_decision_log_symbol ON decision_log(symbol);
CREATE INDEX idx_decision_log_created_at ON decision_log(created_at);

-- ── Replacement Policy（鍵值對）──
CREATE TABLE replacement_policy (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ── Prompt Version Registry ──
CREATE TABLE prompt_versions (
  version_key TEXT PRIMARY KEY,
  prompt_text TEXT NOT NULL,
  model TEXT NOT NULL,
  params TEXT,
  notes TEXT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ── Metrics Daily ──
CREATE TABLE metrics_daily (
  date DATE PRIMARY KEY,
  candidates_generated INTEGER NOT NULL DEFAULT 0,
  candidates_accepted INTEGER NOT NULL DEFAULT 0,
  candidates_rejected INTEGER NOT NULL DEFAULT 0,
  watchlist_size INTEGER NOT NULL DEFAULT 0,
  watchlist_churn INTEGER NOT NULL DEFAULT 0,
  llm_calls_haiku INTEGER NOT NULL DEFAULT 0,
  llm_calls_deepseek INTEGER NOT NULL DEFAULT 0,
  llm_cost_usd REAL NOT NULL DEFAULT 0,
  clusters_formed INTEGER NOT NULL DEFAULT 0,
  avg_cluster_size REAL NOT NULL DEFAULT 0,
  entity_resolution_hit_rate REAL NOT NULL DEFAULT 0,
  entity_resolution_llm_fallback INTEGER NOT NULL DEFAULT 0
);

-- ── Extend existing watchlist ──
ALTER TABLE watchlist ADD COLUMN added_reason_code TEXT;
ALTER TABLE watchlist ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE watchlist ADD COLUMN theme_tag TEXT;
ALTER TABLE watchlist ADD COLUMN confidence REAL NOT NULL DEFAULT 0.5;
ALTER TABLE watchlist ADD COLUMN last_evidence_at DATETIME;
```

### - [ ] Step 1.2: 檢查 SQL 語法

Run（D1 不接受某些 PostgreSQL 語法，先 local lint）：
```bash
cd apps/worker && cat migrations/0004_watchlist_selection_schema.sql | wrangler d1 execute DB --local --command="$(cat migrations/0004_watchlist_selection_schema.sql)" 2>&1 | tail -20
```

Expected: `✓ Executed ... commands` 或語法無錯。若出現 `near "...": syntax error`，回 Step 1.1 修正。

### - [ ] Step 1.3: Commit migration 檔

```bash
git add apps/worker/migrations/0004_watchlist_selection_schema.sql
git commit -m "feat(db): 新增 watchlist 動態選股系統 schema (migration 0004)"
```

---

## Task 2: Seed Migration — Factor Catalog + Policy + Pin 既有 watchlist

**Files:**
- Create: `apps/worker/migrations/0005_seed_factor_catalog_and_policy.sql`

### - [ ] Step 2.1: 撰寫 seed migration

寫入 `apps/worker/migrations/0005_seed_factor_catalog_and_policy.sql`：

```sql
-- ============================================================
-- 0005_seed_factor_catalog_and_policy.sql
-- Seed sensitive_factor_catalog + replacement_policy
-- Mark existing watchlist entries as is_pinned = 1
-- ============================================================

-- ── Sensitive Factor Catalog（15 個 v1 factors）──
INSERT OR IGNORE INTO sensitive_factor_catalog (factor_key, display_name, description, data_source, direction_hint) VALUES
  ('oil_price',          '原油價格',          '布蘭特 / WTI 原油報價',        'macro_feed', '上漲對能源/塑化上游正面、對航空/航運/陸運負面'),
  ('dram_spot',          'DRAM 現貨價',       'DRAMeXchange 現貨報價',        'macro_feed', '上漲對 DRAM 廠正面、對 PC/手機品牌負面'),
  ('nand_spot',          'NAND 現貨價',       'NAND Flash 現貨報價',          'macro_feed', '上漲對 SSD 廠正面、對伺服器/消費電子負面'),
  ('usd_twd',            '美元/台幣',         '央行匯率',                      'macro_feed', '台幣貶值對出口電子/紡織正面、對進口/能源/航空負面'),
  ('freight_baltic',     '波羅的海指數 BDI',  '散裝航運運價指數',              'macro_feed', '上漲對散裝航運股正面'),
  ('freight_container',  '貨櫃運價 SCFI',     '上海出口貨櫃運價',              'macro_feed', '上漲對貨櫃航運股正面'),
  ('power_rate',         '台灣電價',          '台電電價調整',                  'manual',     '上漲對用電大戶（水泥/鋼鐵/半導體）負面'),
  ('copper_lme',         '銅價 LME',          '倫敦金屬交易所銅報價',          'macro_feed', '上漲對銅箔/電線電纜上游正面'),
  ('nickel_lme',         '鎳價 LME',          '倫敦金屬交易所鎳報價',          'macro_feed', '上漲對不鏽鋼/電池材料上游正面'),
  ('defense_budget',     '國防預算/軍工訂單', '政府國防預算與軍工標案',        'news',       '擴大對國防/軍工概念股正面'),
  ('ai_server_capex',    'AI server 資本支出','CSP 巨頭 capex 指引',           'news',       '擴大對 AI 伺服器供應鏈正面'),
  ('low_earth_satellite','低軌衛星',          '低軌衛星產業發展與訂單',        'news',       '擴大對低軌衛星供應鏈正面'),
  ('us_chip_sanction',   '美中晶片制裁',      '美國對中國先進製程管制',        'news',       '收緊對台灣晶圓代工/IC 設計正面、對中系客戶供應鏈負面'),
  ('fed_rate_direction', 'Fed 利率方向',      'FOMC 利率決策與點陣圖',         'macro_feed', '升息對成長股/科技股負面、對金融股正面'),
  ('taiex_liquidity',    '台股整體量能',      '大盤成交金額趨勢',              'derived',    '量縮對小型股/興櫃流動性負面');

-- ── Replacement Policy seed（v1 預設值）──
INSERT OR IGNORE INTO replacement_policy (key, value) VALUES
  ('max_slots',              '100'),
  ('pinned_reserve_max',     '30'),
  ('daily_max_new',          '10'),
  ('per_theme_max',          '15'),
  ('stale_days_threshold',   '14'),
  ('stale_days_to_drop',     '30'),
  ('min_confidence_to_keep', '0.3'),
  ('cold_start_mode',        '1');

-- ── Pin existing watchlist entries ──
-- 既有 60 支 watchlist 進 v1 時全部視為手動 pin，避免被新系統的 replacement policy 移除
UPDATE watchlist
SET
  is_pinned = 1,
  added_reason_code = 'legacy_seed',
  confidence = 0.8,
  last_evidence_at = CURRENT_TIMESTAMP
WHERE is_pinned = 0;
```

### - [ ] Step 2.2: Commit seed migration

```bash
git add apps/worker/migrations/0005_seed_factor_catalog_and_policy.sql
git commit -m "feat(db): seed sensitive_factor_catalog + replacement_policy + pin 既有 watchlist"
```

---

## Task 3: 串接 test migration harness

**Files:**
- Modify: `apps/worker/tests/apply-migrations.ts`

### - [ ] Step 3.1: 新增新 migration import

讀取 `apps/worker/tests/apply-migrations.ts`，在現有 imports 後新增兩行，並在現有三個 for 迴圈後追加兩個新迴圈：

修改後完整檔案：
```typescript
import { env } from 'cloudflare:test';

// Read migration SQL as raw string via Vite's ?raw import
import migrations from '../migrations/0001_init_schema.sql?raw';
import seedMigration from '../migrations/0002_seed_watchlist.sql?raw';
import expandWatchlist from '../migrations/0003_expand_watchlist.sql?raw';
import watchlistSelectionSchema from '../migrations/0004_watchlist_selection_schema.sql?raw';
import seedFactorCatalog from '../migrations/0005_seed_factor_catalog_and_policy.sql?raw';

function splitStatements(sql: string): string[] {
  return sql
    .split(';')
    .map((s: string) =>
      s
        .split('\n')
        .filter((line: string) => !line.trimStart().startsWith('--'))
        .join('\n')
        .trim(),
    )
    .filter((s: string) => s.length > 0);
}

// Apply schema migration
for (const stmt of splitStatements(migrations)) {
  await env.DB.prepare(stmt).run();
}

// Apply seed migration
for (const stmt of splitStatements(seedMigration)) {
  await env.DB.prepare(stmt).run();
}

// Apply expanded watchlist migration
for (const stmt of splitStatements(expandWatchlist)) {
  await env.DB.prepare(stmt).run();
}

// Apply watchlist selection schema (0004)
for (const stmt of splitStatements(watchlistSelectionSchema)) {
  await env.DB.prepare(stmt).run();
}

// Apply factor catalog + policy seed (0005)
for (const stmt of splitStatements(seedFactorCatalog)) {
  await env.DB.prepare(stmt).run();
}
```

### - [ ] Step 3.2: Run existing tests 確認沒 regressions

Run:
```bash
cd apps/worker && pnpm test 2>&1 | tail -30
```

Expected: 既有 test 全部通過。若有 migration SQL 語法錯，會在 beforeAll 階段爆，修 Task 1 或 2。

### - [ ] Step 3.3: Commit

```bash
git add apps/worker/tests/apply-migrations.ts
git commit -m "test(db): 載入新的 watchlist 選股 schema 到測試 harness"
```

---

## Task 4: Schema Smoke Test（驗證新表存在、seed 正確）

**Files:**
- Create: `apps/worker/tests/migrations/watchlist-selection-schema.test.ts`

### - [ ] Step 4.1: 寫 failing test

寫入 `apps/worker/tests/migrations/watchlist-selection-schema.test.ts`：

```typescript
import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';

describe('watchlist selection schema (migration 0004 + 0005)', () => {
  describe('new tables exist', () => {
    const expectedTables = [
      'universe',
      'stock_profile',
      'stock_aliases',
      'alias_candidates',
      'sensitive_factor_catalog',
      'sensitive_factor_mapping',
      'event_clusters',
      'event_cluster_members',
      'candidates',
      'decision_log',
      'replacement_policy',
      'prompt_versions',
      'metrics_daily',
    ];

    for (const table of expectedTables) {
      it(`${table} table exists`, async () => {
        const result = await env.DB
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
          .bind(table)
          .first();
        expect(result).not.toBeNull();
      });
    }
  });

  describe('seed data', () => {
    it('sensitive_factor_catalog has 15 v1 factors', async () => {
      const result = await env.DB
        .prepare(`SELECT COUNT(*) as cnt FROM sensitive_factor_catalog`)
        .first<{ cnt: number }>();
      expect(result?.cnt).toBe(15);
    });

    it('sensitive_factor_catalog contains oil_price', async () => {
      const row = await env.DB
        .prepare(`SELECT display_name FROM sensitive_factor_catalog WHERE factor_key = 'oil_price'`)
        .first<{ display_name: string }>();
      expect(row?.display_name).toBe('原油價格');
    });

    it('replacement_policy has 8 keys with expected defaults', async () => {
      const keys = ['max_slots', 'pinned_reserve_max', 'daily_max_new', 'per_theme_max',
                    'stale_days_threshold', 'stale_days_to_drop', 'min_confidence_to_keep', 'cold_start_mode'];
      for (const key of keys) {
        const row = await env.DB
          .prepare(`SELECT value FROM replacement_policy WHERE key = ?`)
          .bind(key)
          .first<{ value: string }>();
        expect(row, `policy key ${key} missing`).not.toBeNull();
      }
    });

    it('max_slots = 100', async () => {
      const row = await env.DB
        .prepare(`SELECT value FROM replacement_policy WHERE key = 'max_slots'`)
        .first<{ value: string }>();
      expect(row?.value).toBe('100');
    });

    it('既有 watchlist 被 pin 為 1', async () => {
      const result = await env.DB
        .prepare(`SELECT COUNT(*) as cnt FROM watchlist WHERE is_pinned = 1`)
        .first<{ cnt: number }>();
      // 既有 watchlist 約 60 支（migrations 0002 + 0003 seed）
      expect(result?.cnt).toBeGreaterThan(50);
    });

    it('既有 watchlist 標記 legacy_seed 原因', async () => {
      const result = await env.DB
        .prepare(`SELECT COUNT(*) as cnt FROM watchlist WHERE added_reason_code = 'legacy_seed'`)
        .first<{ cnt: number }>();
      expect(result?.cnt).toBeGreaterThan(50);
    });
  });

  describe('watchlist altered columns', () => {
    it('can insert with is_pinned + confidence + theme_tag', async () => {
      await env.DB
        .prepare(
          `INSERT INTO watchlist (symbol, name, is_pinned, confidence, theme_tag, added_reason_code)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind('TEST001', '測試股', 0, 0.7, 'test_theme', 'manual_add')
        .run();
      const row = await env.DB
        .prepare(`SELECT is_pinned, confidence, theme_tag FROM watchlist WHERE symbol = 'TEST001'`)
        .first<{ is_pinned: number; confidence: number; theme_tag: string }>();
      expect(row?.is_pinned).toBe(0);
      expect(row?.confidence).toBe(0.7);
      expect(row?.theme_tag).toBe('test_theme');
    });
  });
});
```

### - [ ] Step 4.2: Run test, 確認 PASS

Run:
```bash
cd apps/worker && pnpm test tests/migrations/watchlist-selection-schema.test.ts 2>&1 | tail -40
```

Expected: 全部綠燈，約 20+ tests 通過。

### - [ ] Step 4.3: Commit

```bash
git add apps/worker/tests/migrations/watchlist-selection-schema.test.ts
git commit -m "test(db): 驗證 watchlist 選股 schema + seed 資料完整性"
```

---

## Task 5: TWSE Universe Fetcher（透過 FinMind）

**Files:**
- Create: `apps/worker/src/ingest/twse-universe.ts`

### - [ ] Step 5.1: 先寫 failing unit test

寫入 `apps/worker/tests/ingest/twse-universe.test.ts`：

```typescript
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetchTaiwanUniverse, type UniverseRow } from '../../src/ingest/twse-universe';

const FINMIND_URL = 'https://api.finmindtrade.com/api/v4/data';

const mockResponse = {
  status: 200,
  msg: 'success',
  data: [
    { industry_category: '半導體業',     stock_id: '2330', stock_name: '台積電',        type: 'twse', date: '2026-04-11' },
    { industry_category: '半導體業',     stock_id: '2454', stock_name: '聯發科',        type: 'twse', date: '2026-04-11' },
    { industry_category: '其他電子業',   stock_id: '3706', stock_name: '神達',          type: 'twse', date: '2026-04-11' },
    { industry_category: '光電業',       stock_id: '5248', stock_name: '景傳',          type: 'tpex', date: '2026-04-11' },
    { industry_category: null,           stock_id: '0050', stock_name: '元大台灣50',    type: 'twse', date: '2026-04-11' },
    { industry_category: '半導體業',     stock_id: 'XXXY', stock_name: '',              type: 'twse', date: '2026-04-11' },
  ],
};

describe('fetchTaiwanUniverse', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        expect(url).toContain('TaiwanStockInfo');
        return new Response(JSON.stringify(mockResponse), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps FinMind response to UniverseRow and filters empty names', async () => {
    const rows = await fetchTaiwanUniverse('dummy-token');
    // 6 raw minus 1 empty name = 5
    expect(rows).toHaveLength(5);
    const tsmc = rows.find((r) => r.symbol === '2330');
    expect(tsmc).toEqual<UniverseRow>({
      symbol: '2330',
      name: '台積電',
      market: 'TWSE',
      industry: '半導體業',
      sub_industry: null,
    });
  });

  it('correctly maps tpex → TPEx market code', async () => {
    const rows = await fetchTaiwanUniverse('dummy-token');
    const kingtech = rows.find((r) => r.symbol === '5248');
    expect(kingtech?.market).toBe('TPEx');
  });

  it('handles null industry gracefully', async () => {
    const rows = await fetchTaiwanUniverse('dummy-token');
    const etf = rows.find((r) => r.symbol === '0050');
    expect(etf?.industry).toBeNull();
  });

  it('throws on non-200 FinMind status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ status: 402, msg: 'token invalid', data: [] }), {
          status: 200,
        }),
      ),
    );
    await expect(fetchTaiwanUniverse('bad-token')).rejects.toThrow(/FinMind.*402/);
  });
});
```

### - [ ] Step 5.2: Run test, 確認 FAIL（module 還沒寫）

Run:
```bash
cd apps/worker && pnpm test tests/ingest/twse-universe.test.ts 2>&1 | tail -20
```

Expected: FAIL — `Cannot find module '../../src/ingest/twse-universe'`。

### - [ ] Step 5.3: 寫最小實作

寫入 `apps/worker/src/ingest/twse-universe.ts`：

```typescript
/**
 * Fetch Taiwan listed + OTC stock universe via FinMind TaiwanStockInfo dataset.
 *
 * FinMind dataset: `TaiwanStockInfo`
 * Docs: https://finmindtrade.com/analysis/#/data/get
 *
 * Returns a flat array of UniverseRow ready to upsert into the `universe` table.
 */

const FINMIND_URL = 'https://api.finmindtrade.com/api/v4/data';

interface FinMindTaiwanStockInfoRecord {
  industry_category: string | null;
  stock_id: string;
  stock_name: string;
  type: string;             // 'twse' | 'tpex'
  date: string;
}

interface FinMindResponse<T> {
  status: number;
  msg: string;
  data: T[];
}

export interface UniverseRow {
  symbol: string;
  name: string;
  market: 'TWSE' | 'TPEx' | 'ESB';
  industry: string | null;
  sub_industry: string | null;
}

function mapMarket(type: string): UniverseRow['market'] {
  const t = type.toLowerCase();
  if (t === 'twse') return 'TWSE';
  if (t === 'tpex' || t === 'otc') return 'TPEx';
  return 'ESB';
}

export async function fetchTaiwanUniverse(token: string): Promise<UniverseRow[]> {
  const url = new URL(FINMIND_URL);
  url.searchParams.set('dataset', 'TaiwanStockInfo');

  const resp = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });

  const body = (await resp.json()) as FinMindResponse<FinMindTaiwanStockInfoRecord>;
  if (body.status !== 200) {
    throw new Error(`FinMind API error (${body.status}): ${body.msg}`);
  }

  const rows: UniverseRow[] = [];
  for (const record of body.data) {
    if (!record.stock_name || record.stock_name.trim() === '') continue;
    if (!record.stock_id || record.stock_id.trim() === '') continue;
    rows.push({
      symbol: record.stock_id,
      name: record.stock_name,
      market: mapMarket(record.type),
      industry: record.industry_category ?? null,
      sub_industry: null,
    });
  }

  return rows;
}
```

### - [ ] Step 5.4: Run test, 確認 PASS

Run:
```bash
cd apps/worker && pnpm test tests/ingest/twse-universe.test.ts 2>&1 | tail -20
```

Expected: 4 tests green.

### - [ ] Step 5.5: Commit

```bash
git add apps/worker/src/ingest/twse-universe.ts apps/worker/tests/ingest/twse-universe.test.ts
git commit -m "feat(ingest): 新增 FinMind TaiwanStockInfo universe fetcher"
```

---

## Task 6: Universe Upsert DB Function

**Files:**
- Modify: `apps/worker/src/db/client.ts`

### - [ ] Step 6.1: 先讀現有 db/client.ts 找 insert pattern

Run:
```bash
cd apps/worker && grep -n "export async function insert" src/db/client.ts
```

Expected 輸出列出既有 insert 函數（例 `insertPriceRows`、`insertRawNews`）。作為 style 參考。

### - [ ] Step 6.2: 寫 failing test

寫入 `apps/worker/tests/db/universe-upsert.test.ts`：

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { upsertUniverse } from '../../src/db/client';
import type { UniverseRow } from '../../src/ingest/twse-universe';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM universe');
});

describe('upsertUniverse', () => {
  const sample: UniverseRow[] = [
    { symbol: '2330', name: '台積電', market: 'TWSE', industry: '半導體業', sub_industry: null },
    { symbol: '3706', name: '神達',    market: 'TWSE', industry: '其他電子業', sub_industry: null },
    { symbol: '5248', name: '景傳',    market: 'TPEx', industry: '光電業',     sub_industry: null },
  ];

  it('inserts new rows and returns count', async () => {
    const count = await upsertUniverse(env.DB, sample);
    expect(count).toBe(3);

    const rows = await env.DB
      .prepare('SELECT symbol, name, market, industry FROM universe ORDER BY symbol')
      .all<{ symbol: string; name: string; market: string; industry: string | null }>();
    expect(rows.results).toHaveLength(3);
    expect(rows.results[0]).toMatchObject({ symbol: '2330', name: '台積電', market: 'TWSE' });
  });

  it('updates existing rows on conflict', async () => {
    await upsertUniverse(env.DB, sample);
    // 更名測試
    const updated: UniverseRow[] = [
      { symbol: '3706', name: '神達投控', market: 'TWSE', industry: '其他電子業', sub_industry: null },
    ];
    await upsertUniverse(env.DB, updated);

    const row = await env.DB
      .prepare('SELECT name FROM universe WHERE symbol = ?')
      .bind('3706')
      .first<{ name: string }>();
    expect(row?.name).toBe('神達投控');
  });

  it('handles empty input without error', async () => {
    const count = await upsertUniverse(env.DB, []);
    expect(count).toBe(0);
  });

  it('chunks inserts larger than 100 rows for D1 batch limit', async () => {
    const big: UniverseRow[] = Array.from({ length: 250 }, (_, i) => ({
      symbol: `T${String(i).padStart(4, '0')}`,
      name: `Test${i}`,
      market: 'TWSE',
      industry: null,
      sub_industry: null,
    }));
    const count = await upsertUniverse(env.DB, big);
    expect(count).toBe(250);

    const total = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM universe')
      .first<{ cnt: number }>();
    expect(total?.cnt).toBe(250);
  });
});
```

### - [ ] Step 6.3: Run test, 確認 FAIL

Run:
```bash
cd apps/worker && pnpm test tests/db/universe-upsert.test.ts 2>&1 | tail -20
```

Expected: FAIL — `upsertUniverse` 不存在。

### - [ ] Step 6.4: 實作 upsertUniverse

讀取 `apps/worker/src/db/client.ts`，在檔案末尾追加（**請保留現有 exports 不動**）：

```typescript
import type { UniverseRow } from '../ingest/twse-universe';

/**
 * Upsert universe rows into D1. Uses batched statements (100 per batch, D1 limit).
 * Returns the total number of rows processed.
 */
export async function upsertUniverse(db: D1Database, rows: UniverseRow[]): Promise<number> {
  if (rows.length === 0) return 0;

  const stmts: D1PreparedStatement[] = rows.map((r) =>
    db
      .prepare(
        `INSERT INTO universe (symbol, name, market, industry, sub_industry, is_active, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP)
         ON CONFLICT(symbol) DO UPDATE SET
           name = excluded.name,
           market = excluded.market,
           industry = excluded.industry,
           sub_industry = excluded.sub_industry,
           is_active = 1,
           updated_at = CURRENT_TIMESTAMP`,
      )
      .bind(r.symbol, r.name, r.market, r.industry, r.sub_industry),
  );

  for (let i = 0; i < stmts.length; i += 100) {
    await db.batch(stmts.slice(i, i + 100));
  }

  return rows.length;
}
```

### - [ ] Step 6.5: Run test, 確認 PASS

Run:
```bash
cd apps/worker && pnpm test tests/db/universe-upsert.test.ts 2>&1 | tail -20
```

Expected: 4 tests green.

### - [ ] Step 6.6: Commit

```bash
git add apps/worker/src/db/client.ts apps/worker/tests/db/universe-upsert.test.ts
git commit -m "feat(db): 新增 upsertUniverse 支援批次 insert + on-conflict 更新"
```

---

## Task 7: Monthly Universe Refresh Cron

**Files:**
- Create: `apps/worker/src/crons/refresh-universe.ts`
- Modify: `apps/worker/src/index.ts`
- Modify: `apps/worker/wrangler.toml`

### - [ ] Step 7.1: 先寫 failing integration test

寫入 `apps/worker/tests/crons/refresh-universe.test.ts`：

```typescript
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { runRefreshUniverse } from '../../src/crons/refresh-universe';

const mockResponse = {
  status: 200,
  msg: 'success',
  data: [
    { industry_category: '半導體業',    stock_id: '2330', stock_name: '台積電', type: 'twse', date: '2026-04-11' },
    { industry_category: '其他電子業',  stock_id: '3706', stock_name: '神達',    type: 'twse', date: '2026-04-11' },
    { industry_category: '光電業',      stock_id: '5248', stock_name: '景傳',    type: 'tpex', date: '2026-04-11' },
  ],
};

beforeEach(async () => {
  await env.DB.exec('DELETE FROM universe');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(JSON.stringify(mockResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runRefreshUniverse', () => {
  it('fetches universe and upserts into DB', async () => {
    const result = await runRefreshUniverse(env);
    expect(result.fetched).toBe(3);
    expect(result.upserted).toBe(3);

    const rows = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM universe')
      .first<{ cnt: number }>();
    expect(rows?.cnt).toBe(3);
  });

  it('records an ingest_job entry on success', async () => {
    await runRefreshUniverse(env);
    const job = await env.DB
      .prepare(`SELECT source, status, items_fetched FROM ingest_jobs WHERE source = 'universe:refresh' ORDER BY id DESC LIMIT 1`)
      .first<{ source: string; status: string; items_fetched: number }>();
    expect(job?.status).toBe('success');
    expect(job?.items_fetched).toBe(3);
  });

  it('records an ingest_job failure entry on fetch error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ status: 402, msg: 'token invalid', data: [] }), { status: 200 }),
      ),
    );
    await expect(runRefreshUniverse(env)).rejects.toThrow();
    const job = await env.DB
      .prepare(`SELECT status, error FROM ingest_jobs WHERE source = 'universe:refresh' ORDER BY id DESC LIMIT 1`)
      .first<{ status: string; error: string | null }>();
    expect(job?.status).toBe('failed');
    expect(job?.error).toMatch(/FinMind/);
  });
});
```

### - [ ] Step 7.2: Run test, 確認 FAIL

Run:
```bash
cd apps/worker && pnpm test tests/crons/refresh-universe.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 7.3: 實作 cron handler

寫入 `apps/worker/src/crons/refresh-universe.ts`：

```typescript
import type { Env } from '../env';
import { fetchTaiwanUniverse } from '../ingest/twse-universe';
import { upsertUniverse } from '../db/client';
import { startJob, finishJob } from '../lib/job-logger';

export interface RefreshUniverseResult {
  fetched: number;
  upserted: number;
}

/**
 * Refresh the `universe` table from FinMind TaiwanStockInfo.
 * Called monthly via cron (or manually for one-time bootstrap).
 */
export async function runRefreshUniverse(env: Env): Promise<RefreshUniverseResult> {
  const jobId = await startJob(env.DB, 'universe:refresh');
  try {
    const rows = await fetchTaiwanUniverse(env.FINMIND_TOKEN);
    const upserted = await upsertUniverse(env.DB, rows);
    await finishJob(env.DB, jobId, 'success', upserted);
    return { fetched: rows.length, upserted };
  } catch (err) {
    const msg = (err as Error).message;
    await finishJob(env.DB, jobId, 'failed', 0, msg);
    throw err;
  }
}
```

### - [ ] Step 7.4: Run test, 確認 PASS

Run:
```bash
cd apps/worker && pnpm test tests/crons/refresh-universe.test.ts 2>&1 | tail -20
```

Expected: 3 tests green.

### - [ ] Step 7.5: 掛進 src/index.ts scheduled handler

讀 `apps/worker/src/index.ts`，在現有 import 區塊末端新增：

```typescript
import { runRefreshUniverse } from './crons/refresh-universe';
```

在現有 `scheduled` 函數內（在既有的 cron 分派之後），新增：

```typescript
    // 每月 1 號 14:00 UTC = 22:00 TPE — universe monthly refresh
    if (event.cron === '0 14 1 * *') {
      ctx.waitUntil(runRefreshUniverse(env).catch((err) => {
        console.error('runRefreshUniverse failed:', err);
      }));
    }
```

### - [ ] Step 7.6: 新增 wrangler.toml cron trigger

讀 `apps/worker/wrangler.toml`，在 `[triggers].crons` 陣列末尾新增 `"0 14 1 * *"`，並在尾註新增一行說明。

修改後 `[triggers]` 區塊應該是：
```toml
[triggers]
crons = [
  "0 22 * * *",
  "0 0 * * *",
  "25 0 * * *",
  "35 5 * * 1-5",
  "0 6 * * 1-5",
  "35 6 * * 1-5",
  "40 6 * * 1-5",
  "0 12 * * SUN",
  "0 14 1 * *"
]
# 22:00 UTC = 06:00 TPE — morning data fetch
# 00:00 UTC = 08:00 TPE — signal engine + candidate filter
# 00:25 UTC = 08:25 TPE — Discord pre-market publish
# 05:35 UTC = 13:35 TPE — after-market data fetch
# 06:00 UTC = 14:00 TPE — post-market signal + LLM
# 06:35 UTC = 14:35 TPE — Discord post-market publish
# 06:40 UTC = 14:40 TPE — simulation engine
# 12:00 UTC Sunday = 20:00 TPE — weight review
# 14:00 UTC day-of-month 1 = 22:00 TPE — universe monthly refresh
```

### - [ ] Step 7.7: 跑完整 test suite 確認整合沒 regression

Run:
```bash
cd apps/worker && pnpm test 2>&1 | tail -20
```

Expected: 所有既有 tests + 新增 tests 全部綠燈。

### - [ ] Step 7.8: Commit

```bash
git add apps/worker/src/crons/refresh-universe.ts \
        apps/worker/src/index.ts \
        apps/worker/wrangler.toml \
        apps/worker/tests/crons/refresh-universe.test.ts
git commit -m "feat(crons): 新增 monthly universe refresh cron (0 14 1 * *)"
```

---

## Task 8: Build 驗證 + Lint + Typecheck

### - [ ] Step 8.1: TypeScript typecheck

Run:
```bash
cd apps/worker && npx tsc --noEmit 2>&1 | tail -20
```

Expected: 0 errors。如果有 error，讀錯訊息，改對應檔案，重跑。

### - [ ] Step 8.2: Lint（若有 lint 設定）

Run:
```bash
cd apps/worker && pnpm lint 2>&1 | tail -20 || echo "no lint script"
```

Expected: 0 warnings/errors（若無 lint 則跳過）。

### - [ ] Step 8.3: Wrangler dry-run build

Run:
```bash
cd apps/worker && npx wrangler deploy --dry-run 2>&1 | tail -20
```

Expected: `Total Upload: ... KiB / gzip: ... KiB` 無錯誤。確認所有新 cron trigger 都被註冊。

### - [ ] Step 8.4: 若全部通過，commit final touch（若無變更則跳過）

```bash
git status
# 若乾淨 → 跳過；若有 auto-fix 產生的 diff → commit
```

---

## Task 9: 部署 Migration 到 Production D1

**前提：** 前面 8 個 Task 全部通過，CI/本地測試綠燈。

### - [ ] Step 9.1: Dry-run migration apply（local D1）

Run:
```bash
cd apps/worker && npx wrangler d1 migrations list DB 2>&1 | tail -20
```

Expected: 列出 pending 的 `0004_watchlist_selection_schema` 和 `0005_seed_factor_catalog_and_policy`。

### - [ ] Step 9.2: Apply migration 到 local D1

Run:
```bash
cd apps/worker && npx wrangler d1 migrations apply DB --local 2>&1 | tail -20
```

Expected: `✓ Applied 2 migrations`。

### - [ ] Step 9.3: 驗證 local D1 schema 正確

Run:
```bash
cd apps/worker && npx wrangler d1 execute DB --local --command="SELECT COUNT(*) as cnt FROM sensitive_factor_catalog" 2>&1 | tail -10
```

Expected: `cnt: 15`。

### - [ ] Step 9.4: Apply migration 到 remote（production）D1

**⚠️ 破壞性操作：先確認 remote DB 沒有正在進行的 critical job。**

```bash
cd apps/worker && npx wrangler d1 migrations apply DB --remote 2>&1 | tail -20
```

Expected: `✓ Applied 2 migrations` on remote。若失敗，**不要硬推**，讀錯訊息排查再重試。

### - [ ] Step 9.5: 驗證 remote D1 seed 正確

Run:
```bash
cd apps/worker && npx wrangler d1 execute DB --remote --command="SELECT COUNT(*) as cnt FROM sensitive_factor_catalog" 2>&1 | tail -10
```

Expected: `cnt: 15`。

```bash
cd apps/worker && npx wrangler d1 execute DB --remote --command="SELECT COUNT(*) as pinned FROM watchlist WHERE is_pinned = 1" 2>&1 | tail -10
```

Expected: `pinned: > 50`（大約 60 支既有 watchlist 全部被 pin）。

### - [ ] Step 9.6: 部署 worker（包含新 cron trigger）

Run:
```bash
cd apps/worker && npx wrangler deploy 2>&1 | tail -30
```

Expected: `Uploaded stock-analytics (...)`、`Current Version ID: ...`、且 cron triggers 列表包含 `0 14 1 * *`。

### - [ ] Step 9.7: 手動觸發一次 universe refresh（bootstrap）

**目的：** 不要等到下個月 1 號才有 universe 資料。手動 POST 一次到 worker，或用 wrangler 直接跑一次。

**方案 A：用 wrangler 建一個 one-off trigger**

```bash
cd apps/worker && npx wrangler d1 execute DB --remote --command="SELECT COUNT(*) as cnt FROM universe" 2>&1 | tail -10
```

如果 `cnt = 0`，則開一個暫時 HTTP route 跑 runRefreshUniverse 或等下一次月度 cron。

**方案 B（推薦）：新增一次性 HTTP admin endpoint**

在 `apps/worker/src/http/router.ts`（若已有 admin 區塊）新增：

```typescript
if (url.pathname === '/admin/refresh-universe' && request.method === 'POST') {
  const auth = request.headers.get('authorization');
  if (auth !== `Bearer ${env.INGEST_WEBHOOK_TOKEN}`) {
    return new Response('unauthorized', { status: 401 });
  }
  const result = await runRefreshUniverse(env);
  return Response.json(result);
}
```

然後：
```bash
curl -X POST https://<your-worker>/admin/refresh-universe \
  -H "Authorization: Bearer $INGEST_WEBHOOK_TOKEN"
```

Expected: `{"fetched": ~1800, "upserted": ~1800}`。

**⚠️ Plan 1 中這個 admin endpoint 是選做。若你打算不加 admin route，直接跳到 Step 9.8 等下個月自動跑（但 Plan 2 會需要 universe 有資料才能測，所以建議現在就 bootstrap）。**

### - [ ] Step 9.8: 確認 remote universe 有資料

Run:
```bash
cd apps/worker && npx wrangler d1 execute DB --remote --command="SELECT COUNT(*) as cnt FROM universe" 2>&1 | tail -10
```

Expected: `cnt: ~1800`（取決於 FinMind 當時回的數字）。

---

## Self-Review Checklist

### Spec 覆蓋檢查
對照 `docs/superpowers/specs/2026-04-11-watchlist-selection-design.md`：

- ✅ § 2.1 所有新表都在 Task 1 的 migration 0004 中建立（13 張表）
- ✅ § 2.2 `watchlist` ALTER 在 Task 1 migration 0004 最後
- ✅ § 2.3 取消的設計（causal_links / theme_tags / keyword_trends / watchlist_overrides）**沒有** 被實作（正確行為）
- ✅ § 6-B `sensitive_factor_catalog` seed 15 factors 在 Task 2 migration 0005
- ✅ `replacement_policy` 預設值（8 keys）在 Task 2
- ✅ § 9 冷啟動 Day 1 任務「既有 60 支 watchlist 標 pinned」在 Task 2
- ✅ § 9 冷啟動 Day 1 任務「從 TWSE 爬 universe 初始化」在 Task 5-9

### 不在 Plan 1 範圍（在後續 plans 實作）
- ❌ `stock_profile` LLM 結構化 → Plan 2
- ❌ `stock_aliases` seed 資料 → Plan 2
- ❌ `sensitive_factor_mapping` seed → Plan 3
- ❌ Cluster / Candidate / Decision / Metrics → Plan 2-5

### Placeholder Scan
- 無 TBD / TODO
- 所有 step 都有明確 command + expected output
- 所有檔案都有明確路徑 + 完整內容

---

## Execution Handoff

Plan 1 complete。依照專案 CLAUDE.md 慣例，**由 Opus 把這份 plan dispatch 給 Codex 執行**，而不是在 Opus session 內直接執行。

### Dispatch Codex 執行的範例命令

```bash
echo "執行 docs/superpowers/plans/2026-04-11-plan1-foundation.md 中的全部 9 個 Task。
遵循 TDD：每個 task 內的 step 依序執行，test 失敗必須修到通過才 commit。
用繁中寫 commit message。每個 task 結束後在 output 中回報 git log 的最新 commit hash 和 test 結果。
Task 9 部署步驟先停，等 Opus review task 1-8 的結果再放行。" > /tmp/plan1-dispatch.txt

bash ~/.claude/skills/codex-agent/scripts/codex-run.sh \
  -f /tmp/plan1-dispatch.txt \
  -s dangerous \
  -d "/Users/acejou/Documents/Claude Code Projects/Stock analytics" \
  -o /tmp/plan1-codex-result.txt
```

Codex 執行完畢後，Opus 做交叉審查（送 Gemini），再決定是否執行 Task 9 的部署。
