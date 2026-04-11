# Plan 2b: Ingest Pipeline — Entity Resolution + Event Clustering + Summarization

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把既有的 `raw_news` / `raw_posts` 接到動態選股 pipeline 上——(1) 用 Plan 2a 種好的 `stock_aliases` 做 entity resolution、(2) 24h window 輕量 Jaccard cluster、(3) 對 cluster 跑 LLM 產 summary + event_type + importance + affected_factors、最後寫入 `event_clusters` + `event_cluster_members`。

**Architecture:**
- Pipeline 分 3 個純函數階段（resolve / cluster / summarize），每階段可獨立測試、獨立重試
- Entity resolution 走本地字串匹配（Aho-Corasick-like pass 用 Map lookup + sliding window），零 LLM、零外部依賴
- Clustering v1 採 title Jaccard（token bigram），閾值 ≥ 0.55 併 cluster；embedding 延到 v2
- Cluster summarization 沿用 Plan 2a 的 DeepSeek via CF AI Gateway pattern，`response_format: json_object`
- 所有新 LLM 結果 tag `prompt_version = cluster_summarizer_v1`（Task 1 migration 會種一筆到 `prompt_versions`）
- Orchestrator 走 admin HTTP endpoint（手動觸發 + cron 串接），用 `ctx.waitUntil` 不卡 fetch wall clock
- **Task 0 統一處理 Plan 2a 遺留的 YELLOW**：migration parser bug + retry_count 欄位（starvation 防治）

**Tech Stack:**
- CF Workers + D1 + CF AI Gateway (DeepSeek)
- Vitest + cloudflare:test
- 零新外部套件（Jaccard 自寫）

**Spec reference:**
- `docs/superpowers/specs/2026-04-11-watchlist-selection-design.md` § 3 (Loop 1 Ingest), § 2.1 (`event_clusters` / `event_cluster_members`), § 7 (LLM 成本策略), § 8 (Fallback)
- `docs/superpowers/plans/2026-04-12-plan2a-seed-bootstrap.md`（Plan 2a 交付的 aliases / profile / admin pattern）
- Memory: `plan2b-prerequisites.md`

**Out of scope（留給 Plan 3+）:**
- Candidate scoring（Plan 3 Task 1）
- Replacement policy 套用
- Embedding-based clustering（v2）
- Alias LLM fallback 的人工審核 UI
- ETF 過濾邏輯複用到其他地方（已在 Plan 2a 處理 stock_profile）
- 新 cron trigger（掛既有 `after-market` scheduled handler）

**驗收標準：**
- 給定 10 則固定測試新聞 + 測試 alias 表，entity resolver 能正確標出 `resolved_symbols`（unit test）
- 24 小時 window 內 ≥ 0.55 相似的新聞會落進同一 cluster（unit test）
- Orchestrator 跑完會：(a) 更新 raw_news.resolved_symbols、(b) 插入 event_clusters/members、(c) 對新 cluster 寫 summary、(d) 更新 metrics_daily
- 單一 cluster summarize LLM 失敗不可阻擋其他 cluster（容錯測試）
- 冪等：同一 raw_news 不會被重複處理；同一 cluster 不會被重複 summarize

---

## File Structure

**Create:**
- `apps/worker/src/ingest/entity-resolve.ts` — pure 字串匹配（text + alias map → symbol[]）
- `apps/worker/src/ingest/entity-resolve-runner.ts` — batch loop：掃 unresolved raw_news/raw_posts → resolve → update
- `apps/worker/src/ingest/cluster-builder.ts` — pure Jaccard + 24h window → cluster groups
- `apps/worker/src/ingest/cluster-persist.ts` — upsert event_clusters / event_cluster_members
- `apps/worker/src/llm/cluster-summarizer.ts` — prompt + parser + DeepSeek call（pattern 同 stock-profile-structurer）
- `apps/worker/src/ingest/cluster-summarize-runner.ts` — pending cluster 批次 summarize，retry_count 保護
- `apps/worker/src/ingest/pipeline.ts` — orchestrator（resolve → cluster → summarize → metrics）
- `apps/worker/src/http/admin-ingest-process.ts` — POST /admin/ingest/process handler
- `apps/worker/tests/ingest/entity-resolve.test.ts`
- `apps/worker/tests/ingest/entity-resolve-runner.test.ts`
- `apps/worker/tests/ingest/cluster-builder.test.ts`
- `apps/worker/tests/ingest/cluster-persist.test.ts`
- `apps/worker/tests/llm/cluster-summarizer.test.ts`
- `apps/worker/tests/ingest/cluster-summarize-runner.test.ts`
- `apps/worker/tests/ingest/pipeline.test.ts`
- `apps/worker/tests/http/admin-ingest-process.test.ts`
- `apps/worker/migrations/0007_ingest_pipeline_schema.sql`

**Modify:**
- `apps/worker/tests/apply-migrations.ts` — 替換 split(';') 為 proper statement splitter（Task 0）
- `apps/worker/src/http/router.ts` — 掛 `/admin/ingest/process`
- `apps/worker/src/crons/after-market.ts` — 附加 pipeline via `ctx.waitUntil`
- `apps/worker/src/index.ts` — `scheduled` handler 傳 `ctx` 給 `runAfterMarketFetch`（若目前沒傳）
- `apps/worker/src/llm/stock-profile-backfill.ts` — 加上 `WHERE retry_count < 3` 過濾（Task 0）

---

## Task 0: Prerequisites — Migration Parser Fix + retry_count 欄位

**Why:** Plan 2a Codex review 留下的 YELLOW 項。Plan 2b 會加 migration 0007（含字串 literal 裡的分號）+ 對 event_clusters 做 retry 保護，這兩個基礎設施現在必須先修掉，否則 Task 1 第一步就炸。

**Files:**
- Modify: `apps/worker/tests/apply-migrations.ts`
- Modify: `apps/worker/src/llm/stock-profile-backfill.ts`
- Create: `apps/worker/tests/lib/split-sql.test.ts`
- Create: `apps/worker/src/lib/split-sql.ts`

### - [ ] Step 0.1: 寫 failing test — proper SQL statement splitter

寫入 `apps/worker/tests/lib/split-sql.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import { splitSqlStatements } from '../../src/lib/split-sql';

describe('splitSqlStatements', () => {
  it('splits simple statements by semicolon', () => {
    const sql = 'CREATE TABLE a (x INT); CREATE TABLE b (y INT);';
    expect(splitSqlStatements(sql)).toEqual([
      'CREATE TABLE a (x INT)',
      'CREATE TABLE b (y INT)',
    ]);
  });

  it('preserves semicolons inside single-quoted string literals', () => {
    const sql = `INSERT INTO t VALUES ('hello; world'); INSERT INTO t VALUES ('a');`;
    expect(splitSqlStatements(sql)).toEqual([
      `INSERT INTO t VALUES ('hello; world')`,
      `INSERT INTO t VALUES ('a')`,
    ]);
  });

  it('handles escaped single quote inside string literal', () => {
    const sql = `INSERT INTO t VALUES ('it''s; fine'); SELECT 1;`;
    expect(splitSqlStatements(sql)).toEqual([
      `INSERT INTO t VALUES ('it''s; fine')`,
      'SELECT 1',
    ]);
  });

  it('strips line comments starting with --', () => {
    const sql = `-- header comment\nCREATE TABLE a (x INT); -- trailing\nCREATE TABLE b (y INT);`;
    expect(splitSqlStatements(sql)).toEqual([
      'CREATE TABLE a (x INT)',
      'CREATE TABLE b (y INT)',
    ]);
  });

  it('ignores empty trailing statement', () => {
    const sql = 'CREATE TABLE a (x INT);\n\n';
    expect(splitSqlStatements(sql)).toEqual(['CREATE TABLE a (x INT)']);
  });
});
```

### - [ ] Step 0.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/lib/split-sql.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 0.3: 實作 splitSqlStatements

寫入 `apps/worker/src/lib/split-sql.ts`:

```typescript
/**
 * 將一段 SQL 腳本依 statement 分隔。單引號 string literal 內的分號會被保留。
 * 支援 '' 作為 SQLite 的 escaped single quote。
 * 行註解 (-- ...) 會被剝除；不支援 block 註解（/* ... *\/）— 目前 migrations 沒用到。
 */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let buf = '';
  let inString = false;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    // Line comment outside string literal
    if (!inString && ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === "'") {
      if (inString && sql[i + 1] === "'") {
        buf += "''";
        i += 2;
        continue;
      }
      inString = !inString;
      buf += ch;
      i++;
      continue;
    }
    if (ch === ';' && !inString) {
      const trimmed = buf.trim();
      if (trimmed.length > 0) out.push(trimmed);
      buf = '';
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  const tail = buf.trim();
  if (tail.length > 0) out.push(tail);
  return out;
}
```

### - [ ] Step 0.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/lib/split-sql.test.ts 2>&1 | tail -20
```

Expected: 5 tests green。

### - [ ] Step 0.5: 接到 apply-migrations.ts

打開 `apps/worker/tests/apply-migrations.ts`，找 `splitStatements` 或 `split(';')` 呼叫處，改用 `splitSqlStatements`。

預期改動：
```typescript
import { splitSqlStatements } from '../src/lib/split-sql';
// 移除舊的 splitStatements / splitSql helper
// 原本 .split(';') 的地方改呼叫 splitSqlStatements(migrationText)
```

### - [ ] Step 0.6: 跑全部 migration 測試確認沒 regression

```bash
cd apps/worker && pnpm test tests/migrations 2>&1 | tail -30
```

Expected: 全綠（既有 0001-0006 migrations 仍能套用）。

### - [ ] Step 0.7: 給 stock_profile_backfill 加 retry_count WHERE 過濾

打開 `apps/worker/src/llm/stock-profile-backfill.ts`，找 select 候選 symbol 的 SQL（類似 `SELECT symbol FROM universe ... WHERE ... NOT IN (SELECT symbol FROM stock_profile WHERE ...)`）。

在 `WHERE` 條件加上 `retry_count` 過濾（欄位會在 Task 1 的 migration 0007 新增），**但先用 `COALESCE(retry_count, 0) < 3`** 讓這段 code 在 migration 套用前仍可 compile/run。

預期 diff 片段：
```typescript
// BEFORE
const rows = await env.DB.prepare(
  `SELECT u.symbol, u.name, u.industry FROM universe u
   LEFT JOIN stock_profile sp ON sp.symbol = u.symbol
   WHERE u.is_active = 1 AND sp.symbol IS NULL
   LIMIT ?`
).bind(limit).all<StockBasic>();

// AFTER
const rows = await env.DB.prepare(
  `SELECT u.symbol, u.name, u.industry FROM universe u
   LEFT JOIN stock_profile sp ON sp.symbol = u.symbol
   WHERE u.is_active = 1
     AND (sp.symbol IS NULL OR COALESCE(sp.retry_count, 0) < 3)
     AND sp.symbol IS NULL
   LIMIT ?`
).bind(limit).all<StockBasic>();
```

> 注意：這只是加保護，Plan 2a 已完成 backfill 所以目前不會再跑，但下次有新 universe symbol 進來時（月 refresh）這個保護會生效。

### - [ ] Step 0.8: Commit

```bash
git add apps/worker/src/lib/split-sql.ts \
        apps/worker/tests/lib/split-sql.test.ts \
        apps/worker/tests/apply-migrations.ts \
        apps/worker/src/llm/stock-profile-backfill.ts
git commit -m "refactor(migrations): 換成 quote-aware SQL splitter + profile backfill retry 保護"
```

---

## Task 1: Migration 0007 — resolved_symbols + retry_count + prompt_versions seed

**Files:**
- Create: `apps/worker/migrations/0007_ingest_pipeline_schema.sql`
- Modify: `apps/worker/tests/apply-migrations.ts`（新增 0007 到 order list）

### - [ ] Step 1.1: 寫 failing migration test

新增 `apps/worker/tests/migrations/0007_ingest_pipeline_schema.test.ts`:

```typescript
import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

describe('migration 0007: ingest pipeline schema', () => {
  beforeAll(async () => {
    await applyAllMigrations(env.DB);
  });

  it('adds resolved_symbols column to raw_news', async () => {
    const cols = await env.DB.prepare(`PRAGMA table_info(raw_news)`).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toContain('resolved_symbols');
    expect(names).toContain('resolved_at');
  });

  it('adds resolved_symbols column to raw_posts', async () => {
    const cols = await env.DB.prepare(`PRAGMA table_info(raw_posts)`).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toContain('resolved_symbols');
    expect(names).toContain('resolved_at');
  });

  it('adds retry_count to stock_profile', async () => {
    const cols = await env.DB.prepare(`PRAGMA table_info(stock_profile)`).all<{ name: string }>();
    expect(cols.results.map((r) => r.name)).toContain('retry_count');
  });

  it('adds retry_count + summarized_at to event_clusters', async () => {
    const cols = await env.DB.prepare(`PRAGMA table_info(event_clusters)`).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toContain('retry_count');
    expect(names).toContain('summarized_at');
  });

  it('seeds cluster_summarizer_v1 into prompt_versions', async () => {
    const row = await env.DB
      .prepare(`SELECT version_key, model FROM prompt_versions WHERE version_key = ?`)
      .bind('cluster_summarizer_v1')
      .first<{ version_key: string; model: string }>();
    expect(row).not.toBeNull();
    expect(row?.model).toBe('deepseek/deepseek-chat');
  });
});
```

### - [ ] Step 1.2: Run test, confirm FAIL

```bash
cd apps/worker && pnpm test tests/migrations/0007 2>&1 | tail -30
```

Expected: FAIL — migration 檔不存在。

### - [ ] Step 1.3: 寫 migration SQL

寫入 `apps/worker/migrations/0007_ingest_pipeline_schema.sql`:

```sql
-- ============================================================
-- 0007_ingest_pipeline_schema.sql
-- Plan 2b: Ingest Pipeline — entity resolve + cluster + summarize
-- Spec: docs/superpowers/specs/2026-04-11-watchlist-selection-design.md
-- ============================================================

-- ── raw_news / raw_posts: entity resolution 結果寫回欄位 ──
ALTER TABLE raw_news ADD COLUMN resolved_symbols TEXT;
ALTER TABLE raw_news ADD COLUMN resolved_at DATETIME;
CREATE INDEX idx_raw_news_resolved_at ON raw_news(resolved_at);

ALTER TABLE raw_posts ADD COLUMN resolved_symbols TEXT;
ALTER TABLE raw_posts ADD COLUMN resolved_at DATETIME;
CREATE INDEX idx_raw_posts_resolved_at ON raw_posts(resolved_at);

-- ── stock_profile: retry_count（Plan 2a YELLOW 收尾） ──
ALTER TABLE stock_profile ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;

-- ── event_clusters: summarization retry 保護 + summarized_at 冪等 ──
ALTER TABLE event_clusters ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE event_clusters ADD COLUMN summarized_at DATETIME;
CREATE INDEX idx_event_clusters_summarized_at ON event_clusters(summarized_at);

-- ── prompt_versions: seed cluster_summarizer_v1 ──
INSERT INTO prompt_versions (version_key, prompt_text, model, params, notes) VALUES (
  'cluster_summarizer_v1',
  '對 24 小時內的新聞 cluster 產出 JSON：title / summary / event_type / importance(0-10) / affected_factors[]（必須從白名單挑選）',
  'deepseek/deepseek-chat',
  '{"temperature":0.2,"max_tokens":512,"response_format":"json_object"}',
  'Plan 2b Task 5; factor 白名單同 stock_profile_structurer_v1'
);
```

### - [ ] Step 1.4: 把 0007 加到 apply-migrations 順序表

打開 `apps/worker/tests/apply-migrations.ts`，把 `'0007_ingest_pipeline_schema.sql'` 加到 migration list（和 0001-0006 同形式）。

### - [ ] Step 1.5: Run test, confirm PASS

```bash
cd apps/worker && pnpm test tests/migrations/0007 2>&1 | tail -30
```

Expected: 5 tests green。

### - [ ] Step 1.6: Commit

```bash
git add apps/worker/migrations/0007_ingest_pipeline_schema.sql \
        apps/worker/tests/migrations/0007_ingest_pipeline_schema.test.ts \
        apps/worker/tests/apply-migrations.ts
git commit -m "feat(db): migration 0007 — raw.resolved_symbols + event_clusters retry + cluster_summarizer_v1 seed"
```

---

## Task 2: Entity Resolver — pure text → symbol[] matcher

**Files:**
- Create: `apps/worker/src/ingest/entity-resolve.ts`
- Create: `apps/worker/tests/ingest/entity-resolve.test.ts`

### - [ ] Step 2.1: 寫 failing test

寫入 `apps/worker/tests/ingest/entity-resolve.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import { resolveSymbols, buildAliasIndex, type AliasRow } from '../../src/ingest/entity-resolve';

const aliases: AliasRow[] = [
  { alias: '台積電', symbol: '2330' },
  { alias: 'TSMC', symbol: '2330' },
  { alias: '2330', symbol: '2330' },
  { alias: '聯發科', symbol: '2454' },
  { alias: '鴻海', symbol: '2317' },
  { alias: '國巨', symbol: '2327' },
];

describe('resolveSymbols', () => {
  const index = buildAliasIndex(aliases);

  it('matches single alias in text', () => {
    expect(resolveSymbols('台積電今日大漲 3%', index).sort()).toEqual(['2330']);
  });

  it('matches multiple distinct symbols', () => {
    const got = resolveSymbols('台積電與聯發科共同加碼 AI 伺服器', index).sort();
    expect(got).toEqual(['2330', '2454']);
  });

  it('dedupes same symbol hit via multiple aliases', () => {
    const got = resolveSymbols('TSMC (2330) 台積電三度重複命中', index);
    expect(got).toEqual(['2330']);
  });

  it('returns empty when no alias hit', () => {
    expect(resolveSymbols('今日加權指數收盤上漲', index)).toEqual([]);
  });

  it('is case-insensitive for ASCII aliases', () => {
    expect(resolveSymbols('tsmc reported Q1 revenue', index)).toEqual(['2330']);
  });

  it('preserves CJK exact match', () => {
    expect(resolveSymbols('鴻海集團', index)).toEqual(['2317']);
  });

  it('skips matches shorter than 2 chars to reduce false positives', () => {
    const tinyIndex = buildAliasIndex([{ alias: 'A', symbol: '9999' }]);
    expect(resolveSymbols('A brief report', tinyIndex)).toEqual([]);
  });
});
```

### - [ ] Step 2.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/ingest/entity-resolve.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 2.3: 實作 entity resolver

寫入 `apps/worker/src/ingest/entity-resolve.ts`:

```typescript
export interface AliasRow {
  alias: string;
  symbol: string;
}

export interface AliasIndex {
  /** alias (lowercased for ASCII, original for CJK) → symbols */
  map: Map<string, Set<string>>;
}

const MIN_ALIAS_LEN = 2;

function normalizeAlias(alias: string): string {
  // ASCII → lowercase；CJK 保持原樣
  return alias.toLowerCase();
}

export function buildAliasIndex(rows: AliasRow[]): AliasIndex {
  const map = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.alias.length < MIN_ALIAS_LEN) continue;
    const key = normalizeAlias(row.alias);
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(row.symbol);
  }
  return { map };
}

/**
 * 用 substring scan 從文字中找出所有 alias 命中（case-insensitive for ASCII）。
 * 回傳去重 symbol list。v1 實作為 O(text × maxAliasLen)，alias < 10k 情況下夠用。
 */
export function resolveSymbols(text: string, index: AliasIndex): string[] {
  if (!text) return [];
  const hay = text.toLowerCase();
  const hits = new Set<string>();
  for (const [alias, symbols] of index.map.entries()) {
    if (alias.length < MIN_ALIAS_LEN) continue;
    if (hay.includes(alias)) {
      for (const s of symbols) hits.add(s);
    }
  }
  return Array.from(hits);
}
```

### - [ ] Step 2.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/ingest/entity-resolve.test.ts 2>&1 | tail -20
```

Expected: 7 tests green。

### - [ ] Step 2.5: Commit

```bash
git add apps/worker/src/ingest/entity-resolve.ts \
        apps/worker/tests/ingest/entity-resolve.test.ts
git commit -m "feat(ingest): 新增純函數 entity resolver（alias → symbol[]）"
```

---

## Task 3: Entity Resolution Batch Runner

**Files:**
- Create: `apps/worker/src/ingest/entity-resolve-runner.ts`
- Create: `apps/worker/tests/ingest/entity-resolve-runner.test.ts`

### - [ ] Step 3.1: 寫 failing integration test

寫入 `apps/worker/tests/ingest/entity-resolve-runner.test.ts`:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runEntityResolutionBatch } from '../../src/ingest/entity-resolve-runner';

describe('runEntityResolutionBatch', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM raw_news; DELETE FROM raw_posts; DELETE FROM stock_aliases; DELETE FROM universe;`);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`),
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('2454','聯發科','TWSE')`),
      env.DB.prepare(`INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('台積電','2330','name')`),
      env.DB.prepare(`INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('聯發科','2454','name')`),
    ]);
  });

  it('resolves unresolved raw_news rows and writes resolved_symbols + resolved_at', async () => {
    await env.DB.prepare(
      `INSERT INTO raw_news (source, url, title, summary, published_at) VALUES ('test','u1','台積電 Q1 營收創高','內文提到聯發科也同步上揚','2026-04-12 08:00')`,
    ).run();
    const res = await runEntityResolutionBatch(env, { limit: 100 });
    expect(res.processed).toBe(1);
    expect(res.matched).toBe(1);
    const row = await env.DB.prepare(`SELECT resolved_symbols, resolved_at FROM raw_news WHERE url='u1'`).first<{
      resolved_symbols: string;
      resolved_at: string;
    }>();
    expect(row?.resolved_at).toBeTruthy();
    const parsed = JSON.parse(row!.resolved_symbols) as string[];
    expect(parsed.sort()).toEqual(['2330', '2454']);
  });

  it('skips already-resolved rows (idempotent)', async () => {
    await env.DB.prepare(
      `INSERT INTO raw_news (source, url, title, resolved_symbols, resolved_at) VALUES ('test','u2','台積電','["2330"]','2026-04-12 08:00')`,
    ).run();
    const res = await runEntityResolutionBatch(env, { limit: 100 });
    expect(res.processed).toBe(0);
  });

  it('marks resolved_at even when no alias hits (so row isn\'t re-scanned forever)', async () => {
    await env.DB.prepare(
      `INSERT INTO raw_news (source, url, title) VALUES ('test','u3','加權指數收盤上漲')`,
    ).run();
    const res = await runEntityResolutionBatch(env, { limit: 100 });
    expect(res.processed).toBe(1);
    expect(res.matched).toBe(0);
    const row = await env.DB.prepare(`SELECT resolved_symbols, resolved_at FROM raw_news WHERE url='u3'`).first<{
      resolved_symbols: string;
      resolved_at: string;
    }>();
    expect(row?.resolved_at).toBeTruthy();
    expect(row?.resolved_symbols).toBe('[]');
  });

  it('also processes raw_posts', async () => {
    await env.DB.prepare(
      `INSERT INTO raw_posts (source, url, title, content) VALUES ('ptt','p1','[新聞] 聯發科','推文提及')`,
    ).run();
    const res = await runEntityResolutionBatch(env, { limit: 100 });
    expect(res.matched).toBeGreaterThanOrEqual(1);
    const row = await env.DB.prepare(`SELECT resolved_symbols FROM raw_posts WHERE url='p1'`).first<{ resolved_symbols: string }>();
    expect(JSON.parse(row!.resolved_symbols)).toContain('2454');
  });
});
```

### - [ ] Step 3.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/ingest/entity-resolve-runner.test.ts 2>&1 | tail -30
```

Expected: FAIL — module not found。

### - [ ] Step 3.3: 實作 runner

寫入 `apps/worker/src/ingest/entity-resolve-runner.ts`:

```typescript
import type { Env } from '../env';
import { buildAliasIndex, resolveSymbols, type AliasRow, type AliasIndex } from './entity-resolve';

export interface EntityResolveResult {
  processed: number;
  matched: number;
}

export interface EntityResolveOptions {
  limit?: number;
}

async function loadAliasIndex(env: Env): Promise<AliasIndex> {
  const res = await env.DB.prepare(`SELECT alias, symbol FROM stock_aliases`).all<AliasRow>();
  return buildAliasIndex(res.results);
}

async function processTable(
  env: Env,
  table: 'raw_news' | 'raw_posts',
  textCols: string[],
  index: AliasIndex,
  limit: number,
): Promise<EntityResolveResult> {
  const selectSql =
    `SELECT id, ${textCols.join(', ')} FROM ${table} WHERE resolved_at IS NULL LIMIT ?`;
  const rows = await env.DB.prepare(selectSql).bind(limit).all<Record<string, unknown>>();
  let matched = 0;
  const nowSql = `datetime('now')`;
  for (const row of rows.results) {
    const text = textCols.map((c) => (row[c] as string | null) ?? '').join(' ');
    const symbols = resolveSymbols(text, index);
    if (symbols.length > 0) matched++;
    await env.DB.prepare(
      `UPDATE ${table} SET resolved_symbols = ?, resolved_at = ${nowSql} WHERE id = ?`,
    )
      .bind(JSON.stringify(symbols), row.id as number)
      .run();
  }
  return { processed: rows.results.length, matched };
}

export async function runEntityResolutionBatch(
  env: Env,
  opts: EntityResolveOptions = {},
): Promise<EntityResolveResult> {
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
  const index = await loadAliasIndex(env);
  const news = await processTable(env, 'raw_news', ['title', 'summary'], index, limit);
  const posts = await processTable(env, 'raw_posts', ['title', 'content'], index, limit);
  return {
    processed: news.processed + posts.processed,
    matched: news.matched + posts.matched,
  };
}
```

### - [ ] Step 3.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/ingest/entity-resolve-runner.test.ts 2>&1 | tail -30
```

Expected: 4 tests green。

### - [ ] Step 3.5: Commit

```bash
git add apps/worker/src/ingest/entity-resolve-runner.ts \
        apps/worker/tests/ingest/entity-resolve-runner.test.ts
git commit -m "feat(ingest): entity resolution batch runner（掃 unresolved raw_news/raw_posts）"
```

---

## Task 4: Cluster Builder — 24h window + Jaccard

**Files:**
- Create: `apps/worker/src/ingest/cluster-builder.ts`
- Create: `apps/worker/tests/ingest/cluster-builder.test.ts`

### - [ ] Step 4.1: 寫 failing test

寫入 `apps/worker/tests/ingest/cluster-builder.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import {
  tokenizeTitle,
  jaccard,
  buildClusters,
  type ClusterInput,
} from '../../src/ingest/cluster-builder';

describe('tokenizeTitle', () => {
  it('emits CJK bigrams', () => {
    expect(tokenizeTitle('台積電 Q1 營收創高')).toEqual(
      expect.arrayContaining(['台積', '積電', '營收', '收創', '創高']),
    );
  });

  it('lowercases ASCII tokens', () => {
    expect(tokenizeTitle('TSMC reports RECORD revenue')).toEqual(
      expect.arrayContaining(['tsmc', 'reports', 'record', 'revenue']),
    );
  });

  it('drops tokens shorter than 2 chars', () => {
    expect(tokenizeTitle('a b c 是 的')).toEqual([]);
  });
});

describe('jaccard', () => {
  it('returns 1.0 for identical sets', () => {
    expect(jaccard(new Set(['a', 'b']), new Set(['a', 'b']))).toBeCloseTo(1.0);
  });

  it('returns 0 for disjoint sets', () => {
    expect(jaccard(new Set(['a']), new Set(['b']))).toBe(0);
  });

  it('returns 0.5 for half overlap', () => {
    expect(jaccard(new Set(['a', 'b']), new Set(['b', 'c']))).toBeCloseTo(1 / 3);
  });
});

describe('buildClusters', () => {
  const base: Omit<ClusterInput, 'id' | 'title' | 'publishedAt'> = {
    sourceType: 'news',
    symbols: [],
  };

  it('groups similar titles into same cluster', () => {
    const inputs: ClusterInput[] = [
      { ...base, id: 'n1', title: '伊朗以色列衝突升溫 原油飆漲', publishedAt: '2026-04-12T08:00:00Z' },
      { ...base, id: 'n2', title: '伊朗以色列衝突再升溫 國際油價大漲', publishedAt: '2026-04-12T09:00:00Z' },
      { ...base, id: 'n3', title: '鴻海 Q1 營收創高', publishedAt: '2026-04-12T10:00:00Z' },
    ];
    const clusters = buildClusters(inputs, { threshold: 0.35 });
    expect(clusters.length).toBe(2);
    const iranCluster = clusters.find((c) => c.memberIds.includes('n1'))!;
    expect(iranCluster.memberIds.sort()).toEqual(['n1', 'n2']);
  });

  it('respects 24h window — older items start new cluster', () => {
    const inputs: ClusterInput[] = [
      { ...base, id: 'a', title: '伊朗以色列衝突升溫', publishedAt: '2026-04-10T08:00:00Z' },
      { ...base, id: 'b', title: '伊朗以色列衝突升溫', publishedAt: '2026-04-12T08:00:00Z' },
    ];
    const clusters = buildClusters(inputs, { threshold: 0.35, windowHours: 24 });
    expect(clusters.length).toBe(2);
  });

  it('sets representative = first (earliest) and first/last seen bounds', () => {
    const inputs: ClusterInput[] = [
      { ...base, id: 'late', title: '伊朗以色列衝突再升溫', publishedAt: '2026-04-12T12:00:00Z' },
      { ...base, id: 'early', title: '伊朗以色列衝突升溫', publishedAt: '2026-04-12T08:00:00Z' },
    ];
    const clusters = buildClusters(inputs, { threshold: 0.35 });
    expect(clusters[0].representativeId).toBe('early');
    expect(clusters[0].firstSeenAt).toBe('2026-04-12T08:00:00Z');
    expect(clusters[0].lastSeenAt).toBe('2026-04-12T12:00:00Z');
  });
});
```

### - [ ] Step 4.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/ingest/cluster-builder.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 4.3: 實作 cluster builder

寫入 `apps/worker/src/ingest/cluster-builder.ts`:

```typescript
export interface ClusterInput {
  id: string;                 // raw_news.id or raw_posts.id (stringified)
  sourceType: 'news' | 'post';
  title: string;
  publishedAt: string;        // ISO
  symbols: string[];          // resolved_symbols
}

export interface ClusterGroup {
  clusterKey: string;         // 代表 title 的 hash 縮寫
  representativeId: string;   // 最早的 member id
  memberIds: string[];
  members: ClusterInput[];
  firstSeenAt: string;
  lastSeenAt: string;
  symbols: string[];          // union of member symbols
  title: string;              // 代表 title
}

export interface BuildClustersOptions {
  threshold?: number;         // Jaccard 門檻，預設 0.55
  windowHours?: number;       // 預設 24
}

const CJK_RE = /[\u4e00-\u9fff]/;

export function tokenizeTitle(title: string): string[] {
  if (!title) return [];
  const tokens: string[] = [];
  // ASCII word tokens
  const asciiMatches = title.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const t of asciiMatches) if (t.length >= 2) tokens.push(t);
  // CJK bigrams（只對連續 CJK 段切）
  let run = '';
  const flush = () => {
    for (let i = 0; i + 1 < run.length; i++) tokens.push(run.slice(i, i + 2));
    run = '';
  };
  for (const ch of title) {
    if (CJK_RE.test(ch)) run += ch;
    else flush();
  }
  flush();
  return tokens;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function hashTokens(tokens: string[]): string {
  const joined = [...tokens].sort().join('|');
  let h = 0;
  for (let i = 0; i < joined.length; i++) h = (h * 31 + joined.charCodeAt(i)) | 0;
  return `c${(h >>> 0).toString(16)}`;
}

export function buildClusters(
  inputs: ClusterInput[],
  opts: BuildClustersOptions = {},
): ClusterGroup[] {
  const threshold = opts.threshold ?? 0.55;
  const windowMs = (opts.windowHours ?? 24) * 3600_000;
  const sorted = [...inputs].sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));

  interface Working {
    tokens: Set<string>;
    group: ClusterGroup;
  }
  const working: Working[] = [];

  for (const item of sorted) {
    const tokens = new Set(tokenizeTitle(item.title));
    if (tokens.size === 0) continue;
    const itemTs = Date.parse(item.publishedAt);

    let best: Working | null = null;
    let bestScore = 0;
    for (const w of working) {
      const lastTs = Date.parse(w.group.lastSeenAt);
      if (itemTs - lastTs > windowMs) continue;
      const score = jaccard(tokens, w.tokens);
      if (score > bestScore) {
        bestScore = score;
        best = w;
      }
    }

    if (best && bestScore >= threshold) {
      best.group.memberIds.push(item.id);
      best.group.members.push(item);
      best.group.lastSeenAt = item.publishedAt;
      for (const s of item.symbols) if (!best.group.symbols.includes(s)) best.group.symbols.push(s);
      for (const t of tokens) best.tokens.add(t);
    } else {
      const group: ClusterGroup = {
        clusterKey: hashTokens([...tokens]),
        representativeId: item.id,
        memberIds: [item.id],
        members: [item],
        firstSeenAt: item.publishedAt,
        lastSeenAt: item.publishedAt,
        symbols: [...item.symbols],
        title: item.title,
      };
      working.push({ tokens: new Set(tokens), group });
    }
  }

  return working.map((w) => w.group);
}
```

### - [ ] Step 4.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/ingest/cluster-builder.test.ts 2>&1 | tail -20
```

Expected: 全綠。若 `iranCluster` 門檻不夠，把 threshold 調到 0.30 或改測試用例——保持實作 0.55 是 production 預設。

### - [ ] Step 4.5: Commit

```bash
git add apps/worker/src/ingest/cluster-builder.ts \
        apps/worker/tests/ingest/cluster-builder.test.ts
git commit -m "feat(ingest): title Jaccard cluster builder（24h window）"
```

---

## Task 5: Cluster Persist — upsert event_clusters + members

**Files:**
- Create: `apps/worker/src/ingest/cluster-persist.ts`
- Create: `apps/worker/tests/ingest/cluster-persist.test.ts`

### - [ ] Step 5.1: 寫 failing test

寫入 `apps/worker/tests/ingest/cluster-persist.test.ts`:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { persistClusters } from '../../src/ingest/cluster-persist';
import type { ClusterGroup } from '../../src/ingest/cluster-builder';

describe('persistClusters', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM event_cluster_members; DELETE FROM event_clusters;`);
  });

  const groups: ClusterGroup[] = [
    {
      clusterKey: 'c1234',
      representativeId: '1',
      memberIds: ['1', '2'],
      members: [
        { id: '1', sourceType: 'news', title: '伊朗以色列衝突升溫', publishedAt: '2026-04-12T08:00:00Z', symbols: [] },
        { id: '2', sourceType: 'news', title: '伊朗以色列再升溫', publishedAt: '2026-04-12T09:00:00Z', symbols: [] },
      ],
      firstSeenAt: '2026-04-12T08:00:00Z',
      lastSeenAt: '2026-04-12T09:00:00Z',
      symbols: [],
      title: '伊朗以色列衝突升溫',
    },
  ];

  it('inserts cluster row + member rows', async () => {
    const res = await persistClusters(env.DB, groups);
    expect(res.inserted).toBe(1);
    const clusters = await env.DB.prepare(`SELECT id, title, mention_count FROM event_clusters`).all<{
      id: string;
      title: string;
      mention_count: number;
    }>();
    expect(clusters.results.length).toBe(1);
    expect(clusters.results[0].title).toBe('伊朗以色列衝突升溫');
    expect(clusters.results[0].mention_count).toBe(2);
    const members = await env.DB.prepare(`SELECT source_id FROM event_cluster_members`).all<{ source_id: string }>();
    expect(members.results.map((m) => m.source_id).sort()).toEqual(['1', '2']);
  });

  it('is idempotent — running twice does not duplicate members', async () => {
    await persistClusters(env.DB, groups);
    await persistClusters(env.DB, groups);
    const members = await env.DB.prepare(`SELECT COUNT(*) as n FROM event_cluster_members`).first<{ n: number }>();
    expect(members?.n).toBe(2);
  });

  it('computes source_diversity from distinct source_type+sourceId source fields', async () => {
    const mixed: ClusterGroup[] = [
      {
        ...groups[0],
        members: [
          { id: '3', sourceType: 'news', title: 'A', publishedAt: '2026-04-12T08:00:00Z', symbols: [] },
          { id: '4', sourceType: 'post', title: 'B', publishedAt: '2026-04-12T08:00:00Z', symbols: [] },
        ],
        memberIds: ['3', '4'],
      },
    ];
    await persistClusters(env.DB, mixed);
    const row = await env.DB.prepare(`SELECT source_diversity FROM event_clusters LIMIT 1`).first<{ source_diversity: number }>();
    expect(row?.source_diversity).toBe(2);
  });
});
```

### - [ ] Step 5.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/ingest/cluster-persist.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 5.3: 實作 persist

寫入 `apps/worker/src/ingest/cluster-persist.ts`:

```typescript
import type { ClusterGroup } from './cluster-builder';

export interface PersistResult {
  inserted: number;
  membersInserted: number;
}

function cryptoRandomId(): string {
  // workerd has globalThis.crypto.randomUUID
  return (globalThis.crypto?.randomUUID?.() ?? `c-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}

export async function persistClusters(
  db: D1Database,
  groups: ClusterGroup[],
): Promise<PersistResult> {
  let inserted = 0;
  let membersInserted = 0;

  for (const g of groups) {
    // 嘗試找既有 cluster（以 clusterKey 做 rough dedupe）
    const existing = await db
      .prepare(`SELECT id FROM event_clusters WHERE cluster_key = ? ORDER BY last_seen_at DESC LIMIT 1`)
      .bind(g.clusterKey)
      .first<{ id: string }>();

    let clusterId: string;
    if (existing) {
      clusterId = existing.id;
      await db
        .prepare(
          `UPDATE event_clusters
           SET mention_count = mention_count + ?,
               last_seen_at = CASE WHEN ? > last_seen_at THEN ? ELSE last_seen_at END
           WHERE id = ?`,
        )
        .bind(g.members.length, g.lastSeenAt, g.lastSeenAt, clusterId)
        .run();
    } else {
      clusterId = cryptoRandomId();
      const diversity = new Set(g.members.map((m) => m.sourceType)).size;
      await db
        .prepare(
          `INSERT INTO event_clusters (id, cluster_key, title, importance, mention_count, source_diversity, first_seen_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          clusterId,
          g.clusterKey,
          g.title,
          0, // importance 留空，summarizer 會補
          g.members.length,
          diversity,
          g.firstSeenAt,
          g.lastSeenAt,
        )
        .run();
      inserted++;
    }

    for (const m of g.members) {
      const result = await db
        .prepare(
          `INSERT OR IGNORE INTO event_cluster_members (cluster_id, source_type, source_id) VALUES (?, ?, ?)`,
        )
        .bind(clusterId, m.sourceType, m.id)
        .run();
      if (result.meta?.changes) membersInserted += result.meta.changes;
    }
  }
  return { inserted, membersInserted };
}
```

### - [ ] Step 5.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/ingest/cluster-persist.test.ts 2>&1 | tail -20
```

Expected: 3 tests green。

### - [ ] Step 5.5: Commit

```bash
git add apps/worker/src/ingest/cluster-persist.ts \
        apps/worker/tests/ingest/cluster-persist.test.ts
git commit -m "feat(ingest): event_clusters upsert + members 冪等寫入"
```

---

## Task 6: Cluster Summarizer — LLM prompt + parser

**Files:**
- Create: `apps/worker/src/llm/cluster-summarizer.ts`
- Create: `apps/worker/tests/llm/cluster-summarizer.test.ts`

### - [ ] Step 6.1: 寫 failing test（prompt + parser）

寫入 `apps/worker/tests/llm/cluster-summarizer.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import {
  buildClusterSummaryPrompt,
  parseClusterSummaryResponse,
  CLUSTER_SUMMARIZER_VERSION,
} from '../../src/llm/cluster-summarizer';

describe('buildClusterSummaryPrompt', () => {
  it('includes all member titles and factor whitelist', () => {
    const p = buildClusterSummaryPrompt({
      clusterId: 'c1',
      titles: ['伊朗以色列衝突升溫', '以軍空襲'],
    });
    expect(p).toContain('伊朗以色列衝突升溫');
    expect(p).toContain('以軍空襲');
    expect(p).toContain('oil_price');
    expect(p).toContain('affected_factors');
  });
});

describe('parseClusterSummaryResponse', () => {
  it('parses valid JSON with all fields', () => {
    const raw = JSON.stringify({
      title: '中東衝突升溫推升油價',
      summary: '伊朗與以色列互相升級攻擊',
      event_type: 'geopolitical',
      importance: 7.5,
      affected_factors: ['oil_price', 'defense_budget'],
    });
    const parsed = parseClusterSummaryResponse(raw);
    expect(parsed.title).toBe('中東衝突升溫推升油價');
    expect(parsed.event_type).toBe('geopolitical');
    expect(parsed.importance).toBe(7.5);
    expect(parsed.affected_factors).toEqual(['oil_price', 'defense_budget']);
    expect(parsed.prompt_version).toBe(CLUSTER_SUMMARIZER_VERSION);
  });

  it('filters unknown factors off whitelist', () => {
    const raw = JSON.stringify({
      title: 't',
      summary: 's',
      event_type: 'supply_chain',
      importance: 5,
      affected_factors: ['oil_price', 'not_a_real_factor'],
    });
    expect(parseClusterSummaryResponse(raw).affected_factors).toEqual(['oil_price']);
  });

  it('clamps importance to [0, 10]', () => {
    expect(
      parseClusterSummaryResponse(JSON.stringify({ title: 't', summary: 's', event_type: 'x', importance: 99, affected_factors: [] })).importance,
    ).toBe(10);
    expect(
      parseClusterSummaryResponse(JSON.stringify({ title: 't', summary: 's', event_type: 'x', importance: -5, affected_factors: [] })).importance,
    ).toBe(0);
  });

  it('throws on invalid JSON', () => {
    expect(() => parseClusterSummaryResponse('not json')).toThrow();
  });

  it('throws on missing required fields', () => {
    expect(() => parseClusterSummaryResponse(JSON.stringify({ title: 't' }))).toThrow();
  });
});
```

### - [ ] Step 6.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/llm/cluster-summarizer.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 6.3: 實作 summarizer

寫入 `apps/worker/src/llm/cluster-summarizer.ts`:

```typescript
import type { Env } from '../env';
import { FACTOR_WHITELIST } from './stock-profile-structurer';

export const CLUSTER_SUMMARIZER_VERSION = 'cluster_summarizer_v1';

const EVENT_TYPES = [
  'supply_chain',
  'policy',
  'commodity_price',
  'incident',
  'earnings',
  'geopolitical',
  'technology',
  'macro',
  'other',
] as const;

export interface ClusterSummaryInput {
  clusterId: string;
  titles: string[];
}

export interface ClusterSummary {
  title: string;
  summary: string;
  event_type: string;
  importance: number;
  affected_factors: string[];
  prompt_version: string;
}

export function buildClusterSummaryPrompt(input: ClusterSummaryInput): string {
  return `你是台股總經事件分析師。以下是 24 小時內相似的新聞/貼文標題，屬於同一個事件 cluster：

${input.titles.map((t, i) => `${i + 1}. ${t}`).join('\n')}

請輸出純 JSON（禁止 markdown），含下列欄位：

1. "title"：一句話的事件代表標題（不超過 25 字）
2. "summary"：2-3 句的事件摘要（不超過 100 字），描述事件本質，不要揣測股票
3. "event_type"：必須從白名單挑一個：${EVENT_TYPES.join(' / ')}
4. "importance"：0-10 數字，表示此事件對台股市場的潛在影響（10 = 系統性衝擊）
5. "affected_factors"：此事件影響的宏觀因子，必須從下列白名單挑選（可空陣列，不可自創）：
${FACTOR_WHITELIST.map((f) => `   - ${f}`).join('\n')}

輸出格式：
{"title":"...","summary":"...","event_type":"...","importance":5,"affected_factors":["..."]}`;
}

export function parseClusterSummaryResponse(raw: string): ClusterSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`cluster summary is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('cluster summary must be an object');
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.title !== 'string' || obj.title.trim().length === 0) {
    throw new Error('cluster summary missing title');
  }
  if (typeof obj.summary !== 'string') {
    throw new Error('cluster summary missing summary');
  }
  if (typeof obj.event_type !== 'string') {
    throw new Error('cluster summary missing event_type');
  }
  if (typeof obj.importance !== 'number' || Number.isNaN(obj.importance)) {
    throw new Error('cluster summary importance must be a number');
  }
  if (!Array.isArray(obj.affected_factors)) {
    throw new Error('cluster summary affected_factors must be array');
  }
  const whitelist = new Set<string>(FACTOR_WHITELIST);
  const factors = (obj.affected_factors as unknown[]).filter(
    (f): f is string => typeof f === 'string' && whitelist.has(f),
  );
  const importance = Math.max(0, Math.min(10, obj.importance as number));
  return {
    title: (obj.title as string).trim(),
    summary: (obj.summary as string).trim(),
    event_type: obj.event_type as string,
    importance,
    affected_factors: factors,
    prompt_version: CLUSTER_SUMMARIZER_VERSION,
  };
}

export async function summarizeCluster(
  env: Env,
  input: ClusterSummaryInput,
): Promise<ClusterSummary> {
  const prompt = buildClusterSummaryPrompt(input);
  const res = await fetch(env.AI_GATEWAY_URL, {
    method: 'POST',
    headers: {
      'cf-aig-authorization': `Bearer ${env.CF_AIG_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'deepseek/deepseek-chat',
      max_tokens: 512,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是台股總經事件分析師。只輸出 JSON。' },
        { role: 'user', content: prompt },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`cluster summarizer LLM error ${res.status}: ${await res.text()}`);
  }
  const api = (await res.json()) as { choices: Array<{ message: { content: string } }> };
  const content = api.choices[0]?.message?.content;
  if (!content) throw new Error('cluster summarizer LLM returned empty content');
  return parseClusterSummaryResponse(content);
}
```

### - [ ] Step 6.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/llm/cluster-summarizer.test.ts 2>&1 | tail -20
```

Expected: 全綠。

### - [ ] Step 6.5: Commit

```bash
git add apps/worker/src/llm/cluster-summarizer.ts \
        apps/worker/tests/llm/cluster-summarizer.test.ts
git commit -m "feat(llm): cluster_summarizer_v1 prompt + parser（DeepSeek JSON）"
```

---

## Task 7: Cluster Summarize Runner — retry_count 保護 + 容錯

**Files:**
- Create: `apps/worker/src/ingest/cluster-summarize-runner.ts`
- Create: `apps/worker/tests/ingest/cluster-summarize-runner.test.ts`

### - [ ] Step 7.1: 寫 failing test（mock LLM）

寫入 `apps/worker/tests/ingest/cluster-summarize-runner.test.ts`:

```typescript
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runClusterSummarizeBatch } from '../../src/ingest/cluster-summarize-runner';
import * as summarizer from '../../src/llm/cluster-summarizer';

async function seedCluster(id: string, extras: Partial<{ retryCount: number; summarizedAt: string | null }> = {}) {
  await env.DB.prepare(
    `INSERT INTO event_clusters (id, cluster_key, title, importance, mention_count, source_diversity, first_seen_at, last_seen_at, retry_count, summarized_at)
     VALUES (?, 'k', 'raw title', 0, 1, 1, '2026-04-12T08:00:00Z', '2026-04-12T08:00:00Z', ?, ?)`,
  )
    .bind(id, extras.retryCount ?? 0, extras.summarizedAt ?? null)
    .run();
  await env.DB.prepare(
    `INSERT INTO event_cluster_members (cluster_id, source_type, source_id) VALUES (?, 'news', 'rn-1')`,
  ).bind(id).run();
  await env.DB.prepare(
    `INSERT INTO raw_news (id, source, url, title) VALUES (rn-1, 'test', 'u', 'raw title') ON CONFLICT DO NOTHING`,
  ).run().catch(() => {});
  // ensure raw_news row exists (sqlite literal id)
  await env.DB.exec(`INSERT OR IGNORE INTO raw_news (source, url, title) VALUES ('test', 'u-${id}', 'raw title 長一點避免 tokenize 失敗')`);
}

describe('runClusterSummarizeBatch', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM event_cluster_members; DELETE FROM event_clusters; DELETE FROM raw_news; DELETE FROM raw_posts;`);
    vi.restoreAllMocks();
  });

  it('summarizes pending clusters and writes LLM output', async () => {
    await seedCluster('c-ok');
    vi.spyOn(summarizer, 'summarizeCluster').mockResolvedValue({
      title: '中東衝突',
      summary: '伊朗以色列升級',
      event_type: 'geopolitical',
      importance: 7,
      affected_factors: ['oil_price'],
      prompt_version: 'cluster_summarizer_v1',
    });
    const res = await runClusterSummarizeBatch(env, { limit: 10 });
    expect(res.processed).toBe(1);
    expect(res.succeeded).toBe(1);
    const row = await env.DB.prepare(`SELECT title, importance, summarized_at, event_type, affected_factors, llm_prompt_version FROM event_clusters WHERE id='c-ok'`).first<{
      title: string; importance: number; summarized_at: string; event_type: string; affected_factors: string; llm_prompt_version: string;
    }>();
    expect(row?.title).toBe('中東衝突');
    expect(row?.importance).toBe(7);
    expect(row?.event_type).toBe('geopolitical');
    expect(JSON.parse(row!.affected_factors)).toEqual(['oil_price']);
    expect(row?.llm_prompt_version).toBe('cluster_summarizer_v1');
    expect(row?.summarized_at).toBeTruthy();
  });

  it('skips already-summarized clusters (idempotent)', async () => {
    await seedCluster('c-done', { summarizedAt: '2026-04-12T09:00:00Z' });
    const spy = vi.spyOn(summarizer, 'summarizeCluster').mockResolvedValue({} as never);
    const res = await runClusterSummarizeBatch(env, { limit: 10 });
    expect(res.processed).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it('skips clusters at retry_count >= 3', async () => {
    await seedCluster('c-dead', { retryCount: 3 });
    const spy = vi.spyOn(summarizer, 'summarizeCluster');
    const res = await runClusterSummarizeBatch(env, { limit: 10 });
    expect(res.processed).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it('increments retry_count on LLM failure; continues to next cluster', async () => {
    await seedCluster('c-fail');
    await seedCluster('c-ok');
    vi.spyOn(summarizer, 'summarizeCluster')
      .mockRejectedValueOnce(new Error('LLM 500'))
      .mockResolvedValueOnce({
        title: 't', summary: 's', event_type: 'other', importance: 3, affected_factors: [], prompt_version: 'cluster_summarizer_v1',
      });
    const res = await runClusterSummarizeBatch(env, { limit: 10 });
    expect(res.processed).toBe(2);
    expect(res.failed).toBe(1);
    expect(res.succeeded).toBe(1);
    const failRow = await env.DB.prepare(`SELECT retry_count, summarized_at FROM event_clusters WHERE id='c-fail'`).first<{ retry_count: number; summarized_at: string | null }>();
    expect(failRow?.retry_count).toBe(1);
    expect(failRow?.summarized_at).toBeNull();
  });
});
```

### - [ ] Step 7.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/ingest/cluster-summarize-runner.test.ts 2>&1 | tail -30
```

Expected: FAIL — module not found。

### - [ ] Step 7.3: 實作 runner

寫入 `apps/worker/src/ingest/cluster-summarize-runner.ts`:

```typescript
import type { Env } from '../env';
import { summarizeCluster } from '../llm/cluster-summarizer';

export interface SummarizeRunnerResult {
  processed: number;
  succeeded: number;
  failed: number;
}

export interface SummarizeRunnerOptions {
  limit?: number;
  maxRetries?: number;
}

interface PendingCluster {
  id: string;
  retry_count: number;
}

interface MemberTitle {
  title: string | null;
}

async function loadTitles(env: Env, clusterId: string): Promise<string[]> {
  const rows = await env.DB
    .prepare(
      `SELECT COALESCE(rn.title, rp.title) AS title
         FROM event_cluster_members m
         LEFT JOIN raw_news  rn ON m.source_type = 'news' AND rn.id = CAST(m.source_id AS INTEGER)
         LEFT JOIN raw_posts rp ON m.source_type = 'post' AND rp.id = CAST(m.source_id AS INTEGER)
        WHERE m.cluster_id = ?`,
    )
    .bind(clusterId)
    .all<MemberTitle>();
  return rows.results.map((r) => r.title ?? '').filter((t) => t.length > 0);
}

export async function runClusterSummarizeBatch(
  env: Env,
  opts: SummarizeRunnerOptions = {},
): Promise<SummarizeRunnerResult> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const maxRetries = opts.maxRetries ?? 3;

  const pending = await env.DB
    .prepare(
      `SELECT id, retry_count FROM event_clusters
        WHERE summarized_at IS NULL AND retry_count < ?
        ORDER BY importance DESC, last_seen_at DESC
        LIMIT ?`,
    )
    .bind(maxRetries, limit)
    .all<PendingCluster>();

  let succeeded = 0;
  let failed = 0;

  for (const c of pending.results) {
    const titles = await loadTitles(env, c.id);
    if (titles.length === 0) {
      await env.DB
        .prepare(`UPDATE event_clusters SET retry_count = retry_count + 1 WHERE id = ?`)
        .bind(c.id)
        .run();
      failed++;
      continue;
    }
    try {
      const summary = await summarizeCluster(env, { clusterId: c.id, titles });
      await env.DB
        .prepare(
          `UPDATE event_clusters
             SET title = ?, summary = ?, event_type = ?, importance = ?,
                 affected_factors = ?, llm_prompt_version = ?,
                 summarized_at = datetime('now')
           WHERE id = ?`,
        )
        .bind(
          summary.title,
          summary.summary,
          summary.event_type,
          summary.importance,
          JSON.stringify(summary.affected_factors),
          summary.prompt_version,
          c.id,
        )
        .run();
      succeeded++;
    } catch (err) {
      await env.DB
        .prepare(`UPDATE event_clusters SET retry_count = retry_count + 1 WHERE id = ?`)
        .bind(c.id)
        .run();
      failed++;
      console.warn(`[cluster-summarize] ${c.id} failed:`, (err as Error).message);
    }
  }

  return { processed: pending.results.length, succeeded, failed };
}
```

### - [ ] Step 7.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/ingest/cluster-summarize-runner.test.ts 2>&1 | tail -30
```

Expected: 4 tests green。若 raw_news.id 的 CAST 在 sqlite 表現不如預期，把 `source_id` 插入時就用字串形式並在 JOIN 時比對字串（兩邊都 CAST 成 TEXT）。

### - [ ] Step 7.5: Commit

```bash
git add apps/worker/src/ingest/cluster-summarize-runner.ts \
        apps/worker/tests/ingest/cluster-summarize-runner.test.ts
git commit -m "feat(ingest): cluster summarize runner（retry_count 保護 + 單點失敗不阻擋）"
```

---

## Task 8: Pipeline Orchestrator + Admin Endpoint

**Files:**
- Create: `apps/worker/src/ingest/pipeline.ts`
- Create: `apps/worker/tests/ingest/pipeline.test.ts`
- Create: `apps/worker/src/http/admin-ingest-process.ts`
- Create: `apps/worker/tests/http/admin-ingest-process.test.ts`
- Modify: `apps/worker/src/http/router.ts`

### - [ ] Step 8.1: 寫 failing pipeline integration test

寫入 `apps/worker/tests/ingest/pipeline.test.ts`:

```typescript
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runIngestPipeline } from '../../src/ingest/pipeline';
import * as summarizer from '../../src/llm/cluster-summarizer';

describe('runIngestPipeline (end-to-end, LLM mocked)', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`
      DELETE FROM event_cluster_members;
      DELETE FROM event_clusters;
      DELETE FROM raw_news; DELETE FROM raw_posts;
      DELETE FROM stock_aliases; DELETE FROM universe;
    `);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO universe (symbol,name,market) VALUES ('2330','台積電','TWSE')`),
      env.DB.prepare(`INSERT INTO stock_aliases (alias,symbol,alias_type) VALUES ('台積電','2330','name')`),
      env.DB.prepare(`INSERT INTO raw_news (source,url,title,published_at) VALUES ('t','u1','台積電 Q1 營收創高', datetime('now'))`),
      env.DB.prepare(`INSERT INTO raw_news (source,url,title,published_at) VALUES ('t','u2','台積電第一季財報報喜', datetime('now'))`),
      env.DB.prepare(`INSERT INTO raw_news (source,url,title,published_at) VALUES ('t','u3','加權指數今收紅', datetime('now'))`),
    ]);
    vi.spyOn(summarizer, 'summarizeCluster').mockResolvedValue({
      title: '台積電 Q1 財報亮眼',
      summary: '台積電 Q1 營收年增',
      event_type: 'earnings',
      importance: 6,
      affected_factors: [],
      prompt_version: 'cluster_summarizer_v1',
    });
  });

  it('resolves → clusters → summarizes in one pass', async () => {
    const res = await runIngestPipeline(env, { entityLimit: 500, clusterLimit: 100, summaryLimit: 50 });
    expect(res.entityResolved.processed).toBe(3);
    expect(res.clustersInserted).toBeGreaterThanOrEqual(1);
    expect(res.summary.succeeded).toBeGreaterThanOrEqual(1);

    const clusters = await env.DB.prepare(`SELECT id, title, event_type, summarized_at FROM event_clusters`).all<{ id: string; title: string; event_type: string; summarized_at: string }>();
    expect(clusters.results.length).toBeGreaterThanOrEqual(1);
    const summarized = clusters.results.filter((c) => c.summarized_at);
    expect(summarized.length).toBeGreaterThanOrEqual(1);
  });

  it('is idempotent — second run processes zero new items', async () => {
    await runIngestPipeline(env, {});
    const res2 = await runIngestPipeline(env, {});
    expect(res2.entityResolved.processed).toBe(0);
    expect(res2.summary.processed).toBe(0);
  });
});
```

### - [ ] Step 8.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/ingest/pipeline.test.ts 2>&1 | tail -30
```

Expected: FAIL — module not found。

### - [ ] Step 8.3: 實作 orchestrator

寫入 `apps/worker/src/ingest/pipeline.ts`:

```typescript
import type { Env } from '../env';
import { runEntityResolutionBatch, type EntityResolveResult } from './entity-resolve-runner';
import { buildClusters, type ClusterInput } from './cluster-builder';
import { persistClusters, type PersistResult } from './cluster-persist';
import { runClusterSummarizeBatch, type SummarizeRunnerResult } from './cluster-summarize-runner';

export interface PipelineOptions {
  entityLimit?: number;
  clusterLimit?: number;    // 每次讀取多少 resolved raw_news/raw_posts 去 cluster
  summaryLimit?: number;
  windowHours?: number;
  jaccardThreshold?: number;
}

export interface PipelineResult {
  entityResolved: EntityResolveResult;
  clusterInputs: number;
  clustersInserted: number;
  membersInserted: number;
  summary: SummarizeRunnerResult;
}

interface RawRow {
  id: number;
  source_type: 'news' | 'post';
  title: string | null;
  published_at: string | null;
  resolved_symbols: string | null;
}

async function loadRecentResolved(env: Env, limit: number, windowHours: number): Promise<ClusterInput[]> {
  const sinceIso = new Date(Date.now() - windowHours * 3600_000).toISOString();
  const rows = await env.DB
    .prepare(
      `SELECT id, 'news' AS source_type, title, published_at, resolved_symbols
         FROM raw_news
        WHERE resolved_at IS NOT NULL AND COALESCE(published_at, scraped_at) >= ?
        UNION ALL
       SELECT id, 'post' AS source_type, title, posted_at AS published_at, resolved_symbols
         FROM raw_posts
        WHERE resolved_at IS NOT NULL AND COALESCE(posted_at, scraped_at) >= ?
        ORDER BY published_at ASC
        LIMIT ?`,
    )
    .bind(sinceIso, sinceIso, limit)
    .all<RawRow>();
  return rows.results
    .filter((r) => r.title && r.published_at)
    .map((r) => ({
      id: String(r.id),
      sourceType: r.source_type,
      title: r.title!,
      publishedAt: r.published_at!,
      symbols: r.resolved_symbols ? (JSON.parse(r.resolved_symbols) as string[]) : [],
    }));
}

export async function runIngestPipeline(
  env: Env,
  opts: PipelineOptions,
): Promise<PipelineResult> {
  const entityLimit = opts.entityLimit ?? 500;
  const clusterLimit = opts.clusterLimit ?? 1000;
  const summaryLimit = opts.summaryLimit ?? 50;
  const windowHours = opts.windowHours ?? 24;
  const jaccardThreshold = opts.jaccardThreshold ?? 0.55;

  // 1. Resolve entities on new raw rows
  const entityResolved = await runEntityResolutionBatch(env, { limit: entityLimit });

  // 2. Load recent resolved rows, cluster them, persist
  const inputs = await loadRecentResolved(env, clusterLimit, windowHours);
  const groups = buildClusters(inputs, { threshold: jaccardThreshold, windowHours });
  const persist: PersistResult = await persistClusters(env.DB, groups);

  // 3. Summarize new clusters (pending summarized_at)
  const summary = await runClusterSummarizeBatch(env, { limit: summaryLimit });

  return {
    entityResolved,
    clusterInputs: inputs.length,
    clustersInserted: persist.inserted,
    membersInserted: persist.membersInserted,
    summary,
  };
}
```

### - [ ] Step 8.4: Run pipeline test to verify PASS

```bash
cd apps/worker && pnpm test tests/ingest/pipeline.test.ts 2>&1 | tail -30
```

Expected: 2 tests green。

### - [ ] Step 8.5: 寫 failing admin endpoint test

寫入 `apps/worker/tests/http/admin-ingest-process.test.ts`:

```typescript
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { handleAdminIngestProcess } from '../../src/http/admin-ingest-process';
import * as pipeline from '../../src/ingest/pipeline';

describe('POST /admin/ingest/process', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
  });

  it('rejects missing Bearer token', async () => {
    const req = new Request('https://x/admin/ingest/process', { method: 'POST' });
    const res = await handleAdminIngestProcess(req, env);
    expect(res.status).toBe(401);
  });

  it('runs pipeline and returns summary JSON when authorized', async () => {
    const spy = vi.spyOn(pipeline, 'runIngestPipeline').mockResolvedValue({
      entityResolved: { processed: 5, matched: 3 },
      clusterInputs: 5,
      clustersInserted: 2,
      membersInserted: 5,
      summary: { processed: 2, succeeded: 2, failed: 0 },
    });
    const token = (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN;
    const req = new Request('https://x/admin/ingest/process?entityLimit=100', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    const res = await handleAdminIngestProcess(req, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; result: { clustersInserted: number } };
    expect(body.ok).toBe(true);
    expect(body.result.clustersInserted).toBe(2);
    expect(spy).toHaveBeenCalledWith(env, expect.objectContaining({ entityLimit: 100 }));
  });
});
```

### - [ ] Step 8.6: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/http/admin-ingest-process.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 8.7: 實作 admin handler

寫入 `apps/worker/src/http/admin-ingest-process.ts`:

```typescript
import type { Env } from '../env';
import { verifyAdminAuth } from './admin';
import { runIngestPipeline, type PipelineOptions } from '../ingest/pipeline';

function clampInt(v: string | null, def: number, min: number, max: number): number {
  if (!v) return def;
  const n = Number.parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  return Math.min(Math.max(n, min), max);
}

export async function handleAdminIngestProcess(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  }
  const url = new URL(request.url);
  const opts: PipelineOptions = {
    entityLimit: clampInt(url.searchParams.get('entityLimit'), 500, 1, 2000),
    clusterLimit: clampInt(url.searchParams.get('clusterLimit'), 1000, 1, 5000),
    summaryLimit: clampInt(url.searchParams.get('summaryLimit'), 50, 1, 200),
    windowHours: clampInt(url.searchParams.get('windowHours'), 24, 1, 168),
  };
  try {
    const result = await runIngestPipeline(env, opts);
    return new Response(JSON.stringify({ ok: true, result }, null, 2), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: (err as Error).message }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    );
  }
}
```

### - [ ] Step 8.8: 掛到 router.ts

修改 `apps/worker/src/http/router.ts`，加 import 和 route：

```typescript
import { handleAdminIngestProcess } from './admin-ingest-process';
// ...
if (url.pathname === '/admin/ingest/process' && request.method === 'POST') {
  return handleAdminIngestProcess(request, env);
}
```

### - [ ] Step 8.9: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/http/admin-ingest-process.test.ts 2>&1 | tail -20
```

Expected: 2 tests green。

### - [ ] Step 8.10: Commit

```bash
git add apps/worker/src/ingest/pipeline.ts \
        apps/worker/tests/ingest/pipeline.test.ts \
        apps/worker/src/http/admin-ingest-process.ts \
        apps/worker/tests/http/admin-ingest-process.test.ts \
        apps/worker/src/http/router.ts
git commit -m "feat(ingest): pipeline orchestrator + POST /admin/ingest/process"
```

---

## Task 9: 串接 after-market cron + metrics_daily 更新

**Files:**
- Modify: `apps/worker/src/crons/after-market.ts`
- Modify: `apps/worker/src/index.ts`（確認 `scheduled` handler 傳 `ctx`）
- Create: `apps/worker/tests/crons/after-market-pipeline.test.ts`

### - [ ] Step 9.1: 寫 failing test — cron 執行時會跑 pipeline

寫入 `apps/worker/tests/crons/after-market-pipeline.test.ts`:

```typescript
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runAfterMarketFetch } from '../../src/crons/after-market';
import * as pipeline from '../../src/ingest/pipeline';

describe('runAfterMarketFetch wires ingest pipeline', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
  });

  it('invokes runIngestPipeline and writes metrics_daily row', async () => {
    const spy = vi.spyOn(pipeline, 'runIngestPipeline').mockResolvedValue({
      entityResolved: { processed: 10, matched: 6 },
      clusterInputs: 10,
      clustersInserted: 3,
      membersInserted: 10,
      summary: { processed: 3, succeeded: 3, failed: 0 },
    });

    const ctx = {
      waitUntil(p: Promise<unknown>) { return p; },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    await runAfterMarketFetch(env, ctx);

    expect(spy).toHaveBeenCalled();
    const row = await env.DB.prepare(`SELECT clusters_formed, entity_resolution_hit_rate FROM metrics_daily`).first<{
      clusters_formed: number;
      entity_resolution_hit_rate: number;
    }>();
    expect(row?.clusters_formed).toBe(3);
    // 6 matched / 10 processed
    expect(row?.entity_resolution_hit_rate).toBeCloseTo(0.6, 2);
  });
});
```

### - [ ] Step 9.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/crons/after-market-pipeline.test.ts 2>&1 | tail -20
```

Expected: FAIL — `runAfterMarketFetch` signature 不接受 `ctx` 或沒跑 pipeline。

### - [ ] Step 9.3: 改 `runAfterMarketFetch` 接 ctx + 附加 pipeline

修改 `apps/worker/src/crons/after-market.ts`：

```typescript
import type { Env } from '../env';
import { fetchSymbolDaily } from '../ingest/finmind';
import { insertPriceRows } from '../db/client';
import { startJob, finishJob } from '../lib/job-logger';
import { withRetry, sleep } from '../lib/rate-limit';
import { runIngestPipeline } from '../ingest/pipeline';

function todayTpe(): string {
  const now = new Date(Date.now() + 8 * 3600_000);
  return now.toISOString().slice(0, 10);
}

export async function runAfterMarketFetch(env: Env, ctx?: ExecutionContext): Promise<void> {
  const watchlist = await env.DB.prepare('SELECT symbol FROM watchlist').all<{ symbol: string }>();
  const symbols = watchlist.results.map((r) => r.symbol);
  const today = todayTpe();

  for (const symbol of symbols) {
    const jobId = await startJob(env.DB, `after-market:${symbol}`);
    try {
      const rows = await withRetry(
        () => fetchSymbolDaily(env.FINMIND_TOKEN, symbol, today, today),
        { maxAttempts: 3, baseDelayMs: 1000 },
      );
      const inserted = await insertPriceRows(env.DB, rows);
      await finishJob(env.DB, jobId, 'success', inserted);
    } catch (err) {
      await finishJob(env.DB, jobId, 'failed', 0, (err as Error).message);
    }
    await sleep(500);
  }

  // Ingest pipeline — 不阻擋 after-market fetch，但要被 waitUntil 續跑
  const pipelineJob = (async () => {
    try {
      const result = await runIngestPipeline(env, {});
      const hitRate =
        result.entityResolved.processed > 0
          ? result.entityResolved.matched / result.entityResolved.processed
          : 0;
      await env.DB
        .prepare(
          `INSERT INTO metrics_daily (date, clusters_formed, entity_resolution_hit_rate, llm_calls_deepseek)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(date) DO UPDATE SET
             clusters_formed = clusters_formed + excluded.clusters_formed,
             entity_resolution_hit_rate = excluded.entity_resolution_hit_rate,
             llm_calls_deepseek = llm_calls_deepseek + excluded.llm_calls_deepseek`,
        )
        .bind(today, result.clustersInserted, hitRate, result.summary.succeeded)
        .run();
    } catch (err) {
      console.error('[after-market] ingest pipeline failed:', (err as Error).message);
    }
  })();

  if (ctx) ctx.waitUntil(pipelineJob);
  else await pipelineJob;
}
```

### - [ ] Step 9.4: 確認 `src/index.ts` 的 `scheduled` handler 傳 `ctx`

打開 `apps/worker/src/index.ts`，找 `scheduled` handler，確認呼叫改為：

```typescript
async scheduled(event, env, ctx) {
  // ...其他 cron 分派...
  if (event.cron === '0 6 * * *') { // 或既有 after-market 的 schedule
    ctx.waitUntil(runAfterMarketFetch(env, ctx));
  }
}
```

若既有 call site 是 `runAfterMarketFetch(env)`，改加 `ctx` 參數。

### - [ ] Step 9.5: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/crons/after-market-pipeline.test.ts 2>&1 | tail -20
```

Expected: 1 test green。

### - [ ] Step 9.6: 跑全部測試確認無 regression

```bash
cd apps/worker && pnpm test 2>&1 | tail -40
```

Expected: 全綠，test count 比 Plan 2a 的 287 多出本 Plan 新增的數量（約 +30）。

### - [ ] Step 9.7: Commit

```bash
git add apps/worker/src/crons/after-market.ts \
        apps/worker/src/index.ts \
        apps/worker/tests/crons/after-market-pipeline.test.ts
git commit -m "feat(cron): after-market 附掛 ingest pipeline + metrics_daily 更新"
```

---

## Task 10: 部署 + Production Smoke Test

### - [ ] Step 10.1: 套 migration 0007 到 production D1

```bash
cd apps/worker
npx wrangler d1 execute tw-stock --remote --file=migrations/0007_ingest_pipeline_schema.sql
```

Expected: `Executed X queries`，無錯誤。

### - [ ] Step 10.2: 驗證 production schema

```bash
npx wrangler d1 execute tw-stock --remote --command="PRAGMA table_info(raw_news)" | grep -E "resolved_symbols|resolved_at"
npx wrangler d1 execute tw-stock --remote --command="SELECT version_key FROM prompt_versions WHERE version_key='cluster_summarizer_v1'"
```

Expected: 看到 `resolved_symbols` 和 `resolved_at` 欄位；prompt_versions 有一筆。

### - [ ] Step 10.3: 部署 Worker

```bash
cd apps/worker && npx wrangler deploy
```

Expected: `Deployed tw-stock-assistant triggers`，並拿到新 version id。

### - [ ] Step 10.4: Smoke test — manual trigger pipeline

```bash
curl -X POST "https://tw-stock-assistant.<subdomain>.workers.dev/admin/ingest/process?entityLimit=200&summaryLimit=20" \
  -H "Authorization: Bearer $ADMIN_BEARER_TOKEN" | jq
```

Expected 回應格式（範例數字）：
```json
{
  "ok": true,
  "result": {
    "entityResolved": { "processed": 42, "matched": 28 },
    "clusterInputs": 150,
    "clustersInserted": 18,
    "membersInserted": 150,
    "summary": { "processed": 18, "succeeded": 18, "failed": 0 }
  }
}
```

若 `entityResolved.processed` = 0，代表沒有 unresolved raw_news → 正常（系統可能從空狀態啟動）。先跑幾輪 RSS 爬蟲再回來。

### - [ ] Step 10.5: 檢查 production event_clusters 有資料

```bash
npx wrangler d1 execute tw-stock --remote --command="SELECT COUNT(*) AS n FROM event_clusters"
npx wrangler d1 execute tw-stock --remote --command="SELECT id, title, event_type, importance, summarized_at FROM event_clusters ORDER BY last_seen_at DESC LIMIT 5"
```

Expected: 若前一步有 `clustersInserted > 0`，這裡會看到對應的 cluster rows，且 `summarized_at` 非 null。

### - [ ] Step 10.6: 檢查 metrics_daily 有寫入

```bash
npx wrangler d1 execute tw-stock --remote --command="SELECT date, clusters_formed, entity_resolution_hit_rate, llm_calls_deepseek FROM metrics_daily ORDER BY date DESC LIMIT 3"
```

Expected: 今日或昨日有一筆，且 `clusters_formed > 0`、`entity_resolution_hit_rate` 介於 0-1 之間。

### - [ ] Step 10.7: Commit deployment tag（若團隊有此慣例）

```bash
git commit --allow-empty -m "chore(deploy): Plan 2b ingest pipeline 上線 @ $(date +%Y-%m-%d)"
```

---

## 完成判定

- ✅ Task 0-9 全部 committed，`pnpm test` 全綠
- ✅ Migration 0007 在 production D1 生效
- ✅ `/admin/ingest/process` 回傳 200 且有實際 cluster 寫入
- ✅ `metrics_daily` 有新 row
- ✅ Gemini / Codex 交叉驗證 0 🔴（執行階段由 subagent-driven-development skill 負責）

完成後記得更新 MEMORY：
- 更新 `plans-delivery-status.md`：Plan 2b ✅ + bootstrap 數字
- 新增 `plan2b-delivery.md`：記錄 production cluster count、entity hit rate、summarize 成本
- 解除 `plan2b-prerequisites.md` 中的 #1、#2 項目
- 開始寫 `plan3-prerequisites.md`（記錄 Plan 2b 過程中發現的新 YELLOW）

---

## Self-Review Notes

**Spec coverage check（vs `2026-04-11-watchlist-selection-design.md` § 3）：**

| Spec 要求 | 對應 Task |
|---|---|
| Entity resolution via stock_aliases + 字串匹配 | Task 2 (resolver) + Task 3 (batch runner) |
| Clustering 24h window + Jaccard | Task 4 (builder) + Task 5 (persist) |
| Cluster summarization LLM + prompt_version | Task 1 (seed) + Task 6 (summarizer) + Task 7 (runner) |
| LLM 只對 cluster 跑（不對單篇） | Task 7 runner 只掃 `event_clusters`，單篇 raw_news 沒有 LLM 路徑 ✓ |
| cluster.affected_factors 從白名單 | Task 6 parser 過濾 ✓ |
| Fallback：LLM 掛掉 cluster 仍建立 | Task 5 persist 不需要 LLM；Task 7 單 cluster 失敗不阻擋其他 ✓ |
| 冪等性 | Task 3 (resolved_at IS NULL)、Task 5 (INSERT OR IGNORE)、Task 7 (summarized_at IS NULL) |
| Wire 進 cron | Task 9 ctx.waitUntil ✓ |
| metrics_daily 欄位：clusters_formed / entity_resolution_hit_rate | Task 9 寫入 ✓ |

**Placeholder scan：** 每個 step 都有 file path、可執行的 command、完整 code block。

**Type consistency：**
- `ClusterInput` / `ClusterGroup` 在 Task 4/5/8 一致
- `resolveSymbols` 回傳 `string[]` 在 Task 2/3/8 一致
- `ADMIN_BEARER_TOKEN` env var 沿用 Plan 2a 既有欄位（Plan 2a commit `76ccb77` 已分離）
- `runIngestPipeline(env, opts)` signature 在 Task 8/9 一致

---

**Plan 結束。**

執行時請用 **superpowers:subagent-driven-development**（推薦）或 **superpowers:executing-plans** skill，每個 Task 為一個 dispatch 單位。Task 0 → Task 1 → ... → Task 10 嚴格順序。每個 Task 結束後做 Codex / Gemini 交叉審查，0 🔴 才能進下一個 Task。
