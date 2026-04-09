# Phase 1 — 資料收集骨架 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建立 Cloudflare Workers + D1 骨架，能週期性從 API 來源（FinMind / Finnhub / Alpha Vantage / RSS / PTT）抓資料，並接收來自 GitHub Actions Playwright 爬蟲（Threads / Dcard / CMoney）的 webhook，所有資料寫入 D1。

**Architecture:** Workers Pro 跑 cron + HTTP；D1 存資料；Workers Queue 平行處理 ingest jobs；GitHub Actions 跑 Playwright 抓 JS-heavy 社群網站，抓完用 HMAC 驗證的 webhook POST 到 Workers。

**Tech Stack:** TypeScript, Cloudflare Workers Pro, Wrangler 4, D1 (SQLite), Workers Queues, Vitest + @cloudflare/vitest-pool-workers, Playwright (in GitHub Actions, TypeScript)

**Spec reference:** `docs/superpowers/specs/2026-04-10-tw-stock-assistant-design.md` Phase 1（§3.1, §4 schema, §6 排程, §9 部署）

---

## File Structure

```
stock-analytics/
├── package.json                       # Workers app + scrapers monorepo root
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── .gitignore
├── .env.example                       # 列出所有需要的 secrets 名稱
├── apps/
│   ├── worker/                        # Cloudflare Worker
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── wrangler.toml
│   │   ├── vitest.config.ts
│   │   ├── migrations/
│   │   │   └── 0001_init_schema.sql   # 整個 spec §4 的 schema
│   │   ├── src/
│   │   │   ├── index.ts               # entry: { fetch, scheduled, queue }
│   │   │   ├── env.ts                 # Env interface
│   │   │   ├── db/
│   │   │   │   └── client.ts          # D1 helpers (insert raw_post, log job, ...)
│   │   │   ├── lib/
│   │   │   │   ├── auth.ts            # HMAC-SHA256 webhook signature verify
│   │   │   │   ├── rate-limit.ts      # sleep + exponential backoff
│   │   │   │   └── job-logger.ts      # ingest_jobs writer
│   │   │   ├── ingest/
│   │   │   │   ├── finmind.ts         # FinMind API client
│   │   │   │   ├── finnhub.ts
│   │   │   │   ├── alphavantage.ts
│   │   │   │   ├── rss.ts             # RSS feed parser
│   │   │   │   ├── ptt.ts             # PTT JSONP API client
│   │   │   │   └── types.ts           # NormalizedPost, NormalizedNews, NormalizedPrice
│   │   │   ├── crons/
│   │   │   │   ├── morning-fetch.ts   # 06:00: 啟動所有 API ingest
│   │   │   │   └── after-market.ts    # 13:35: 抓盤後價格與籌碼
│   │   │   └── http/
│   │   │       ├── router.ts          # path-based router
│   │   │       └── ingest-social.ts   # POST /ingest/social handler
│   │   └── tests/
│   │       ├── lib/
│   │       │   └── auth.test.ts
│   │       ├── ingest/
│   │       │   ├── finmind.test.ts
│   │       │   ├── finnhub.test.ts
│   │       │   ├── alphavantage.test.ts
│   │       │   ├── rss.test.ts
│   │       │   └── ptt.test.ts
│   │       └── http/
│   │           └── ingest-social.test.ts
│   └── scrapers/                      # GitHub Actions Playwright runner
│       ├── package.json
│       ├── tsconfig.json
│       ├── src/
│       │   ├── index.ts               # 主入口：跑所有 scraper 後 POST webhook
│       │   ├── threads.ts
│       │   ├── dcard.ts
│       │   ├── cmoney.ts
│       │   ├── webhook-client.ts      # HMAC sign + POST 到 Workers
│       │   └── types.ts               # 與 worker 共用的型別
│       └── tests/
│           └── webhook-client.test.ts
└── .github/
    └── workflows/
        └── scrape-social.yml          # 每 2h 觸發 + 手動 dispatch
```

**Why this layout:**
- pnpm workspace 兩個獨立 app（worker + scrapers），各自有 deps
- worker 內按職責切（ingest / crons / http / db / lib），每檔單一責任
- 共用型別放各自的 `types.ts`（避免跨 workspace import）
- migrations 用 wrangler 標準位置
- tests 鏡像 src 結構

---

## Task 1: Project Bootstrap

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.gitignore`, `.env.example`

- [ ] **Step 1: Create root package.json**

```json
{
  "name": "stock-analytics",
  "version": "0.0.0",
  "private": true,
  "packageManager": "pnpm@9.12.0",
  "scripts": {
    "dev": "pnpm --filter worker dev",
    "test": "pnpm -r test",
    "deploy": "pnpm --filter worker deploy"
  }
}
```

- [ ] **Step 2: Create pnpm-workspace.yaml**

```yaml
packages:
  - 'apps/*'
```

- [ ] **Step 3: Create tsconfig.base.json**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "isolatedModules": true,
    "verbatimModuleSyntax": false,
    "lib": ["ES2022"]
  }
}
```

- [ ] **Step 4: Create .gitignore**

```
node_modules/
dist/
.wrangler/
.dev.vars
.env
.env.local
*.log
.DS_Store
coverage/
```

- [ ] **Step 5: Create .env.example (documentation only)**

```
# Cloudflare Workers Secrets (set via: printf "%s" "$VAR" | npx wrangler secret put NAME)
FINMIND_TOKEN=
FINNHUB_KEY=
ALPHAVANTAGE_KEY=
DISCORD_BOT_TOKEN=
DISCORD_WEBHOOK_URL=
DISCORD_PUBLIC_KEY=
DISCORD_CHANNEL_ID=
ANTHROPIC_API_KEY=
INGEST_WEBHOOK_TOKEN=

# GitHub Actions Secrets (set via gh secret set)
INGEST_WEBHOOK_TOKEN=  # 與 Workers 同一個值
INGEST_WEBHOOK_URL=    # https://<worker>.workers.dev/ingest/social
```

- [ ] **Step 6: Verify and commit**

Run: `ls -la`
Expected: see all 5 files plus existing `docs/`

```bash
git add package.json pnpm-workspace.yaml tsconfig.base.json .gitignore .env.example
git commit -m "chore: monorepo bootstrap"
```

---

## Task 2: Worker Skeleton + Wrangler Config

**Files:**
- Create: `apps/worker/package.json`, `apps/worker/tsconfig.json`, `apps/worker/wrangler.toml`, `apps/worker/src/index.ts`, `apps/worker/src/env.ts`

- [ ] **Step 1: Create apps/worker/package.json**

```json
{
  "name": "worker",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "wrangler dev",
    "deploy": "wrangler deploy",
    "test": "vitest run",
    "test:watch": "vitest",
    "typecheck": "tsc --noEmit",
    "db:migrate:local": "wrangler d1 migrations apply stock-analytics --local",
    "db:migrate:remote": "wrangler d1 migrations apply stock-analytics --remote"
  },
  "devDependencies": {
    "@cloudflare/vitest-pool-workers": "^0.5.0",
    "@cloudflare/workers-types": "^4.20260101.0",
    "typescript": "^5.6.0",
    "vitest": "~2.1.0",
    "wrangler": "^4.0.0"
  }
}
```

- [ ] **Step 2: Create apps/worker/tsconfig.json**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "types": ["@cloudflare/workers-types"],
    "outDir": "./dist"
  },
  "include": ["src/**/*", "tests/**/*"]
}
```

- [ ] **Step 3: Create apps/worker/wrangler.toml**

```toml
name = "stock-analytics"
main = "src/index.ts"
compatibility_date = "2026-04-01"
compatibility_flags = ["nodejs_compat"]

[observability]
enabled = true

[[d1_databases]]
binding = "DB"
database_name = "stock-analytics"
database_id = "PLACEHOLDER_FILL_AFTER_d1_create"
migrations_dir = "migrations"

[triggers]
crons = [
  "0 22 * * *",   # 06:00 TPE = 22:00 UTC previous day (morning fetch)
  "35 5 * * 1-5"  # 13:35 TPE = 05:35 UTC weekdays (after-market fetch)
]
```

- [ ] **Step 4: Create apps/worker/src/env.ts**

```ts
export interface Env {
  DB: D1Database;

  // Secrets
  FINMIND_TOKEN: string;
  FINNHUB_KEY: string;
  ALPHAVANTAGE_KEY: string;
  INGEST_WEBHOOK_TOKEN: string;
}
```

- [ ] **Step 5: Create minimal apps/worker/src/index.ts**

```ts
import type { Env } from './env';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return new Response('stock-analytics worker', { status: 200 });
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    console.log('cron triggered:', event.cron);
  },
};
```

- [ ] **Step 6: Install deps**

Run: `cd apps/worker && pnpm install`
Expected: lockfile created, no errors.

- [ ] **Step 7: Typecheck passes**

Run: `cd apps/worker && pnpm typecheck`
Expected: exit 0, no errors.

- [ ] **Step 8: Commit**

```bash
git add apps/worker/ pnpm-lock.yaml
git commit -m "feat(worker): minimal Workers skeleton + wrangler config"
```

---

## Task 3: D1 Database Provisioning + Schema Migration

**Files:**
- Create: `apps/worker/migrations/0001_init_schema.sql`
- Modify: `apps/worker/wrangler.toml` (replace database_id placeholder)

- [ ] **Step 1: Create D1 database**

Run: `cd apps/worker && npx wrangler d1 create stock-analytics`
Expected: prints `database_id = "xxxxxxxx-xxxx-..."`. Copy this id.

- [ ] **Step 2: Update wrangler.toml database_id**

Replace `PLACEHOLDER_FILL_AFTER_d1_create` with the actual UUID printed in Step 1.

- [ ] **Step 3: Create migrations/0001_init_schema.sql with all 13 tables from spec §4**

```sql
-- ============================================================
-- 0001_init_schema.sql
-- Initial schema for tw-stock-assistant
-- ============================================================

-- 設定類
CREATE TABLE watchlist (
  symbol TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  notes TEXT
);

CREATE TABLE signal_weights (
  signal_key TEXT PRIMARY KEY,
  weight REAL NOT NULL,
  lower_bound REAL NOT NULL,
  upper_bound REAL NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  miss_count INTEGER NOT NULL DEFAULT 0,
  last_updated DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_reviewed_at DATETIME
);

-- 原始資料 (append-only)
CREATE TABLE raw_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT,
  content TEXT,
  mentioned_symbols TEXT,
  posted_at DATETIME,
  scraped_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sentiment REAL,
  UNIQUE(source, url)
);
CREATE INDEX idx_raw_posts_posted_at ON raw_posts(posted_at);
CREATE INDEX idx_raw_posts_source ON raw_posts(source);

CREATE TABLE raw_news (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT,
  summary TEXT,
  related_tw_symbols TEXT,
  published_at DATETIME,
  scraped_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sentiment REAL,
  UNIQUE(source, url)
);
CREATE INDEX idx_raw_news_published_at ON raw_news(published_at);

CREATE TABLE price_daily (
  symbol TEXT NOT NULL,
  date DATE NOT NULL,
  open REAL,
  high REAL,
  low REAL,
  close REAL,
  volume INTEGER,
  foreign_buy INTEGER,
  trust_buy INTEGER,
  dealer_buy INTEGER,
  margin_balance INTEGER,
  short_balance INTEGER,
  PRIMARY KEY (symbol, date)
);

-- 分析產物
CREATE TABLE signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  run_at DATETIME NOT NULL,
  session TEXT NOT NULL,
  signal_key TEXT NOT NULL,
  raw_value REAL NOT NULL,
  weighted_value REAL NOT NULL,
  evidence TEXT
);
CREATE INDEX idx_signals_run_at ON signals(run_at);
CREATE INDEX idx_signals_symbol ON signals(symbol);

CREATE TABLE recommendations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  session TEXT NOT NULL,
  action TEXT NOT NULL,
  star_rating INTEGER NOT NULL,
  entry_low REAL,
  entry_high REAL,
  take_profit REAL,
  stop_loss REAL,
  operation TEXT,
  reasoning TEXT,
  risks TEXT,
  evidence_posts TEXT,
  triggered_signals TEXT,
  total_score REAL,
  discord_message_id TEXT,
  outcome TEXT,
  outcome_pnl_pct REAL
);
CREATE INDEX idx_recommendations_symbol ON recommendations(symbol);
CREATE INDEX idx_recommendations_created_at ON recommendations(created_at);

-- 回饋與模擬
CREATE TABLE feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recommendation_id INTEGER NOT NULL REFERENCES recommendations(id),
  user_rating INTEGER,
  action TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio TEXT NOT NULL,
  recommendation_id INTEGER NOT NULL REFERENCES recommendations(id),
  symbol TEXT NOT NULL,
  entry_date DATE NOT NULL,
  entry_price REAL NOT NULL,
  shares INTEGER NOT NULL,
  exit_date DATE,
  exit_price REAL,
  exit_reason TEXT,
  pnl REAL,
  pnl_pct REAL
);
CREATE INDEX idx_positions_portfolio ON positions(portfolio);
CREATE INDEX idx_positions_open ON positions(portfolio, exit_date);

CREATE TABLE portfolio_snapshot (
  date DATE NOT NULL,
  portfolio TEXT NOT NULL,
  cash REAL NOT NULL,
  holdings_value REAL NOT NULL,
  total_value REAL NOT NULL,
  daily_pnl REAL,
  cumulative_pnl_pct REAL,
  PRIMARY KEY (date, portfolio)
);

CREATE TABLE llm_learning_cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  recommendation_id INTEGER NOT NULL REFERENCES recommendations(id),
  signal_snapshot TEXT NOT NULL,
  predicted TEXT NOT NULL,
  actual_outcome TEXT NOT NULL,
  pnl_pct REAL NOT NULL,
  lesson TEXT
);

CREATE TABLE weight_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  signal_key TEXT NOT NULL,
  current_weight REAL NOT NULL,
  proposed_weight REAL NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewed_at DATETIME,
  discord_message_id TEXT
);

CREATE TABLE ingest_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  started_at DATETIME NOT NULL,
  finished_at DATETIME,
  status TEXT NOT NULL,
  items_fetched INTEGER,
  error TEXT
);
CREATE INDEX idx_ingest_jobs_started_at ON ingest_jobs(started_at);
```

- [ ] **Step 4: Apply migration locally**

Run: `cd apps/worker && pnpm db:migrate:local`
Expected: `Migrations applied!` with 13 tables created.

- [ ] **Step 5: Verify tables exist locally**

Run: `cd apps/worker && npx wrangler d1 execute stock-analytics --local --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"`
Expected: 13 table names listed (excluding `_cf_KV` etc).

- [ ] **Step 6: Apply migration to remote D1**

Run: `cd apps/worker && pnpm db:migrate:remote`
Expected: `Migrations applied!` with 13 tables created on remote D1.

- [ ] **Step 7: Commit**

```bash
git add apps/worker/wrangler.toml apps/worker/migrations/
git commit -m "feat(db): D1 schema migration with 13 tables"
```

---

## Task 4: Vitest Setup + First Test (auth.ts HMAC verifier)

**Files:**
- Create: `apps/worker/vitest.config.ts`, `apps/worker/src/lib/auth.ts`, `apps/worker/tests/lib/auth.test.ts`

- [ ] **Step 1: Create apps/worker/vitest.config.ts**

```ts
import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
  test: {
    poolOptions: {
      workers: {
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          compatibilityFlags: ['nodejs_compat'],
        },
      },
    },
  },
});
```

- [ ] **Step 2: Write the failing test first (TDD red phase)**

Create `apps/worker/tests/lib/auth.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { verifyWebhookSignature, signWebhookBody } from '../../src/lib/auth';

describe('verifyWebhookSignature', () => {
  const secret = 'test-secret-token';
  const body = JSON.stringify({ posts: [{ id: 1 }] });

  it('returns true when signature matches body+secret', async () => {
    const sig = await signWebhookBody(body, secret);
    const result = await verifyWebhookSignature(body, sig, secret);
    expect(result).toBe(true);
  });

  it('returns false when signature is tampered', async () => {
    const sig = await signWebhookBody(body, secret);
    const tampered = sig.slice(0, -2) + 'aa';
    const result = await verifyWebhookSignature(body, tampered, secret);
    expect(result).toBe(false);
  });

  it('returns false when body is tampered', async () => {
    const sig = await signWebhookBody(body, secret);
    const tamperedBody = body + ' ';
    const result = await verifyWebhookSignature(tamperedBody, sig, secret);
    expect(result).toBe(false);
  });

  it('returns false when signature header is malformed', async () => {
    const result = await verifyWebhookSignature(body, 'not-hex', secret);
    expect(result).toBe(false);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `cd apps/worker && pnpm test`
Expected: FAIL — `Cannot find module '../../src/lib/auth'` or similar.

- [ ] **Step 4: Implement the minimal code to pass**

Create `apps/worker/src/lib/auth.ts`:

```ts
/**
 * HMAC-SHA256 signature for webhook bodies.
 * Used between GitHub Actions scrapers and Workers /ingest/social.
 */

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

function bufToHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBuf(hex: string): ArrayBuffer | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes.buffer;
}

export async function signWebhookBody(body: string, secret: string): Promise<string> {
  const key = await importKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return bufToHex(sig);
}

export async function verifyWebhookSignature(
  body: string,
  signatureHex: string,
  secret: string,
): Promise<boolean> {
  const sigBuf = hexToBuf(signatureHex);
  if (!sigBuf) return false;
  const key = await importKey(secret);
  return crypto.subtle.verify('HMAC', key, sigBuf, new TextEncoder().encode(body));
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `cd apps/worker && pnpm test`
Expected: 4 tests pass.

- [ ] **Step 6: Commit**

```bash
git add apps/worker/vitest.config.ts apps/worker/src/lib/auth.ts apps/worker/tests/lib/auth.test.ts
git commit -m "feat(lib): HMAC-SHA256 webhook signature verifier with tests"
```

---

## Task 5: D1 Client Helpers + Job Logger

**Files:**
- Create: `apps/worker/src/db/client.ts`, `apps/worker/src/lib/job-logger.ts`, `apps/worker/src/ingest/types.ts`, `apps/worker/tests/db/client.test.ts`

- [ ] **Step 1: Create normalized type definitions first**

Create `apps/worker/src/ingest/types.ts`:

```ts
export interface NormalizedPost {
  source: 'ptt' | 'threads' | 'dcard' | 'cmoney';
  url: string;
  title: string | null;
  content: string | null;
  mentioned_symbols: string[];
  posted_at: string | null; // ISO 8601
  sentiment: number | null;
}

export interface NormalizedNews {
  source: string;
  url: string;
  title: string | null;
  summary: string | null;
  related_tw_symbols: string[];
  published_at: string | null;
  sentiment: number | null;
}

export interface NormalizedPriceRow {
  symbol: string;
  date: string; // YYYY-MM-DD
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  foreign_buy: number | null;
  trust_buy: number | null;
  dealer_buy: number | null;
  margin_balance: number | null;
  short_balance: number | null;
}

export type IngestJobStatus = 'success' | 'partial' | 'failed';
```

- [ ] **Step 2: Write failing test for D1 client**

Create `apps/worker/tests/db/client.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { insertRawPosts, insertRawNews, insertPriceRows } from '../../src/db/client';
import type { NormalizedPost, NormalizedNews, NormalizedPriceRow } from '../../src/ingest/types';

describe('insertRawPosts', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM raw_posts').run();
  });

  it('inserts new posts and returns count', async () => {
    const posts: NormalizedPost[] = [
      {
        source: 'ptt',
        url: 'https://www.ptt.cc/bbs/Stock/M.1.A.001.html',
        title: '台積電強強滾',
        content: '今天外資狂買',
        mentioned_symbols: ['2330'],
        posted_at: '2026-04-09T03:00:00Z',
        sentiment: 0.7,
      },
    ];
    const inserted = await insertRawPosts(env.DB, posts);
    expect(inserted).toBe(1);

    const row = await env.DB.prepare('SELECT * FROM raw_posts WHERE url = ?')
      .bind(posts[0]!.url)
      .first<{ title: string; mentioned_symbols: string }>();
    expect(row?.title).toBe('台積電強強滾');
    expect(JSON.parse(row!.mentioned_symbols)).toEqual(['2330']);
  });

  it('skips duplicate (source, url) on second insert', async () => {
    const post: NormalizedPost = {
      source: 'ptt',
      url: 'https://www.ptt.cc/bbs/Stock/M.dup.html',
      title: 'dup',
      content: '',
      mentioned_symbols: [],
      posted_at: null,
      sentiment: null,
    };
    await insertRawPosts(env.DB, [post]);
    const second = await insertRawPosts(env.DB, [post]);
    expect(second).toBe(0);
  });
});

describe('insertRawNews', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM raw_news').run();
  });

  it('inserts news rows', async () => {
    const news: NormalizedNews[] = [
      {
        source: 'finnhub',
        url: 'https://example.com/n/1',
        title: 'NVDA earnings beat',
        summary: 'Q1 revenue +20%',
        related_tw_symbols: ['2330', '2454'],
        published_at: '2026-04-09T20:00:00Z',
        sentiment: 0.8,
      },
    ];
    const inserted = await insertRawNews(env.DB, news);
    expect(inserted).toBe(1);
  });
});

describe('insertPriceRows', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM price_daily').run();
  });

  it('inserts and upserts on (symbol, date) PK', async () => {
    const row: NormalizedPriceRow = {
      symbol: '2330',
      date: '2026-04-09',
      open: 580, high: 588, low: 578, close: 585, volume: 25000000,
      foreign_buy: 12000, trust_buy: 800, dealer_buy: -200,
      margin_balance: null, short_balance: null,
    };
    await insertPriceRows(env.DB, [row]);
    const updated = { ...row, close: 590 };
    await insertPriceRows(env.DB, [updated]);

    const result = await env.DB.prepare('SELECT close FROM price_daily WHERE symbol = ? AND date = ?')
      .bind('2330', '2026-04-09')
      .first<{ close: number }>();
    expect(result?.close).toBe(590);
  });
});
```

- [ ] **Step 3: Run test to confirm fail**

Run: `cd apps/worker && pnpm test`
Expected: FAIL — module not found.

- [ ] **Step 4: Implement apps/worker/src/db/client.ts**

```ts
import type { NormalizedPost, NormalizedNews, NormalizedPriceRow } from '../ingest/types';

export async function insertRawPosts(db: D1Database, posts: NormalizedPost[]): Promise<number> {
  if (posts.length === 0) return 0;
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO raw_posts
     (source, url, title, content, mentioned_symbols, posted_at, sentiment)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const batch = posts.map((p) =>
    stmt.bind(
      p.source,
      p.url,
      p.title,
      p.content,
      JSON.stringify(p.mentioned_symbols),
      p.posted_at,
      p.sentiment,
    ),
  );
  const results = await db.batch(batch);
  return results.reduce((acc, r) => acc + (r.meta.changes ?? 0), 0);
}

export async function insertRawNews(db: D1Database, news: NormalizedNews[]): Promise<number> {
  if (news.length === 0) return 0;
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO raw_news
     (source, url, title, summary, related_tw_symbols, published_at, sentiment)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const batch = news.map((n) =>
    stmt.bind(
      n.source,
      n.url,
      n.title,
      n.summary,
      JSON.stringify(n.related_tw_symbols),
      n.published_at,
      n.sentiment,
    ),
  );
  const results = await db.batch(batch);
  return results.reduce((acc, r) => acc + (r.meta.changes ?? 0), 0);
}

export async function insertPriceRows(db: D1Database, rows: NormalizedPriceRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const stmt = db.prepare(
    `INSERT INTO price_daily
     (symbol, date, open, high, low, close, volume, foreign_buy, trust_buy, dealer_buy, margin_balance, short_balance)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(symbol, date) DO UPDATE SET
       open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
       volume=excluded.volume, foreign_buy=excluded.foreign_buy, trust_buy=excluded.trust_buy,
       dealer_buy=excluded.dealer_buy, margin_balance=excluded.margin_balance, short_balance=excluded.short_balance`,
  );
  const batch = rows.map((r) =>
    stmt.bind(
      r.symbol, r.date, r.open, r.high, r.low, r.close, r.volume,
      r.foreign_buy, r.trust_buy, r.dealer_buy, r.margin_balance, r.short_balance,
    ),
  );
  const results = await db.batch(batch);
  return results.reduce((acc, r) => acc + (r.meta.changes ?? 0), 0);
}
```

- [ ] **Step 5: Run tests, expect pass**

Run: `cd apps/worker && pnpm test`
Expected: all tests in `client.test.ts` and `auth.test.ts` pass.

- [ ] **Step 6: Implement job-logger (no separate test, used by all ingest)**

Create `apps/worker/src/lib/job-logger.ts`:

```ts
import type { IngestJobStatus } from '../ingest/types';

export async function startJob(db: D1Database, source: string): Promise<number> {
  const result = await db
    .prepare('INSERT INTO ingest_jobs (source, started_at, status) VALUES (?, ?, ?)')
    .bind(source, new Date().toISOString(), 'success')
    .run();
  return result.meta.last_row_id as number;
}

export async function finishJob(
  db: D1Database,
  jobId: number,
  status: IngestJobStatus,
  itemsFetched: number,
  error?: string,
): Promise<void> {
  await db
    .prepare(
      'UPDATE ingest_jobs SET finished_at = ?, status = ?, items_fetched = ?, error = ? WHERE id = ?',
    )
    .bind(new Date().toISOString(), status, itemsFetched, error ?? null, jobId)
    .run();
}
```

- [ ] **Step 7: Commit**

```bash
git add apps/worker/src/db/ apps/worker/src/lib/job-logger.ts apps/worker/src/ingest/types.ts apps/worker/tests/db/
git commit -m "feat(db): D1 client helpers + job logger with TDD"
```

---

## Task 6: Rate Limiter + Backoff Helper

**Files:**
- Create: `apps/worker/src/lib/rate-limit.ts`, `apps/worker/tests/lib/rate-limit.test.ts`

- [ ] **Step 1: Write failing test**

Create `apps/worker/tests/lib/rate-limit.test.ts`:

```ts
import { describe, it, expect, vi } from 'vitest';
import { sleep, withRetry } from '../../src/lib/rate-limit';

describe('sleep', () => {
  it('resolves after the given milliseconds', async () => {
    const start = Date.now();
    await sleep(50);
    expect(Date.now() - start).toBeGreaterThanOrEqual(45);
  });
});

describe('withRetry', () => {
  it('returns value on first success', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    const result = await withRetry(fn, { maxAttempts: 3, baseDelayMs: 10 });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries up to maxAttempts on failure', async () => {
    const fn = vi.fn()
      .mockRejectedValueOnce(new Error('fail1'))
      .mockRejectedValueOnce(new Error('fail2'))
      .mockResolvedValueOnce('ok');
    const result = await withRetry(fn, { maxAttempts: 3, baseDelayMs: 1 });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('throws after maxAttempts exceeded', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('persistent'));
    await expect(
      withRetry(fn, { maxAttempts: 2, baseDelayMs: 1 }),
    ).rejects.toThrow('persistent');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('respects shouldRetry predicate (does not retry on 4xx)', async () => {
    const error = Object.assign(new Error('429'), { status: 429 });
    const fn = vi.fn().mockRejectedValue(error);
    await expect(
      withRetry(fn, {
        maxAttempts: 3,
        baseDelayMs: 1,
        shouldRetry: (e) => (e as { status?: number }).status !== 429,
      }),
    ).rejects.toThrow('429');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: Run test, expect fail**

Run: `cd apps/worker && pnpm test rate-limit`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

Create `apps/worker/src/lib/rate-limit.ts`:

```ts
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  shouldRetry?: (error: unknown) => boolean;
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOptions,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (opts.shouldRetry && !opts.shouldRetry(err)) {
        throw err;
      }
      if (attempt < opts.maxAttempts) {
        await sleep(opts.baseDelayMs * Math.pow(2, attempt - 1));
      }
    }
  }
  throw lastError;
}
```

- [ ] **Step 4: Run test, expect pass**

Run: `cd apps/worker && pnpm test rate-limit`
Expected: 4 tests pass.

- [ ] **Step 5: Commit**

```bash
git add apps/worker/src/lib/rate-limit.ts apps/worker/tests/lib/rate-limit.test.ts
git commit -m "feat(lib): sleep + withRetry exponential backoff helpers"
```

---

## Task 7: FinMind Client (台股價格 + 籌碼)

**Files:**
- Create: `apps/worker/src/ingest/finmind.ts`, `apps/worker/tests/ingest/finmind.test.ts`

**FinMind API reference:**
- Endpoint: `https://api.finmindtrade.com/api/v4/data`
- Auth: `Authorization: Bearer <token>` header
- Free tier: 300 req/hr
- Datasets used: `TaiwanStockPrice` (OHLCV), `TaiwanStockInstitutionalInvestorsBuySell` (三大法人), `TaiwanStockMarginPurchaseShortSale` (融資融券)
- Response shape: `{ data: [{ date, stock_id, ... }], status: 200, msg: 'success' }`

- [ ] **Step 1: Write failing test using fetch mock**

Create `apps/worker/tests/ingest/finmind.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fetchTaiwanStockPrice, fetchInstitutionalInvestors } from '../../src/ingest/finmind';

describe('fetchTaiwanStockPrice', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('parses FinMind response into NormalizedPriceRow[]', async () => {
    const mockResponse = {
      status: 200,
      msg: 'success',
      data: [
        {
          date: '2026-04-09',
          stock_id: '2330',
          Trading_Volume: 25000000,
          Trading_money: 0,
          open: 580,
          max: 588,
          min: 578,
          close: 585,
          spread: 5,
          Trading_turnover: 0,
        },
      ],
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(mockResponse), { status: 200 }),
    );

    const rows = await fetchTaiwanStockPrice('2330', '2026-04-01', '2026-04-09', 'TOKEN');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      symbol: '2330',
      date: '2026-04-09',
      open: 580,
      close: 585,
      volume: 25000000,
    });
  });

  it('throws on non-200 FinMind status (e.g. 402 quota exceeded)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 402, msg: 'Requests reach the upper limit' }), { status: 200 }),
    );
    await expect(
      fetchTaiwanStockPrice('2330', '2026-04-01', '2026-04-09', 'TOKEN'),
    ).rejects.toThrow(/upper limit|402/);
  });
});

describe('fetchInstitutionalInvestors', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('parses three-investor buy/sell into a map keyed by date', async () => {
    const mockResponse = {
      status: 200,
      msg: 'success',
      data: [
        { date: '2026-04-09', stock_id: '2330', name: 'Foreign_Investor', buy: 50000000, sell: 38000000 },
        { date: '2026-04-09', stock_id: '2330', name: 'Investment_Trust', buy: 1000000, sell: 200000 },
        { date: '2026-04-09', stock_id: '2330', name: 'Dealer_Self', buy: 500000, sell: 700000 },
      ],
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(mockResponse), { status: 200 }),
    );

    const map = await fetchInstitutionalInvestors('2330', '2026-04-09', '2026-04-09', 'TOKEN');
    expect(map.get('2026-04-09')).toEqual({
      foreign_buy: 12000000,
      trust_buy: 800000,
      dealer_buy: -200000,
    });
  });
});
```

- [ ] **Step 2: Run test, expect fail**

Run: `cd apps/worker && pnpm test finmind`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement apps/worker/src/ingest/finmind.ts**

```ts
import type { NormalizedPriceRow } from './types';

const FINMIND_BASE = 'https://api.finmindtrade.com/api/v4/data';

interface FinMindResponse<T> {
  status: number;
  msg: string;
  data: T[];
}

interface FinMindPriceRow {
  date: string;
  stock_id: string;
  Trading_Volume: number;
  open: number;
  max: number;
  min: number;
  close: number;
}

interface FinMindInstitutionalRow {
  date: string;
  stock_id: string;
  name: string; // 'Foreign_Investor' | 'Investment_Trust' | 'Dealer_Self' | ...
  buy: number;
  sell: number;
}

async function callFinMind<T>(
  dataset: string,
  params: Record<string, string>,
  token: string,
): Promise<T[]> {
  const url = new URL(FINMIND_BASE);
  url.searchParams.set('dataset', dataset);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`FinMind HTTP ${res.status}`);
  const json = (await res.json()) as FinMindResponse<T>;
  if (json.status !== 200) {
    throw new Error(`FinMind error ${json.status}: ${json.msg}`);
  }
  return json.data;
}

export async function fetchTaiwanStockPrice(
  symbol: string,
  startDate: string,
  endDate: string,
  token: string,
): Promise<NormalizedPriceRow[]> {
  const rows = await callFinMind<FinMindPriceRow>(
    'TaiwanStockPrice',
    { data_id: symbol, start_date: startDate, end_date: endDate },
    token,
  );
  return rows.map((r) => ({
    symbol: r.stock_id,
    date: r.date,
    open: r.open,
    high: r.max,
    low: r.min,
    close: r.close,
    volume: r.Trading_Volume,
    foreign_buy: null,
    trust_buy: null,
    dealer_buy: null,
    margin_balance: null,
    short_balance: null,
  }));
}

export interface InstitutionalDelta {
  foreign_buy: number;
  trust_buy: number;
  dealer_buy: number;
}

export async function fetchInstitutionalInvestors(
  symbol: string,
  startDate: string,
  endDate: string,
  token: string,
): Promise<Map<string, InstitutionalDelta>> {
  const rows = await callFinMind<FinMindInstitutionalRow>(
    'TaiwanStockInstitutionalInvestorsBuySell',
    { data_id: symbol, start_date: startDate, end_date: endDate },
    token,
  );
  const result = new Map<string, InstitutionalDelta>();
  for (const r of rows) {
    const existing = result.get(r.date) ?? { foreign_buy: 0, trust_buy: 0, dealer_buy: 0 };
    const delta = r.buy - r.sell;
    if (r.name === 'Foreign_Investor') existing.foreign_buy += delta;
    else if (r.name === 'Investment_Trust') existing.trust_buy += delta;
    else if (r.name === 'Dealer_Self' || r.name === 'Dealer_Hedging') existing.dealer_buy += delta;
    result.set(r.date, existing);
  }
  return result;
}

/**
 * High-level helper: fetch price + chips for a symbol and merge into NormalizedPriceRow[].
 */
export async function fetchSymbolDaily(
  symbol: string,
  startDate: string,
  endDate: string,
  token: string,
): Promise<NormalizedPriceRow[]> {
  const [prices, chips] = await Promise.all([
    fetchTaiwanStockPrice(symbol, startDate, endDate, token),
    fetchInstitutionalInvestors(symbol, startDate, endDate, token),
  ]);
  return prices.map((p) => {
    const c = chips.get(p.date);
    return c ? { ...p, foreign_buy: c.foreign_buy, trust_buy: c.trust_buy, dealer_buy: c.dealer_buy } : p;
  });
}
```

- [ ] **Step 4: Run test, expect pass**

Run: `cd apps/worker && pnpm test finmind`
Expected: 3 tests pass.

- [ ] **Step 5: Commit**

```bash
git add apps/worker/src/ingest/finmind.ts apps/worker/tests/ingest/finmind.test.ts
git commit -m "feat(ingest): FinMind client (price + institutional investors)"
```

---

## Task 8: Finnhub Client (US news for related TW symbols)

**Files:**
- Create: `apps/worker/src/ingest/finnhub.ts`, `apps/worker/tests/ingest/finnhub.test.ts`

**Finnhub API reference:**
- Endpoint: `https://finnhub.io/api/v1/company-news?symbol=NVDA&from=2026-04-01&to=2026-04-09&token=KEY`
- Free tier: 60 req/min
- Response: `[{ category, datetime, headline, image, related, source, summary, url, id }]`

- [ ] **Step 1: Write failing test**

Create `apps/worker/tests/ingest/finnhub.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fetchCompanyNews } from '../../src/ingest/finnhub';

describe('fetchCompanyNews', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('parses Finnhub news array into NormalizedNews[]', async () => {
    const mock = [
      {
        category: 'company',
        datetime: 1759993200,
        headline: 'NVDA Q1 Beat',
        summary: 'Revenue +20%',
        source: 'Reuters',
        url: 'https://www.reuters.com/n/1',
        related: 'NVDA',
        id: 1,
        image: '',
      },
    ];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(mock), { status: 200 }));

    const tickerToTwSymbols = { NVDA: ['2330', '2454'] };
    const news = await fetchCompanyNews('NVDA', '2026-04-01', '2026-04-09', 'KEY', tickerToTwSymbols);

    expect(news).toHaveLength(1);
    expect(news[0]).toMatchObject({
      source: 'finnhub:reuters',
      url: 'https://www.reuters.com/n/1',
      title: 'NVDA Q1 Beat',
      summary: 'Revenue +20%',
      related_tw_symbols: ['2330', '2454'],
    });
    expect(news[0]?.published_at).toBe(new Date(1759993200 * 1000).toISOString());
  });

  it('returns [] on empty response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('[]', { status: 200 }));
    const news = await fetchCompanyNews('NVDA', '2026-04-01', '2026-04-09', 'KEY', {});
    expect(news).toEqual([]);
  });

  it('throws on HTTP error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('rate limit', { status: 429 }));
    await expect(
      fetchCompanyNews('NVDA', '2026-04-01', '2026-04-09', 'KEY', {}),
    ).rejects.toThrow(/429/);
  });
});
```

- [ ] **Step 2: Run test, expect fail**

Run: `cd apps/worker && pnpm test finnhub`
Expected: FAIL.

- [ ] **Step 3: Implement**

Create `apps/worker/src/ingest/finnhub.ts`:

```ts
import type { NormalizedNews } from './types';

interface FinnhubNewsItem {
  category: string;
  datetime: number; // unix seconds
  headline: string;
  summary: string;
  source: string;
  url: string;
  related: string;
  id: number;
}

export async function fetchCompanyNews(
  symbol: string,
  fromDate: string,
  toDate: string,
  apiKey: string,
  tickerToTwSymbols: Record<string, string[]>,
): Promise<NormalizedNews[]> {
  const url = `https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(symbol)}&from=${fromDate}&to=${toDate}&token=${apiKey}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Finnhub HTTP ${res.status}`);
  const items = (await res.json()) as FinnhubNewsItem[];

  const tw = tickerToTwSymbols[symbol] ?? [];
  return items.map((it) => ({
    source: `finnhub:${it.source.toLowerCase()}`,
    url: it.url,
    title: it.headline,
    summary: it.summary,
    related_tw_symbols: tw,
    published_at: new Date(it.datetime * 1000).toISOString(),
    sentiment: null,
  }));
}
```

- [ ] **Step 4: Run test, expect pass**

Run: `cd apps/worker && pnpm test finnhub`
Expected: 3 tests pass.

- [ ] **Step 5: Commit**

```bash
git add apps/worker/src/ingest/finnhub.ts apps/worker/tests/ingest/finnhub.test.ts
git commit -m "feat(ingest): Finnhub company news client"
```

---

## Task 9: Alpha Vantage Client (US Market News + Sentiment)

**Files:**
- Create: `apps/worker/src/ingest/alphavantage.ts`, `apps/worker/tests/ingest/alphavantage.test.ts`

**Alpha Vantage API:**
- Endpoint: `https://www.alphavantage.co/query?function=NEWS_SENTIMENT&tickers=NVDA&apikey=KEY`
- Free tier: 25 req/day (use sparingly — daily once is enough)
- Response: `{ items: "10", feed: [{ title, url, time_published, summary, overall_sentiment_score, ticker_sentiment: [...] }] }`

- [ ] **Step 1: Write failing test**

Create `apps/worker/tests/ingest/alphavantage.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fetchNewsSentiment } from '../../src/ingest/alphavantage';

describe('fetchNewsSentiment', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('parses Alpha Vantage NEWS_SENTIMENT into NormalizedNews[]', async () => {
    const mock = {
      items: '1',
      feed: [
        {
          title: 'NVDA hits record',
          url: 'https://example.com/n/1',
          time_published: '20260409T203000',
          summary: 'AI demand accelerates',
          overall_sentiment_score: 0.45,
          source: 'CNBC',
          ticker_sentiment: [
            { ticker: 'NVDA', ticker_sentiment_score: '0.52' },
          ],
        },
      ],
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(mock), { status: 200 }));

    const news = await fetchNewsSentiment(['NVDA'], 'KEY', { NVDA: ['2330'] });
    expect(news).toHaveLength(1);
    expect(news[0]).toMatchObject({
      source: 'alphavantage:cnbc',
      title: 'NVDA hits record',
      sentiment: 0.45,
      related_tw_symbols: ['2330'],
    });
    expect(news[0]?.published_at).toMatch(/^2026-04-09T20:30/);
  });

  it('handles empty feed', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"items":"0","feed":[]}', { status: 200 }));
    const news = await fetchNewsSentiment(['NVDA'], 'KEY', {});
    expect(news).toEqual([]);
  });
});
```

- [ ] **Step 2: Run test, expect fail**

Run: `cd apps/worker && pnpm test alphavantage`
Expected: FAIL.

- [ ] **Step 3: Implement**

Create `apps/worker/src/ingest/alphavantage.ts`:

```ts
import type { NormalizedNews } from './types';

interface AVFeedItem {
  title: string;
  url: string;
  time_published: string; // 'YYYYMMDDTHHmmss'
  summary: string;
  source: string;
  overall_sentiment_score: number;
  ticker_sentiment: Array<{ ticker: string; ticker_sentiment_score: string }>;
}

interface AVResponse {
  items: string;
  feed?: AVFeedItem[];
}

function parseAVTimestamp(s: string): string {
  // 20260409T203000 -> 2026-04-09T20:30:00Z
  const y = s.slice(0, 4);
  const mo = s.slice(4, 6);
  const d = s.slice(6, 8);
  const h = s.slice(9, 11);
  const mi = s.slice(11, 13);
  const se = s.slice(13, 15);
  return `${y}-${mo}-${d}T${h}:${mi}:${se}Z`;
}

export async function fetchNewsSentiment(
  tickers: string[],
  apiKey: string,
  tickerToTwSymbols: Record<string, string[]>,
): Promise<NormalizedNews[]> {
  const url = `https://www.alphavantage.co/query?function=NEWS_SENTIMENT&tickers=${tickers.join(',')}&apikey=${apiKey}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`AlphaVantage HTTP ${res.status}`);
  const json = (await res.json()) as AVResponse;
  const feed = json.feed ?? [];
  return feed.map((it) => {
    const relatedTw = new Set<string>();
    for (const ts of it.ticker_sentiment) {
      const tw = tickerToTwSymbols[ts.ticker] ?? [];
      tw.forEach((s) => relatedTw.add(s));
    }
    return {
      source: `alphavantage:${it.source.toLowerCase()}`,
      url: it.url,
      title: it.title,
      summary: it.summary,
      related_tw_symbols: Array.from(relatedTw),
      published_at: parseAVTimestamp(it.time_published),
      sentiment: it.overall_sentiment_score,
    };
  });
}
```

- [ ] **Step 4: Run test, expect pass**

Run: `cd apps/worker && pnpm test alphavantage`
Expected: 2 tests pass.

- [ ] **Step 5: Commit**

```bash
git add apps/worker/src/ingest/alphavantage.ts apps/worker/tests/ingest/alphavantage.test.ts
git commit -m "feat(ingest): Alpha Vantage news sentiment client"
```

---

## Task 10: RSS Aggregator

**Files:**
- Create: `apps/worker/src/ingest/rss.ts`, `apps/worker/tests/ingest/rss.test.ts`

**Approach:** No external lib (avoid Workers compat headache). Use a small regex-based RSS 2.0 / Atom parser. Feeds we'll consume: Reuters Markets, Bloomberg, CNBC Markets, Yahoo Finance.

- [ ] **Step 1: Write failing test with sample RSS XML**

Create `apps/worker/tests/ingest/rss.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseRssFeed, fetchRssFeed } from '../../src/ingest/rss';

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Reuters Markets</title>
    <item>
      <title><![CDATA[NVDA hits record]]></title>
      <link>https://www.reuters.com/article/nvda-record</link>
      <description><![CDATA[NVIDIA reaches new high as AI demand accelerates]]></description>
      <pubDate>Wed, 09 Apr 2026 20:30:00 GMT</pubDate>
    </item>
    <item>
      <title>Fed signals hawkish</title>
      <link>https://www.reuters.com/fed-hawkish</link>
      <description>Powell hints at rate hold</description>
      <pubDate>Wed, 09 Apr 2026 18:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`;

describe('parseRssFeed', () => {
  it('extracts items from RSS 2.0 XML', () => {
    const items = parseRssFeed(SAMPLE_RSS, 'rss:reuters');
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      source: 'rss:reuters',
      url: 'https://www.reuters.com/article/nvda-record',
      title: 'NVDA hits record',
      summary: 'NVIDIA reaches new high as AI demand accelerates',
    });
    expect(items[0]?.published_at).toBe(new Date('Wed, 09 Apr 2026 20:30:00 GMT').toISOString());
  });
});

describe('fetchRssFeed', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('fetches and parses a feed URL', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(SAMPLE_RSS, { status: 200 }));
    const items = await fetchRssFeed('https://example.com/feed', 'rss:reuters');
    expect(items).toHaveLength(2);
  });

  it('throws on HTTP error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 500 }));
    await expect(fetchRssFeed('https://example.com/feed', 'rss:x')).rejects.toThrow(/500/);
  });
});
```

- [ ] **Step 2: Run test, expect fail**

Run: `cd apps/worker && pnpm test rss`
Expected: FAIL.

- [ ] **Step 3: Implement**

Create `apps/worker/src/ingest/rss.ts`:

```ts
import type { NormalizedNews } from './types';

const ITEM_RE = /<item\b[^>]*>([\s\S]*?)<\/item>/g;
const TAG_RE = (tag: string) => new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i');

function unwrap(text: string | undefined): string | null {
  if (!text) return null;
  const cdata = text.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
  if (cdata) return cdata[1]!.trim();
  return text.trim();
}

function extract(item: string, tag: string): string | null {
  const m = item.match(TAG_RE(tag));
  return m ? unwrap(m[1]) : null;
}

function parsePubDate(s: string | null): string | null {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export function parseRssFeed(xml: string, source: string): NormalizedNews[] {
  const items: NormalizedNews[] = [];
  let m: RegExpExecArray | null;
  ITEM_RE.lastIndex = 0;
  while ((m = ITEM_RE.exec(xml)) !== null) {
    const block = m[1]!;
    const url = extract(block, 'link') ?? '';
    if (!url) continue;
    items.push({
      source,
      url,
      title: extract(block, 'title'),
      summary: extract(block, 'description'),
      related_tw_symbols: [],
      published_at: parsePubDate(extract(block, 'pubDate')),
      sentiment: null,
    });
  }
  return items;
}

export async function fetchRssFeed(url: string, source: string): Promise<NormalizedNews[]> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'tw-stock-assistant/1.0' },
  });
  if (!res.ok) throw new Error(`RSS HTTP ${res.status} for ${url}`);
  const xml = await res.text();
  return parseRssFeed(xml, source);
}

export const DEFAULT_FEEDS: Array<{ url: string; source: string }> = [
  { url: 'https://www.reutersagency.com/feed/?best-topics=markets&post_type=best', source: 'rss:reuters' },
  { url: 'https://www.cnbc.com/id/10000664/device/rss/rss.html', source: 'rss:cnbc' },
  { url: 'https://feeds.finance.yahoo.com/rss/2.0/headline?s=^GSPC&region=US&lang=en-US', source: 'rss:yahoo' },
];
```

- [ ] **Step 4: Run test, expect pass**

Run: `cd apps/worker && pnpm test rss`
Expected: 3 tests pass.

- [ ] **Step 5: Commit**

```bash
git add apps/worker/src/ingest/rss.ts apps/worker/tests/ingest/rss.test.ts
git commit -m "feat(ingest): RSS aggregator (regex parser, no deps)"
```

---

## Task 11: PTT JSONP Scraper (Stock 板)

**Files:**
- Create: `apps/worker/src/ingest/ptt.ts`, `apps/worker/tests/ingest/ptt.test.ts`

**Approach:** PTT 公開的 web archive 是 HTML（無 JSON API）。但 `https://www.ptt.cc/bbs/Stock/index.html` 可以用 fetch + 簡單的 HTML scraping。處理 over18 cookie 問題（Stock 板不需要，但保險加上）。

- [ ] **Step 1: Write failing test with sample PTT HTML**

Create `apps/worker/tests/ingest/ptt.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parsePttIndex, fetchPttStockIndex, extractMentionedSymbols } from '../../src/ingest/ptt';

const SAMPLE_HTML = `<!DOCTYPE html>
<html><body>
<div class="r-list-container action-bar-margin bbs-screen">
  <div class="r-ent">
    <div class="title">
      <a href="/bbs/Stock/M.1759993200.A.001.html">[標的] 2330 台積電 多</a>
    </div>
    <div class="meta"><div class="author">user1</div><div class="date"> 4/09</div></div>
  </div>
  <div class="r-ent">
    <div class="title">
      <a href="/bbs/Stock/M.1759993300.A.002.html">[新聞] 鴻海 2317 與 NVDA 合作</a>
    </div>
    <div class="meta"><div class="author">user2</div><div class="date"> 4/09</div></div>
  </div>
  <div class="r-ent">
    <div class="title">(本文已被刪除)</div>
  </div>
</div>
</body></html>`;

describe('parsePttIndex', () => {
  it('extracts post titles + urls, ignores deleted', () => {
    const posts = parsePttIndex(SAMPLE_HTML);
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatchObject({
      url: 'https://www.ptt.cc/bbs/Stock/M.1759993200.A.001.html',
      title: '[標的] 2330 台積電 多',
    });
  });
});

describe('extractMentionedSymbols', () => {
  it('finds 4-digit stock codes in text', () => {
    expect(extractMentionedSymbols('[標的] 2330 台積電 多')).toEqual(['2330']);
    expect(extractMentionedSymbols('鴻海 2317 與 NVDA 合作 也看好 2454')).toEqual(['2317', '2454']);
    expect(extractMentionedSymbols('沒有股票')).toEqual([]);
  });

  it('does not match 4-digit numbers that are not in valid TW range', () => {
    // valid TW codes: 1101 ~ 9999 (mostly), but 0000 / 0001 obviously not
    expect(extractMentionedSymbols('版本 0001 不算')).toEqual([]);
  });
});

describe('fetchPttStockIndex', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('fetches and parses, returns NormalizedPost[]', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(SAMPLE_HTML, { status: 200 }));
    const posts = await fetchPttStockIndex();
    expect(posts).toHaveLength(2);
    expect(posts[0]?.source).toBe('ptt');
    expect(posts[0]?.mentioned_symbols).toEqual(['2330']);
  });
});
```

- [ ] **Step 2: Run test, expect fail**

Run: `cd apps/worker && pnpm test ptt`
Expected: FAIL.

- [ ] **Step 3: Implement**

Create `apps/worker/src/ingest/ptt.ts`:

```ts
import type { NormalizedPost } from './types';

const PTT_BASE = 'https://www.ptt.cc';
const STOCK_INDEX = `${PTT_BASE}/bbs/Stock/index.html`;

const ENT_RE = /<div class="r-ent">([\s\S]*?)<\/div>\s*<\/div>/g;
const TITLE_LINK_RE = /<div class="title">\s*<a href="([^"]+)">([^<]+)<\/a>/;

export function parsePttIndex(html: string): Array<{ url: string; title: string }> {
  const out: Array<{ url: string; title: string }> = [];
  let m: RegExpExecArray | null;
  ENT_RE.lastIndex = 0;
  while ((m = ENT_RE.exec(html)) !== null) {
    const block = m[1]!;
    const link = block.match(TITLE_LINK_RE);
    if (!link) continue; // deleted post has no <a>
    out.push({
      url: link[1]!.startsWith('http') ? link[1]! : `${PTT_BASE}${link[1]!}`,
      title: link[2]!.trim(),
    });
  }
  return out;
}

const SYMBOL_RE = /\b([1-9]\d{3})\b/g;
const VALID_PREFIX = /^[1-9]/;

export function extractMentionedSymbols(text: string): string[] {
  const found = new Set<string>();
  let m: RegExpExecArray | null;
  SYMBOL_RE.lastIndex = 0;
  while ((m = SYMBOL_RE.exec(text)) !== null) {
    const code = m[1]!;
    if (VALID_PREFIX.test(code)) found.add(code);
  }
  return Array.from(found);
}

export async function fetchPttStockIndex(): Promise<NormalizedPost[]> {
  const res = await fetch(STOCK_INDEX, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; tw-stock-assistant/1.0)',
      cookie: 'over18=1',
    },
  });
  if (!res.ok) throw new Error(`PTT HTTP ${res.status}`);
  const html = await res.text();
  const items = parsePttIndex(html);

  return items.map((it) => ({
    source: 'ptt' as const,
    url: it.url,
    title: it.title,
    content: null,
    mentioned_symbols: extractMentionedSymbols(it.title),
    posted_at: null, // index page doesn't have full timestamp; skip for now
    sentiment: null,
  }));
}
```

- [ ] **Step 4: Run test, expect pass**

Run: `cd apps/worker && pnpm test ptt`
Expected: 5 tests pass (3 describes, 5 total `it`).

- [ ] **Step 5: Commit**

```bash
git add apps/worker/src/ingest/ptt.ts apps/worker/tests/ingest/ptt.test.ts
git commit -m "feat(ingest): PTT Stock board index scraper"
```

---

## Task 12: HTTP /ingest/social Webhook Endpoint

**Files:**
- Create: `apps/worker/src/http/router.ts`, `apps/worker/src/http/ingest-social.ts`, `apps/worker/tests/http/ingest-social.test.ts`

- [ ] **Step 1: Write failing test**

Create `apps/worker/tests/http/ingest-social.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { signWebhookBody } from '../../src/lib/auth';
import type { NormalizedPost } from '../../src/ingest/types';

const SECRET = 'test-secret-token';

describe('POST /ingest/social', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM raw_posts').run();
    // override secret for the test
    (env as unknown as { INGEST_WEBHOOK_TOKEN: string }).INGEST_WEBHOOK_TOKEN = SECRET;
  });

  const samplePosts: NormalizedPost[] = [
    {
      source: 'threads',
      url: 'https://www.threads.net/@user/post/abc',
      title: '台積電好猛',
      content: '今天暴衝',
      mentioned_symbols: ['2330'],
      posted_at: '2026-04-09T05:00:00Z',
      sentiment: 0.8,
    },
  ];

  it('rejects request without signature header', async () => {
    const res = await SELF.fetch('https://example.com/ingest/social', {
      method: 'POST',
      body: JSON.stringify({ posts: samplePosts }),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(401);
  });

  it('rejects request with bad signature', async () => {
    const res = await SELF.fetch('https://example.com/ingest/social', {
      method: 'POST',
      body: JSON.stringify({ posts: samplePosts }),
      headers: { 'content-type': 'application/json', 'x-webhook-signature': 'deadbeef' },
    });
    expect(res.status).toBe(401);
  });

  it('accepts and inserts on valid signature', async () => {
    const body = JSON.stringify({ posts: samplePosts });
    const sig = await signWebhookBody(body, SECRET);
    const res = await SELF.fetch('https://example.com/ingest/social', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', 'x-webhook-signature': sig },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { inserted: number };
    expect(json.inserted).toBe(1);

    const row = await env.DB.prepare('SELECT title FROM raw_posts WHERE url = ?')
      .bind(samplePosts[0]!.url)
      .first<{ title: string }>();
    expect(row?.title).toBe('台積電好猛');
  });

  it('returns 400 on malformed JSON', async () => {
    const body = 'not json';
    const sig = await signWebhookBody(body, SECRET);
    const res = await SELF.fetch('https://example.com/ingest/social', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', 'x-webhook-signature': sig },
    });
    expect(res.status).toBe(400);
  });
});
```

- [ ] **Step 2: Run test, expect fail**

Run: `cd apps/worker && pnpm test ingest-social`
Expected: FAIL — 404 from `/ingest/social` (route not wired).

- [ ] **Step 3: Implement http/router.ts**

Create `apps/worker/src/http/router.ts`:

```ts
import type { Env } from '../env';
import { handleIngestSocial } from './ingest-social';

export async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/ingest/social' && request.method === 'POST') {
    return handleIngestSocial(request, env, ctx);
  }
  if (url.pathname === '/health') {
    return new Response('ok', { status: 200 });
  }
  return new Response('not found', { status: 404 });
}
```

- [ ] **Step 4: Implement http/ingest-social.ts**

Create `apps/worker/src/http/ingest-social.ts`:

```ts
import type { Env } from '../env';
import { verifyWebhookSignature } from '../lib/auth';
import { insertRawPosts } from '../db/client';
import { startJob, finishJob } from '../lib/job-logger';
import type { NormalizedPost } from '../ingest/types';

export async function handleIngestSocial(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
): Promise<Response> {
  const sig = request.headers.get('x-webhook-signature');
  if (!sig) return new Response('missing signature', { status: 401 });

  const body = await request.text();
  const valid = await verifyWebhookSignature(body, sig, env.INGEST_WEBHOOK_TOKEN);
  if (!valid) return new Response('invalid signature', { status: 401 });

  let payload: { posts: NormalizedPost[] };
  try {
    payload = JSON.parse(body);
  } catch {
    return new Response('malformed json', { status: 400 });
  }

  if (!Array.isArray(payload?.posts)) {
    return new Response('missing posts[]', { status: 400 });
  }

  const sources = new Set(payload.posts.map((p) => p.source));
  const jobId = await startJob(env.DB, `social:${Array.from(sources).join(',')}`);
  try {
    const inserted = await insertRawPosts(env.DB, payload.posts);
    await finishJob(env.DB, jobId, 'success', inserted);
    return Response.json({ inserted });
  } catch (err) {
    await finishJob(env.DB, jobId, 'failed', 0, (err as Error).message);
    return new Response('insert failed', { status: 500 });
  }
}
```

- [ ] **Step 5: Wire router into src/index.ts**

Replace `apps/worker/src/index.ts`:

```ts
import type { Env } from './env';
import { route } from './http/router';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(request, env, ctx);
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    console.log('cron triggered:', event.cron);
  },
};
```

- [ ] **Step 6: Run test, expect pass**

Run: `cd apps/worker && pnpm test ingest-social`
Expected: 4 tests pass.

- [ ] **Step 7: Commit**

```bash
git add apps/worker/src/http/ apps/worker/src/index.ts apps/worker/tests/http/
git commit -m "feat(http): /ingest/social webhook with HMAC verify"
```

---

## Task 13: Morning Fetch Cron Orchestrator

**Files:**
- Create: `apps/worker/src/crons/morning-fetch.ts`
- Modify: `apps/worker/src/index.ts` (wire scheduled handler)

- [ ] **Step 1: Implement morning-fetch.ts**

Create `apps/worker/src/crons/morning-fetch.ts`:

```ts
import type { Env } from '../env';
import { fetchSymbolDaily } from '../ingest/finmind';
import { fetchCompanyNews } from '../ingest/finnhub';
import { fetchNewsSentiment } from '../ingest/alphavantage';
import { fetchRssFeed, DEFAULT_FEEDS } from '../ingest/rss';
import { fetchPttStockIndex } from '../ingest/ptt';
import { insertPriceRows, insertRawNews, insertRawPosts } from '../db/client';
import { startJob, finishJob } from '../lib/job-logger';
import { sleep, withRetry } from '../lib/rate-limit';

// Map US tickers to TW supply-chain symbols (initial seed; expand later).
const TICKER_TO_TW: Record<string, string[]> = {
  NVDA: ['2330', '2454', '3037'],
  AAPL: ['2317', '2354', '3008'],
  TSLA: ['2308', '1536'],
  AMD: ['2330', '2454'],
};

const US_TICKERS_TO_FETCH = ['NVDA', 'AAPL', 'TSLA', 'AMD'];

function dateNDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 86400_000);
  return d.toISOString().slice(0, 10);
}

export async function runMorningFetch(env: Env): Promise<void> {
  console.log('[morning-fetch] start');

  // 1) Watchlist symbols → FinMind price + chips
  const watchlist = await env.DB.prepare('SELECT symbol FROM watchlist').all<{ symbol: string }>();
  const symbols = watchlist.results.map((r) => r.symbol);
  const start = dateNDaysAgo(7); // last 7 days to catch any missed
  const end = dateNDaysAgo(0);

  const finmindJob = await startJob(env.DB, 'finmind');
  let finmindCount = 0;
  try {
    for (const symbol of symbols) {
      const rows = await withRetry(
        () => fetchSymbolDaily(symbol, start, end, env.FINMIND_TOKEN),
        { maxAttempts: 3, baseDelayMs: 2000 },
      );
      finmindCount += await insertPriceRows(env.DB, rows);
      await sleep(500); // rate limit friendly
    }
    await finishJob(env.DB, finmindJob, 'success', finmindCount);
  } catch (err) {
    await finishJob(env.DB, finmindJob, 'partial', finmindCount, (err as Error).message);
  }

  // 2) Finnhub news for US tickers
  const finnhubJob = await startJob(env.DB, 'finnhub');
  let finnhubCount = 0;
  try {
    for (const ticker of US_TICKERS_TO_FETCH) {
      const news = await withRetry(
        () => fetchCompanyNews(ticker, start, end, env.FINNHUB_KEY, TICKER_TO_TW),
        { maxAttempts: 3, baseDelayMs: 1000 },
      );
      finnhubCount += await insertRawNews(env.DB, news);
      await sleep(1100); // 60/min limit
    }
    await finishJob(env.DB, finnhubJob, 'success', finnhubCount);
  } catch (err) {
    await finishJob(env.DB, finnhubJob, 'partial', finnhubCount, (err as Error).message);
  }

  // 3) Alpha Vantage (only once per day, 25/day limit)
  const avJob = await startJob(env.DB, 'alphavantage');
  try {
    const news = await fetchNewsSentiment(US_TICKERS_TO_FETCH, env.ALPHAVANTAGE_KEY, TICKER_TO_TW);
    const inserted = await insertRawNews(env.DB, news);
    await finishJob(env.DB, avJob, 'success', inserted);
  } catch (err) {
    await finishJob(env.DB, avJob, 'failed', 0, (err as Error).message);
  }

  // 4) RSS feeds
  const rssJob = await startJob(env.DB, 'rss');
  let rssCount = 0;
  try {
    for (const feed of DEFAULT_FEEDS) {
      try {
        const items = await fetchRssFeed(feed.url, feed.source);
        rssCount += await insertRawNews(env.DB, items);
      } catch (e) {
        console.error(`[rss] ${feed.source} failed:`, e);
      }
    }
    await finishJob(env.DB, rssJob, 'success', rssCount);
  } catch (err) {
    await finishJob(env.DB, rssJob, 'partial', rssCount, (err as Error).message);
  }

  // 5) PTT Stock board
  const pttJob = await startJob(env.DB, 'ptt');
  try {
    const posts = await withRetry(() => fetchPttStockIndex(), { maxAttempts: 3, baseDelayMs: 2000 });
    const inserted = await insertRawPosts(env.DB, posts);
    await finishJob(env.DB, pttJob, 'success', inserted);
  } catch (err) {
    await finishJob(env.DB, pttJob, 'failed', 0, (err as Error).message);
  }

  console.log('[morning-fetch] done');
}
```

- [ ] **Step 2: Wire into src/index.ts scheduled handler**

Replace `apps/worker/src/index.ts`:

```ts
import type { Env } from './env';
import { route } from './http/router';
import { runMorningFetch } from './crons/morning-fetch';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(request, env, ctx);
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    console.log('cron triggered:', event.cron);
    // 22:00 UTC = 06:00 TPE (next day) — morning fetch
    if (event.cron === '0 22 * * *') {
      ctx.waitUntil(runMorningFetch(env));
    }
    // 05:35 UTC weekdays = 13:35 TPE — after-market (Task 14)
    if (event.cron === '35 5 * * 1-5') {
      ctx.waitUntil(runMorningFetch(env)); // placeholder; replaced in Task 14
    }
  },
};
```

- [ ] **Step 3: Typecheck**

Run: `cd apps/worker && pnpm typecheck`
Expected: exit 0.

- [ ] **Step 4: Run all tests to ensure nothing broke**

Run: `cd apps/worker && pnpm test`
Expected: all previous tests still pass.

- [ ] **Step 5: Commit**

```bash
git add apps/worker/src/crons/morning-fetch.ts apps/worker/src/index.ts
git commit -m "feat(crons): morning fetch orchestrator (FinMind+Finnhub+AV+RSS+PTT)"
```

---

## Task 14: After-Market Fetch Cron

**Files:**
- Create: `apps/worker/src/crons/after-market.ts`
- Modify: `apps/worker/src/index.ts`

After-market 只需要重抓當天的價格與籌碼（盤後資料才齊全），其他來源已在凌晨抓過。

- [ ] **Step 1: Implement after-market.ts**

Create `apps/worker/src/crons/after-market.ts`:

```ts
import type { Env } from '../env';
import { fetchSymbolDaily } from '../ingest/finmind';
import { insertPriceRows } from '../db/client';
import { startJob, finishJob } from '../lib/job-logger';
import { sleep, withRetry } from '../lib/rate-limit';

function todayTpe(): string {
  // TPE = UTC+8; format YYYY-MM-DD
  const now = new Date(Date.now() + 8 * 3600_000);
  return now.toISOString().slice(0, 10);
}

export async function runAfterMarketFetch(env: Env): Promise<void> {
  console.log('[after-market] start');

  const watchlist = await env.DB.prepare('SELECT symbol FROM watchlist').all<{ symbol: string }>();
  const symbols = watchlist.results.map((r) => r.symbol);
  const today = todayTpe();

  const job = await startJob(env.DB, 'finmind:after-market');
  let count = 0;
  try {
    for (const symbol of symbols) {
      const rows = await withRetry(
        () => fetchSymbolDaily(symbol, today, today, env.FINMIND_TOKEN),
        { maxAttempts: 3, baseDelayMs: 2000 },
      );
      count += await insertPriceRows(env.DB, rows);
      await sleep(500);
    }
    await finishJob(env.DB, job, 'success', count);
  } catch (err) {
    await finishJob(env.DB, job, 'partial', count, (err as Error).message);
  }

  console.log('[after-market] done');
}
```

- [ ] **Step 2: Wire into index.ts (replace placeholder)**

Update `apps/worker/src/index.ts`:

```ts
import type { Env } from './env';
import { route } from './http/router';
import { runMorningFetch } from './crons/morning-fetch';
import { runAfterMarketFetch } from './crons/after-market';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(request, env, ctx);
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    console.log('cron triggered:', event.cron);
    if (event.cron === '0 22 * * *') {
      ctx.waitUntil(runMorningFetch(env));
    } else if (event.cron === '35 5 * * 1-5') {
      ctx.waitUntil(runAfterMarketFetch(env));
    }
  },
};
```

- [ ] **Step 3: Typecheck + tests**

Run: `cd apps/worker && pnpm typecheck && pnpm test`
Expected: typecheck OK, all tests pass.

- [ ] **Step 4: Commit**

```bash
git add apps/worker/src/crons/after-market.ts apps/worker/src/index.ts
git commit -m "feat(crons): after-market fetch (price + chips for today)"
```

---

## Task 15: Seed Watchlist (Migration)

**Files:**
- Create: `apps/worker/migrations/0002_seed_watchlist.sql`

Initial watchlist 是 spec §11 的開放問題之一。先放 5 檔 placeholder，使用者之後可手動增刪。

- [ ] **Step 1: Create seed migration**

Create `apps/worker/migrations/0002_seed_watchlist.sql`:

```sql
-- Initial watchlist seed. User should edit this list as needed.
INSERT OR IGNORE INTO watchlist (symbol, name, notes) VALUES
  ('2330', '台積電', '半導體龍頭，AI 主軸'),
  ('2317', '鴻海', 'AI server + Apple 供應鏈'),
  ('2454', '聯發科', 'IC 設計，手機+AI edge'),
  ('2308', '台達電', '電源管理，特斯拉/伺服器'),
  ('3037', '欣興', 'ABF 載板，Nvidia 供應');

-- Initial signal_weights from spec §5 (all 26 signals)
INSERT OR IGNORE INTO signal_weights (signal_key, weight, lower_bound, upper_bound) VALUES
  -- Technical
  ('rsi_oversold', 1.0, 0.5, 1.5),
  ('rsi_overbought', -1.0, -1.5, -0.5),
  ('macd_golden_cross', 1.2, 0.6, 1.8),
  ('macd_death_cross', -1.2, -1.8, -0.6),
  ('ma_breakout_60', 1.0, 0.5, 1.5),
  ('ma_breakdown_60', -1.0, -1.5, -0.5),
  ('kd_low_cross', 0.8, 0.4, 1.2),
  ('bb_lower_touch', 0.6, 0.3, 0.9),
  -- Chips
  ('foreign_buy_3d', 1.5, 0.75, 2.25),
  ('foreign_sell_3d', -1.5, -2.25, -0.75),
  ('trust_buy_5d', 1.3, 0.65, 1.95),
  ('dealer_self_buy', 0.6, 0.3, 0.9),
  ('chip_concentration', 1.0, 0.5, 1.5),
  ('margin_increase_warn', -0.8, -1.2, -0.4),
  -- Social
  ('social_heat_spike', 0.8, 0.4, 1.2),
  ('social_sentiment_positive', 0.6, 0.3, 0.9),
  ('social_sentiment_negative', -0.8, -1.2, -0.4),
  ('ptt_titles_explicit_buy', 0.4, 0.2, 0.6),
  ('social_contrarian_warn', -1.0, -1.5, -0.5),
  -- News
  ('us_supplychain_positive', 1.2, 0.6, 1.8),
  ('us_supplychain_negative', -1.2, -1.8, -0.6),
  ('industry_news_positive', 0.8, 0.4, 1.2),
  ('company_specific_news', 1.0, 0.5, 1.5),
  ('fed_hawkish', -0.5, -0.75, -0.25);
```

- [ ] **Step 2: Apply locally**

Run: `cd apps/worker && pnpm db:migrate:local`
Expected: migration applied.

- [ ] **Step 3: Verify**

Run: `cd apps/worker && npx wrangler d1 execute stock-analytics --local --command "SELECT COUNT(*) AS n FROM watchlist; SELECT COUNT(*) AS n FROM signal_weights"`
Expected: `n=5` and `n=24`.

- [ ] **Step 4: Apply remote**

Run: `cd apps/worker && pnpm db:migrate:remote`
Expected: migration applied.

- [ ] **Step 5: Commit**

```bash
git add apps/worker/migrations/0002_seed_watchlist.sql
git commit -m "feat(db): seed initial watchlist (5 stocks) + 24 signal weights"
```

---

## Task 16: Scrapers App Bootstrap (Playwright)

**Files:**
- Create: `apps/scrapers/package.json`, `apps/scrapers/tsconfig.json`, `apps/scrapers/src/types.ts`, `apps/scrapers/src/webhook-client.ts`, `apps/scrapers/tests/webhook-client.test.ts`

- [ ] **Step 1: Create scrapers package.json**

```json
{
  "name": "scrapers",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "tsc",
    "start": "node dist/index.js",
    "test": "vitest run",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "playwright": "^1.48.0"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "typescript": "^5.6.0",
    "vitest": "^2.1.0"
  }
}
```

- [ ] **Step 2: Create scrapers tsconfig.json**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "outDir": "./dist",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "types": ["node"]
  },
  "include": ["src/**/*", "tests/**/*"]
}
```

- [ ] **Step 3: Create types.ts (mirrors worker types)**

```ts
export interface NormalizedPost {
  source: 'threads' | 'dcard' | 'cmoney';
  url: string;
  title: string | null;
  content: string | null;
  mentioned_symbols: string[];
  posted_at: string | null;
  sentiment: number | null;
}
```

- [ ] **Step 4: Write failing test for webhook-client**

Create `apps/scrapers/tests/webhook-client.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { postToIngest, signBody } from '../src/webhook-client';

describe('signBody', () => {
  it('produces stable HMAC-SHA256 hex signature', async () => {
    const sig1 = await signBody('hello', 'secret');
    const sig2 = await signBody('hello', 'secret');
    expect(sig1).toBe(sig2);
    expect(sig1).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('postToIngest', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('POSTs body with x-webhook-signature header', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ inserted: 1 }), { status: 200 }),
    );
    const result = await postToIngest('https://example.com/ingest/social', 'secret', {
      posts: [],
    });
    expect(result.inserted).toBe(1);
    const call = fetchMock.mock.calls[0]!;
    const headers = call[1]?.headers as Record<string, string>;
    expect(headers['x-webhook-signature']).toMatch(/^[0-9a-f]{64}$/);
    expect(headers['content-type']).toBe('application/json');
  });

  it('throws on non-2xx response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('bad', { status: 401 }));
    await expect(
      postToIngest('https://example.com/ingest/social', 'secret', { posts: [] }),
    ).rejects.toThrow(/401/);
  });
});
```

- [ ] **Step 5: Install + run test (expect fail)**

Run: `cd apps/scrapers && pnpm install && pnpm test`
Expected: FAIL — module not found.

- [ ] **Step 6: Implement webhook-client.ts**

Create `apps/scrapers/src/webhook-client.ts`:

```ts
import { createHmac } from 'node:crypto';
import type { NormalizedPost } from './types';

export async function signBody(body: string, secret: string): Promise<string> {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export interface IngestPayload {
  posts: NormalizedPost[];
}

export interface IngestResult {
  inserted: number;
}

export async function postToIngest(
  url: string,
  secret: string,
  payload: IngestPayload,
): Promise<IngestResult> {
  const body = JSON.stringify(payload);
  const sig = await signBody(body, secret);
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-signature': sig,
    },
    body,
  });
  if (!res.ok) throw new Error(`ingest webhook HTTP ${res.status}`);
  return (await res.json()) as IngestResult;
}
```

- [ ] **Step 7: Run test, expect pass**

Run: `cd apps/scrapers && pnpm test`
Expected: 3 tests pass.

- [ ] **Step 8: Commit**

```bash
git add apps/scrapers/ pnpm-lock.yaml
git commit -m "feat(scrapers): bootstrap + webhook client with HMAC signing"
```

---

## Task 17: Threads / Dcard / CMoney Playwright Scrapers

**Files:**
- Create: `apps/scrapers/src/threads.ts`, `apps/scrapers/src/dcard.ts`, `apps/scrapers/src/cmoney.ts`, `apps/scrapers/src/index.ts`

Note: 這些網站的 DOM 結構會變，而且可能有 anti-bot。Playwright 用 headless Chromium，附 User-Agent。先做能跑起來的最小版本，後續抓不到再迭代。

- [ ] **Step 1: Create threads.ts (search for stock symbols)**

```ts
import type { Browser } from 'playwright';
import type { NormalizedPost } from './types';

const SEARCH_KEYWORDS = ['台股', '台積電', '0050', '航海王'];

export async function scrapeThreads(browser: Browser): Promise<NormalizedPost[]> {
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    locale: 'zh-TW',
  });
  const page = await ctx.newPage();
  const collected: NormalizedPost[] = [];

  for (const kw of SEARCH_KEYWORDS) {
    const url = `https://www.threads.net/search?q=${encodeURIComponent(kw)}&serp_type=default`;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(2000);

      const items = await page.$$eval(
        'article',
        (els) =>
          els.slice(0, 20).map((el) => {
            const link = el.querySelector('a[href*="/post/"]') as HTMLAnchorElement | null;
            const text = el.textContent?.trim() ?? '';
            return {
              url: link?.href ?? '',
              text: text.slice(0, 1000),
            };
          }),
      );

      for (const it of items) {
        if (!it.url) continue;
        collected.push({
          source: 'threads',
          url: it.url,
          title: it.text.slice(0, 100),
          content: it.text,
          mentioned_symbols: extractSymbols(it.text),
          posted_at: null,
          sentiment: null,
        });
      }
    } catch (err) {
      console.error(`[threads] keyword "${kw}" failed:`, err);
    }
  }

  await ctx.close();
  return dedupeByUrl(collected);
}

function extractSymbols(text: string): string[] {
  const re = /\b([1-9]\d{3})\b/g;
  return Array.from(new Set(Array.from(text.matchAll(re), (m) => m[1]!)));
}

function dedupeByUrl(posts: NormalizedPost[]): NormalizedPost[] {
  const seen = new Set<string>();
  return posts.filter((p) => {
    if (seen.has(p.url)) return false;
    seen.add(p.url);
    return true;
  });
}
```

- [ ] **Step 2: Create dcard.ts (Dcard 股票版)**

```ts
import type { Browser } from 'playwright';
import type { NormalizedPost } from './types';

export async function scrapeDcard(browser: Browser): Promise<NormalizedPost[]> {
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/124.0',
    locale: 'zh-TW',
  });
  const page = await ctx.newPage();
  const collected: NormalizedPost[] = [];

  try {
    await page.goto('https://www.dcard.tw/f/stock', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2000);

    const items = await page.$$eval('article a[href*="/f/stock/p/"]', (els) =>
      els.slice(0, 30).map((a) => {
        const anchor = a as HTMLAnchorElement;
        return {
          url: anchor.href,
          title: anchor.textContent?.trim() ?? '',
        };
      }),
    );

    for (const it of items) {
      if (!it.url) continue;
      collected.push({
        source: 'dcard',
        url: it.url,
        title: it.title,
        content: null,
        mentioned_symbols: extractSymbols(it.title),
        posted_at: null,
        sentiment: null,
      });
    }
  } catch (err) {
    console.error('[dcard] failed:', err);
  }

  await ctx.close();
  return collected;
}

function extractSymbols(text: string): string[] {
  const re = /\b([1-9]\d{3})\b/g;
  return Array.from(new Set(Array.from(text.matchAll(re), (m) => m[1]!)));
}
```

- [ ] **Step 3: Create cmoney.ts (CMoney 同學會)**

```ts
import type { Browser } from 'playwright';
import type { NormalizedPost } from './types';

export async function scrapeCMoney(browser: Browser): Promise<NormalizedPost[]> {
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/124.0',
    locale: 'zh-TW',
  });
  const page = await ctx.newPage();
  const collected: NormalizedPost[] = [];

  try {
    await page.goto('https://www.cmoney.tw/follow/channel/forumarticleboard', {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    await page.waitForTimeout(2000);

    const items = await page.$$eval('a[href*="/follow/article/"]', (els) =>
      els.slice(0, 30).map((a) => {
        const anchor = a as HTMLAnchorElement;
        return {
          url: anchor.href,
          title: anchor.textContent?.trim() ?? '',
        };
      }),
    );

    for (const it of items) {
      if (!it.url || !it.title) continue;
      collected.push({
        source: 'cmoney',
        url: it.url,
        title: it.title,
        content: null,
        mentioned_symbols: extractSymbols(it.title),
        posted_at: null,
        sentiment: null,
      });
    }
  } catch (err) {
    console.error('[cmoney] failed:', err);
  }

  await ctx.close();
  return collected;
}

function extractSymbols(text: string): string[] {
  const re = /\b([1-9]\d{3})\b/g;
  return Array.from(new Set(Array.from(text.matchAll(re), (m) => m[1]!)));
}
```

- [ ] **Step 4: Create index.ts orchestrator**

```ts
import { chromium } from 'playwright';
import { scrapeThreads } from './threads';
import { scrapeDcard } from './dcard';
import { scrapeCMoney } from './cmoney';
import { postToIngest } from './webhook-client';
import type { NormalizedPost } from './types';

async function main(): Promise<void> {
  const url = process.env.INGEST_WEBHOOK_URL;
  const secret = process.env.INGEST_WEBHOOK_TOKEN;
  if (!url || !secret) {
    console.error('missing INGEST_WEBHOOK_URL or INGEST_WEBHOOK_TOKEN');
    process.exit(1);
  }

  const browser = await chromium.launch({ headless: true });
  const all: NormalizedPost[] = [];

  try {
    const [threads, dcard, cmoney] = await Promise.allSettled([
      scrapeThreads(browser),
      scrapeDcard(browser),
      scrapeCMoney(browser),
    ]);

    if (threads.status === 'fulfilled') all.push(...threads.value);
    else console.error('threads failed:', threads.reason);

    if (dcard.status === 'fulfilled') all.push(...dcard.value);
    else console.error('dcard failed:', dcard.reason);

    if (cmoney.status === 'fulfilled') all.push(...cmoney.value);
    else console.error('cmoney failed:', cmoney.reason);
  } finally {
    await browser.close();
  }

  console.log(`scraped ${all.length} posts; posting to ingest...`);
  if (all.length === 0) {
    console.log('no posts to post; exiting cleanly');
    return;
  }

  const result = await postToIngest(url, secret, { posts: all });
  console.log(`ingest result:`, result);
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
```

- [ ] **Step 5: Typecheck**

Run: `cd apps/scrapers && pnpm typecheck`
Expected: exit 0.

- [ ] **Step 6: Commit**

```bash
git add apps/scrapers/src/
git commit -m "feat(scrapers): Threads/Dcard/CMoney Playwright scrapers + orchestrator"
```

---

## Task 18: GitHub Actions Workflow

**Files:**
- Create: `.github/workflows/scrape-social.yml`

- [ ] **Step 1: Create workflow file**

```yaml
name: Scrape Social Media

on:
  schedule:
    # Every 2 hours UTC, only during daytime TPE (00:00-14:00 UTC = 08:00-22:00 TPE)
    - cron: '0 0,2,4,6,8,10,12,14 * * *'
  workflow_dispatch:

jobs:
  scrape:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4

      - uses: pnpm/action-setup@v4
        with:
          version: 9

      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm

      - name: Install deps
        run: pnpm install --frozen-lockfile

      - name: Install Playwright Chromium
        run: pnpm --filter scrapers exec playwright install --with-deps chromium

      - name: Build scrapers
        run: pnpm --filter scrapers build

      - name: Run scrapers + post to ingest
        env:
          INGEST_WEBHOOK_URL: ${{ secrets.INGEST_WEBHOOK_URL }}
          INGEST_WEBHOOK_TOKEN: ${{ secrets.INGEST_WEBHOOK_TOKEN }}
        run: pnpm --filter scrapers start
```

- [ ] **Step 2: Commit**

```bash
git add .github/workflows/scrape-social.yml
git commit -m "ci: GitHub Actions workflow for social scrapers (every 2h)"
```

---

## Task 19: Secrets + Deploy + Smoke Test

This task is **manual** — needs to be done by the human operator (not automatable since it requires real API keys).

- [ ] **Step 1: Set Workers secrets**

For each secret, run (using `printf` per CLAUDE.md rule to avoid `\n` pollution):

```bash
cd apps/worker
printf "%s" "$FINMIND_TOKEN_VALUE" | npx wrangler secret put FINMIND_TOKEN
printf "%s" "$FINNHUB_KEY_VALUE" | npx wrangler secret put FINNHUB_KEY
printf "%s" "$ALPHAVANTAGE_KEY_VALUE" | npx wrangler secret put ALPHAVANTAGE_KEY
printf "%s" "$INGEST_TOKEN_VALUE" | npx wrangler secret put INGEST_WEBHOOK_TOKEN
```

Expected: each command prints `Success! Uploaded secret <NAME>`.

- [ ] **Step 2: Verify secrets list**

Run: `cd apps/worker && npx wrangler secret list`
Expected: 4 secrets listed.

- [ ] **Step 3: Deploy worker**

Run: `cd apps/worker && pnpm deploy`
Expected: prints `Published stock-analytics`, lists routes and cron triggers, prints worker URL.

Note the worker URL — you'll need it for GitHub secrets.

- [ ] **Step 4: Set GitHub Actions secrets**

Run (requires `gh` CLI):

```bash
gh secret set INGEST_WEBHOOK_URL --body "https://stock-analytics.<your-subdomain>.workers.dev/ingest/social"
gh secret set INGEST_WEBHOOK_TOKEN --body "<same value as Workers INGEST_WEBHOOK_TOKEN>"
```

Expected: each prints `Set Actions secret INGEST_WEBHOOK_URL` etc.

- [ ] **Step 5: Smoke test /health endpoint**

Run: `curl -s https://stock-analytics.<your-subdomain>.workers.dev/health`
Expected: `ok`

- [ ] **Step 6: Smoke test /ingest/social endpoint (no auth → 401)**

Run:
```bash
curl -i -X POST https://stock-analytics.<your-subdomain>.workers.dev/ingest/social \
  -H 'content-type: application/json' \
  -d '{"posts":[]}'
```
Expected: `HTTP/1.1 401 Unauthorized`, body `missing signature`.

- [ ] **Step 7: Manually trigger morning fetch via wrangler**

Run: `cd apps/worker && npx wrangler dev --test-scheduled` (in one terminal)
Then in another terminal: `curl "http://localhost:8787/__scheduled?cron=0+22+*+*+*"`
Expected: terminal shows `[morning-fetch] start ... done` log lines.

- [ ] **Step 8: Verify data landed in remote D1**

Run:
```bash
cd apps/worker && npx wrangler d1 execute stock-analytics --remote --command "
  SELECT source, COUNT(*) AS n FROM raw_news GROUP BY source;
  SELECT source, COUNT(*) AS n FROM raw_posts GROUP BY source;
  SELECT COUNT(*) AS n FROM price_daily;
  SELECT * FROM ingest_jobs ORDER BY id DESC LIMIT 10;
"
```
Expected: see rows in `raw_news` (rss/finnhub/alphavantage), `raw_posts` (ptt), `price_daily` (with 5 watchlist symbols × N days), and `ingest_jobs` showing `status=success`.

- [ ] **Step 9: Manually trigger GitHub Actions workflow**

Run: `gh workflow run scrape-social.yml`
Then: `gh run watch`
Expected: workflow completes successfully, log shows `scraped N posts; posting to ingest...` and `inserted: N`.

- [ ] **Step 10: Verify Threads/Dcard/CMoney data landed**

Run:
```bash
cd apps/worker && npx wrangler d1 execute stock-analytics --remote --command "
  SELECT source, COUNT(*) AS n FROM raw_posts GROUP BY source
"
```
Expected: see `threads`, `dcard`, `cmoney` with non-zero counts (or at least one of them — if all 3 are 0, the scrapers need debugging).

- [ ] **Step 11: Final commit (if any wrangler.toml updates from deploy)**

```bash
git status
# if changes:
git add apps/worker/wrangler.toml
git commit -m "chore: post-deploy config sync"
```

---

## Phase 1 Definition of Done

After Task 19:

- [ ] All 18 code tasks committed
- [ ] All vitest tests pass (`pnpm -r test`)
- [ ] All typecheck pass (`pnpm -r typecheck`)
- [ ] Worker deployed to Cloudflare with cron triggers active
- [ ] D1 has both schema migrations applied
- [ ] At least one successful run of `runMorningFetch` writing data to D1
- [ ] At least one successful GitHub Actions run posting to `/ingest/social`
- [ ] `ingest_jobs` table shows `status='success'` for all 5 ingest sources

When all checkboxes ticked, Phase 1 is complete and Phase 2 (Signal Engine) plan can be written.

---

## Self-Review Notes

**Spec coverage check (Phase 1 only):**
- ✅ §3.1 Scrapers (Workers + GitHub Actions split): Tasks 7-12, 16-18
- ✅ §4 D1 schema: Task 3, 15
- ✅ §6 排程 (06:00, 13:35): Task 13, 14
- ✅ §9 Secrets + printf rule: Task 19
- ✅ §8 失敗處理 (job logger, retry): Tasks 5, 6, 13

**Out of scope for this plan (deferred to later phases):**
- Phase 2: Signal Engine, Candidate Filter
- Phase 3: LLM Analyzer, Discord Publisher
- Phase 4: Simulation, Feedback
- Phase 5: Weight Review

**Type consistency:** `NormalizedPost` / `NormalizedNews` / `NormalizedPriceRow` defined once in `apps/worker/src/ingest/types.ts` and mirrored in `apps/scrapers/src/types.ts`. All ingest functions return these types. D1 client takes these types. ✅

**No placeholders:** Every step has actual code or actual command. The only "placeholder" is `database_id = "PLACEHOLDER..."` in wrangler.toml which is explicitly filled in Task 3 Step 2. The Task 19 manual env var values use `$VAR` shell substitution which is real bash, not a documentation placeholder.
