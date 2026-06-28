# Tech Stack — Stock Analytics (台股個人操作助手)

## Platform
- **Runtime**: Cloudflare Workers Pro (user 已付費)
- **DB**: ~~Cloudflare D1 (SQLite)~~ 已刪除（2026-06-14，`wrangler d1 delete stock-analytics`，資料不可逆清除）。
  - 原 UUID `f50bffcf-bf70-45ce-a2d5-5c5b0448ebe1` / Name `stock-analytics` / APAC / CF Account `f9916b95...`
  - migrations SQL 仍在 `apps/worker/migrations/`，要重建可 `wrangler d1 create` 後重套。
- **Queues**: scraper-queue, analysis-queue, llm-queue (待 Task 5+ 建立)
- **Scheduled tasks**: ~~Workers Cron Triggers~~ 已隨 prod Worker 下架（2026-06-14）。`scheduled()` handler code 仍在 `src/index.ts`，但無 `wrangler.toml` triggers，不再執行。
- **Deploy**: 已下架（2026-06-14）。prod Worker `stock-analytics` 已 `wrangler delete`，repo 移除 `wrangler.toml` + deploy/remote-migrate scripts。專案歸檔，不再部署。
- **Test runner config**: `apps/worker/wrangler.test.toml` 只供 `@cloudflare/vitest-pool-workers` 建立本地 Miniflare/D1 測試 binding，不是 production deploy config。
- **Git email**: `acejou27@gmail.com`

## Language & Tooling
- **Language**: TypeScript strict mode + `noUncheckedIndexedAccess`
- **Package manager**: pnpm 9.12.0 (workspaces)
- **Monorepo layout**:
  - `apps/worker/` — Cloudflare Worker（唯一 app；`apps/scrapers/` 已於 2026-04-24 下架）
- **Test framework**: Vitest 2.1.x + `@cloudflare/vitest-pool-workers`
  - ⚠️ Pool-workers 只在 ASCII 路徑可用（見 §Gotchas）
- **Typecheck**: `tsc --noEmit`

## External APIs & Secrets
Stored via `printf "%s" "$VAR" | npx wrangler secret put NAME`（防 `\n` 污染）：
- `FINMIND_TOKEN` — FinMind 台股價格+籌碼
- `FINNHUB_KEY` — US company news
- `ALPHAVANTAGE_KEY` — news sentiment (free tier 25/day)
- ~~`DISCORD_*`~~ — 已移除（2026-06-14，Discord secret config 下架；`src/discord/` code 保留供參考）
- `ANTHROPIC_API_KEY` — Claude (Haiku 清洗 + Sonnet 分析)
- `INGEST_WEBHOOK_TOKEN` — HMAC-SHA256 shared secret for `/ingest/social`（暫留：scrapers 已下架，endpoint 保留供未來 ingestion 重建）

## Data Sources
- **Workers 裡直接抓**：PTT (HTML)、FinMind、Finnhub、Alpha Vantage、RSS (Reuters/CNBC/Yahoo)
- **已下架（2026-04-24）**：Threads / Dcard / CMoney 社群爬蟲（目標網站全面反爬：Dcard CF 403、CMoney URL 404、Threads 強制登入）。原 `.github/workflows/scrape-social.yml` 與 `apps/scrapers/` 已刪除。Worker 的 `/ingest/social` endpoint 暫留供未來 ingestion 通道重建。

## Key Architectural Decisions
- **不用 Durable Objects**：單用戶不需要
- **不用 Discord Gateway (WebSocket)**：HTTP Interactions + Buttons 即可（3 秒 ACK → `ctx.waitUntil()` 處理重活）
- **LLM 兩階段**：Haiku 4.5 清洗 raw posts → Sonnet 4.6 分析
- **Weight learning 半自動**：貝氏更新 + 硬上下界 + 人工核可（避免小樣本 overfit）
- **模擬倉雙模式**：auto (benchmark) + manual (用戶挑)，100 萬起始

## Gotchas
- **❌ 不可放非 ASCII 路徑**：`@cloudflare/vitest-pool-workers` 會壞（URI-encode path → workerd resolver 找不到 `cloudflare:test-internal`）。全 ASCII 路徑是強制要求。詳見 `~/.claude/skills/auto-skill/knowledge-base/cloudflare-workers-non-ascii-path.md`
- **環境變數設定用 `printf` 不用 `echo`**：防 `\n` 污染 webhook secret 比對
- **Wrangler whoami 顯示 OAuth token**：不要手動登出，否則後面所有 CLI 操作會壞

## Repository Structure (以 Task 4 結束時的狀態)
```
stock-analytics/
├── docs/superpowers/
│   ├── specs/2026-04-10-tw-stock-assistant-design.md
│   └── plans/2026-04-10-phase1-data-collection.md
├── apps/worker/                          # 唯一 app
│   ├── migrations/0001_init_schema.sql (13 tables)
│   ├── src/
│   │   ├── index.ts (fetch + scheduled handlers, 目前是 skeleton)
│   │   ├── env.ts (Env interface)
│   │   └── lib/auth.ts (HMAC-SHA256 sign/verify)
│   ├── tests/lib/auth.test.ts (4 passing)
│   ├── package.json, tsconfig.json  # production wrangler.toml 已於 2026-06-14 移除
│   ├── wrangler.test.toml  # test-only Miniflare/D1 binding config
│   └── vitest.config.ts (⚠️ 搬路徑後需改回 defineWorkersConfig)
├── package.json, pnpm-workspace.yaml, tsconfig.base.json
├── .env.example, .gitignore
└── TECH-STACK.md (this file)
```
