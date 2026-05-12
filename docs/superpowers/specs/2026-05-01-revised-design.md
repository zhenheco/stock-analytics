# Stock Analytics 系統設計修訂版（v1.1 + v2 規劃）

**Date**: 2026-05-01
**Status**: Draft, pending cross-review
**Supersedes (部分章節)**: `2026-04-11-watchlist-selection-design.md`
**Companion**: `2026-04-10-tw-stock-assistant-design.md`

---

## 0. 修訂摘要（vs 2026-04-11 版的 delta）

| 區塊 | 原 spec | 現況（2026-05-01） | 處理 |
|------|---------|-------------------|------|
| 社群來源 | Threads/Dcard/CMoney + PTT | 三家 2026-04-24 全下架（反爬擋住） | §2.1 移除三家、PTT 保留 |
| Watchlist seed | 60 支全 `is_pinned=1` | 同 | 確認 |
| Watchlist add 自動觸發 | 未提（僅 cron 觸發） | `/track` + admin add 都自動跑 onboarding | §2.3 補入 spec |
| Pipeline B 觸發 | 未明示 cron | 已接 14:00 post-market cron（after-market.ts:65） | §1.B 確認 |
| Replacement 執行 | 「建議 add/remove → 用戶決定」 | digest 純 webhook 推播，**沒 button、沒真執行** | §5 P5 改造範圍 |
| `/track` NL 介面 | spec 只列 slash | slash `/track` 已實作 + 中文/代號雙向 alias 解析 | §6 新增「NL relay」 |
| Paper trading | cron 跑 auto/manual 雙倉 | 沒互動式指令 | §7 新章節（v1.5） |
| Real trade tracking | 不在 v1 範圍 | 不存在 | §8 v2 規劃 |

---

## 1. 系統現況快照

### A. Pipeline A — 每日操作建議（已運轉）

```
06:00 morning-fetch    →  抓 FinMind + Finnhub + AlphaVantage + RSS + PTT
08:00 signal engine    →  watchlist 100 支 × 23 訊號 → filter (|score|≥2.5 + ≥2 類)
08:00 LLM pipeline     →  Haiku 清洗 → Sonnet 分析 → recommendations 表
08:25 Discord publish  →  pre-market digest（含 entry / SL / TP / star rating）
13:35 after-market     →  抓收盤價量籌碼 + ingest pipeline (cluster + entity resolve)
14:00 post-market LLM  →  同 08:00 流程，session = post_market
14:35 Discord publish  →  post-market digest
14:40 simulation       →  雙模擬倉 mark-to-market
週日 20:00 weight review → 貝氏更新訊號權重
月初 22:00 universe refresh → TWSE/TPEx 上市清單月更
```

### B. Pipeline B — Watchlist 換股建議（已運轉但未閉環）

```
13:35 ingest pipeline    →  cluster + entity resolve + summarize
↓ (內嵌在 after-market.ts)
14:00 candidate scoring  →  4 層 scoring (rule 0.4 / stat 0.2 / llm 0.1 / tech 0.2 / liq 0.1)
                         →  top 50 寫 candidates 表
14:00 candidate digest   →  Discord webhook 推「建議新增/移除」
                         ❌ digest 純單向推播，沒 button
                         ❌ replacement 是 dry-run，watchlist 沒實際變動
                         ❌ per_theme_max 政策未套用
```

---

## 2. 偏離 spec 的部分（修正進 spec）

### 2.1 社群來源全面下架（2026-04-24 commit `181f5a6`）

**影響**：
- Pipeline A 的 5 個 `social_*` 訊號量級驟降（只剩 PTT 來源）
- Pipeline B Loop 1 cluster 會變稀疏 → rule_score 上游證據減少

**補救**（已生效或計畫）：
- ✅ rule-scorer 用 48h window（原 24h）抵銷稀疏度
- ✅ 2026-05-12 決策：v1.5 不新增社群 scraping source；先用 RSS/新聞/籌碼補強，保留 `/ingest/social` 作為未來合法來源接入點
- ⚠ 中期候選：Yahoo 股票討論區 / CMoney 股市爆料同學會只做人工觀察，不寫自動 scraper，除非取得 API/授權或明確允許的資料介面
- ⚠ 長期：v2 才評估 Threads 合法 API（若 Meta 開）/ Dcard 正式 API 或其他取得同意的社群資料合作

**保留**：
- `/ingest/social` HMAC endpoint 暫不刪，作為未來 ingestion 通道重建備位
- `apps/scrapers/` 目錄已刪

**2026-05-12 social source evaluation**：

| Source | Access method | Reliability | Legal / ToS risk | Decision |
|--------|---------------|-------------|------------------|----------|
| Yahoo 股票討論區 | Public page / unofficial API only | Medium；版面與 API 可能變動 | High；Yahoo API terms are credential/program scoped and not a blanket forum-scraping grant | Defer |
| CMoney 股市爆料同學會 | Public `api.cmoney.tw/forum/*` pages observed | Medium；有登入、P 點、APP 導流與付費內容邊界 | High；未找到正式 public ingestion API/授權條款可支撐自動化 | Defer |
| Public Discord channels | Discord bot API only after server/admin consent | High if owned/consented server; poor for arbitrary public servers | High without consent；Discord Developer Policy forbids mining or scraping Discord services | Only allowed for owned/explicitly consented channels |
| Dcard 股票板 | Public web pages | Medium；robots currently only disallows `/emails/activate`, but this is not product/API permission | Medium-High；no official stock-board API contract identified | Defer |

Source notes:
- Yahoo API terms: https://legal.yahoo.com/us/en/yahoo/terms/product-atos/apitnc/index.html
- Discord Developer Policy: https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy
- Dcard robots: https://www.dcard.tw/robots.txt
- CMoney observed public forum pages: https://api.cmoney.tw/forum/popular/buzz

**Decision**: close the v1.5 social-source gap by explicitly deferring automated social expansion. No vertical-slice implementation issue is created until a source is either licensed, owned/consented, or documented as an official API with acceptable terms and cost. The measurable mitigation for v1.5 remains the 48h cluster window plus higher-quality RSS/news coverage.

### 2.2 Watchlist seed 60 支全 pin（冷啟動）

`is_pinned=1` → replacement 不會動到 → 給 metrics 4 週累積期。
**unpin 條件**（建議寫入 spec）：
- 累積 ≥ 4 週 metrics_daily
- 該股最近 30 天無新事件 cluster 命中
- candidate_score 連續 14 天 < 2.0

達標的批次 unpin（一次最多 10 支），留下動態池逐步換血。

### 2.3 Watchlist add 自動觸發 onboarding analysis

實作位置：`discord/interactions.ts:85` 與 `http/admin-watchlist.ts:104`。

行為：`ctx.waitUntil(runOnboardingAnalysis(env, symbol))` —
- 立即跑一次 Sonnet 分析（不等 next cron）
- 結果寫入 recommendations 表 + 推 Discord
- 失敗只 log，不阻擋 add 動作

---

## 3. 設計原則（含 v2 新增功能）

1. **slash 為主、NL 為輔**：重要操作（買賣下單、實單記帳）必走 slash command；自由訊息走 NL 解析後 **回 confirm prompt 再執行**（避免誤判金流動作）
2. **Haiku 為 NL router，不用 Workers AI**：理由 — 已付 Anthropic API、Haiku 4.5 NL→JSON 結構化品質高、與現有 LLM pipeline 一致
3. **實單與模擬倉嚴格隔離**：兩套 schema、兩套 endpoint、UI 顯示區隔（實單 🔴 / 模擬 🔵）
4. **合規免責聲明**（強制）：所有 digest / 互動回應 footer 加：「本資訊僅供學術研究與模擬用途，不構成投資建議。投資有風險，請審慎評估。」
5. **每筆動作可追溯**：watchlist / paper / real 三個 ledger 都同步寫 `decision_log`（已有），加 `audit_trail` 欄位記錄觸發來源（discord_track / nl_relay / admin_api / cron）
6. **NL 輸出嚴格白名單驗證**（防 LLM 注入）：Haiku 回傳的 args 進 SQL/執行層前**必過 schema 驗證**：
   - `symbol`：regex `^\d{4,6}[A-Z]?$`（含可能的 ETF 字母尾碼）+ universe 表存在性檢查
   - `qty`：正整數、≤ 10000 張
   - `price`：正數、≤ 99999 元
   - `stop_loss_pct` / `take_profit_pct`：-50% ~ +200% 範圍
   - 任一驗證失敗 → reply「參數異常，請改打 slash」+ 寫 nl_intent_log.executed=0
7. **Discord interaction 一律 deferred 模式**（防 3s timeout）：
   - 所有 button click handler 必須 `ctx.waitUntil(actualWork)` + 立即 `Response.json({type: 6})` (DEFERRED_UPDATE_MESSAGE)
   - 結果用 `followup webhook` 編輯訊息回報
   - 現有 `interactions.ts:240` 已遵循此 pattern，新增 confirm flow 必須延續

---

## 4. Schema 變更（v2 新增）

### 4.1 Paper Trading（v1.5）

```sql
CREATE TABLE paper_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  qty INTEGER NOT NULL CHECK (qty > 0),               -- 股
  price REAL NOT NULL CHECK (price > 0),              -- 成交價
  fee REAL NOT NULL DEFAULT 0,                        -- 模擬手續費
  tax REAL NOT NULL DEFAULT 0,                        -- 模擬證交稅
  executed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  source TEXT NOT NULL CHECK (source IN ('slash', 'nl_relay', 'auto_signal')),
  note TEXT,
  realized_pnl REAL,                                  -- 賣出時填，買入留 NULL
  lot_id INTEGER,                                     -- 買入：自身 id；賣出：對應的買入 lot_id（FIFO）
  user_id TEXT NOT NULL DEFAULT 'owner'               -- 個人自用預設 'owner'，預留多用戶
);
CREATE INDEX idx_paper_tx_lot ON paper_transactions(lot_id);
CREATE INDEX idx_paper_tx_symbol ON paper_transactions(symbol, executed_at DESC);

CREATE TABLE paper_positions (
  symbol TEXT PRIMARY KEY REFERENCES universe(symbol),
  qty INTEGER NOT NULL CHECK (qty >= 0),
  avg_cost REAL NOT NULL,                             -- 加權平均成本
  total_cost REAL NOT NULL,                           -- qty × avg_cost
  unrealized_pnl REAL,                                -- mark-to-market 算
  stop_loss_pct REAL,                                 -- 用戶設定 (e.g. -0.05)
  take_profit_pct REAL,
  opened_at DATETIME NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE paper_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),              -- 單列
  cash_balance REAL NOT NULL,                         -- 起始 1,000,000
  equity_value REAL NOT NULL,                         -- cash + Σ(qty × current_price)
  realized_pnl_total REAL NOT NULL DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

**手續費 / 稅費規則**（v1.5 模擬）：
- 手續費：`max(成交金額 × 0.001425 × 0.5, 20)` （券商 5 折）
- 證交稅（賣方）：依 `universe.security_type` 動態取
  - `stock`（個股）：0.003
  - `etf`：0.001
  - `etn` / `index`：依規定（先預設 0.001）
- 當沖稅率減半：賣出時 lot_id 對應的買入若 `executed_at` 為同一交易日 → 證交稅 × 0.5
- 模組化：規則寫進 `apps/worker/src/lib/tw-fee.ts`，借鑑 `yidas/tw-stock-the-fee` 邏輯
- 稅率參數放 `replacement_policy` 表（KV）— 法規變動只改一筆 row，不動 code

**universe 表 schema 變更**：
```sql
ALTER TABLE universe ADD COLUMN security_type TEXT NOT NULL DEFAULT 'stock'
  CHECK (security_type IN ('stock', 'etf', 'etn', 'index'));
-- 月更時依 TWSE 分類自動填入（ETF 通常代號 0050 / 006* / 00*）
```

### 4.2 Real Trade Tracking（v2）

```sql
CREATE TABLE real_transactions (
  -- 同 paper_transactions 結構，加：
  broker TEXT,                                        -- 'sinopac' | 'fubon' | 'yuanta' | 'manual'
  order_no TEXT,                                      -- 券商訂單號（手動填）
  is_day_trade INTEGER NOT NULL DEFAULT 0,            -- 當沖 (稅率減半)
  source_recommendation_id INTEGER,                   -- 對應 recommendations.id（追蹤實單來源）
  ...
);
CREATE TABLE real_positions ( ... );    -- 同 paper_positions
CREATE TABLE real_account ( ... );

-- v2 差異分析表
CREATE TABLE trade_diff_daily (
  date DATE PRIMARY KEY,
  paper_equity REAL,
  real_equity REAL,
  diff_pct REAL,                                      -- (real - paper) / paper
  slippage_bps REAL,                                  -- 平均滑價 (bps)
  timing_diff_avg_minutes REAL,                       -- 實單 vs 模擬下單時點差
  trade_count INTEGER
);
```

### 4.3 NL Intent Log（v1.5）

```sql
CREATE TABLE nl_intent_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,                              -- Discord user id
  raw_message TEXT NOT NULL,
  parsed_intent TEXT,                                 -- 'track' | 'untrack' | 'paper_buy' | 'paper_sell' | 'pnl' | 'unknown'
  parsed_args TEXT,                                   -- JSON
  haiku_prompt_version TEXT,
  confidence REAL,                                    -- 0-1，Haiku 自評
  executed INTEGER NOT NULL DEFAULT 0,                -- 是否真執行（confirm 過）
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

---

## 5. Pipeline B 補強（P5，已實作至 2026-05-12）

### 5.1 真實執行 replacement（取代 dry-run）

現況：
- `discord/candidate-digest.ts` 會送 summary + 每檔建議的 Discord component card。
- add 項目提供 `[➕ 加入]` 與忽略原因 select menu。
- remove 項目提供 `[➖ 移除]` / `[🔒 保留]`。
- button click 走 `interactions.ts` 的 candidate component handler，真執行 INSERT/DELETE watchlist 並寫 `decision_log`。
- remove / keep 支援 watchlist-only custom id；即使該股票沒有近期 `candidates` row，也不會讓 digest 失敗。
- consumed button 會保留 replay guard，重複點擊只回覆「已處理過」，不重複執行。

### 5.2 套用 per_theme_max

現況：`replacement.ts:applyReplacementPolicy` 已加入：
- 對 candidates 按 `theme_tag` 分組
- 計算現有 watchlist 各主題已佔席位
- 排除「該主題已達 per_theme_max」的 candidates

### 5.3 Replacement 執行 vs 建議的隔離

現況：`replacement_policy` 已有 `auto_execute_enabled` key（boolean，預設 `false` cold start）
- `false`：digest 推 button 給用戶決定（v1.5 預設）
- `true`：跑完 candidate pipeline 後直接執行 add/remove（v2+ 評估啟用）

### 5.4 24h auto-expire（防 button 卡死）

候選建議若用戶 24h 未點 button → 自動標 `expired`：
```sql
ALTER TABLE candidates ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'
  CHECK (status IN ('pending', 'accepted', 'rejected', 'expired'));
ALTER TABLE candidates ADD COLUMN decided_at DATETIME;
```
現況：cron `0 16 * * *`（每日 00:00 UTC = 08:00 TPE，post-market digest 前）已接上：
- `UPDATE candidates SET status='expired' WHERE status='pending' AND created_at < datetime('now','-24 hours')`
- 推 Discord summary：「昨日有 N 個建議無人決定，已自動 expire」

### 5.5 D1 batch 改造（performance）

現況：`candidate/pipeline.ts` 已改用 `db.batch([...statements])` 寫入候選，避免 50 次獨立 D1 round-trip。
注意：D1 batch 上限 100 statements，候選 50 筆安全。

---

## 6. NL 關注：`/ask` + Haiku router（P6，已實作至 2026-05-12）

### 6.1 互動模式

```
[已實作] /track 2330           → 直接執行
[已實作] /track 台積電         → alias 解析
[已實作] `/ask 幫我關注 2330`  → NL relay → confirm prompt → 執行
[已實作] `/ask 關注台積電`     → 同上
[已實作] `/ask unwatch 2330`   → NL relay → /untrack
```

目前不是監聽所有 Discord 自由訊息；入口是 slash command `/ask <message>`。
`/ask` 已改成 deferred ACK，避免 Haiku router 慢時觸發 Discord 3 秒 timeout。

### 6.2 NL flow

```
Discord message (非 slash)
  ↓
Haiku NL router (prompt_versions: nl_router_v1)
  ↓
{ intent: 'track' | 'untrack' | 'paper_buy' | ..., args: {...}, confidence: 0.9 }
  ↓
confidence < 0.7 → reply「沒聽懂，請打 /help」+ 寫 nl_intent_log
confidence >= 0.7 → reply confirm card + button [✅ 確認] [❌ 取消]
  ↓ (用戶點確認)
執行對應 action（透過 internal endpoint 或函式呼叫）
寫 nl_intent_log.executed = 1
```

### 6.3 NL 輸出驗證層（防 LLM 注入）

Haiku 回 JSON 後**不直接執行**，先過 `nl-validator.ts`：

```ts
// apps/worker/src/discord/nl-validator.ts
const ALLOWED_INTENTS = new Set(['track','untrack','paper_buy','paper_sell','position','pnl','liquidate','unknown']);

export function validateNlIntent(parsed: unknown): { ok: true; data: NlIntent } | { ok: false; error: string } {
  // 1. intent 白名單
  // 2. symbol regex: /^\d{4,6}[A-Z]?$/
  // 3. qty: Number.isInteger && 1 <= qty <= 10000
  // 4. price: typeof === 'number' && 0 < price <= 99999
  // 5. stop_loss_pct: -0.5 <= n <= 2.0
  // 任一失敗 → return { ok:false, error:'...' }
}
```

任何來自 Haiku 的字串進 D1 prepared statement 前**只走 `.bind()`**（已有），絕不字串拼接 SQL。

### 6.4 Haiku Router Prompt（草稿）

```
你是台股操作助手的指令解析器。把用戶訊息轉成結構化 JSON：
{
  "intent": "track" | "untrack" | "paper_buy" | "paper_sell" | "position" | "pnl" | "unknown",
  "args": { "symbol": "...", "qty": ..., "price": ..., "stop_loss_pct": ... },
  "confidence": 0.0-1.0,
  "ambiguity_note": "..."  // 不確定的話寫原因
}

範例：
"幫我關注 2330"     → {intent:"track", args:{symbol:"2330"}, confidence:0.95}
"關注台積電"        → {intent:"track", args:{symbol_name:"台積電"}, confidence:0.9}
"模擬買 2330 100 股 600" → {intent:"paper_buy", args:{symbol:"2330",qty:100,price:600}, confidence:0.9}
"今天賺多少"        → {intent:"pnl", args:{}, confidence:0.85}
"晚餐吃啥"          → {intent:"unknown", confidence:0.99}
```

成本估算：
- 訊息平均長度 30 字 ≈ 50 tokens input + 80 tokens output
- 每天 50 則訊息 × Haiku 4.5 ($0.80/MTok in, $4/MTok out) ≈ **$0.02/day**
- 加進 `metrics_daily.llm_calls_haiku`

---

## 7. Paper Trading 互動（P7 / v1.5，已實作至 2026-05-12）

### 7.1 Slash commands

```
/buy <symbol> <qty> [price] [stop_loss_pct] [take_profit_pct]
  - price 不填用 `price_daily` 最新收盤價加滑價
  - 寫 paper_transactions + 更新 paper_positions + 扣 paper_account.cash_balance

/sell <symbol> <qty> [price]
  - 計算 realized_pnl = (price - avg_cost) × qty - fee - tax
  - 更新 positions（qty 歸零則 DELETE row）+ 加回 cash_balance

/position [symbol]
  - 不帶 symbol：列全部持倉 + total equity / unrealized PnL
  - 帶 symbol：單檔詳情 + 進場時間 + 持倉天數

/liquidate [symbol]
  - 不帶 symbol：全部市價賣出（confirm prompt）
  - 帶 symbol：單檔市價賣出

/pnl [period]
  - period: today | week | month | all（預設 today）
  - 從 paper_transactions 算實現損益 + 當前未實現

/reset-paper
  - 需要兩次確認
  - 清除該 Discord user 的 paper_transactions / paper_positions
  - 重設 paper_account 回 initial_capital
```

### 7.2 NL 對應（透過 §6 router）

```
"模擬買 2330 100 股 600"          → /buy 2330 100 600
"賣掉一半 2330"                   → /sell 2330 <qty/2>（confirm 顯示計算後 qty）
"全出清"                          → /liquidate（confirm）
"今天賺多少"                      → /pnl today
"我的部位"                        → /position
```

### 7.3 滑價 / 報價策略

- 報價來源：目前使用 `price_daily` 最新收盤價
- 滑價模擬：成交價 = 報價 ± `slippage_bps`（預設 5 bps，可在 `replacement_policy` 表配置）
- 未實作開盤前 / 收盤後 pending order；下單使用當下可取得的最新收盤價

### 7.4 停損停利盤後收盤價檢查

現況：cron `45 6 * * 1-5`（14:45 TPE）每日盤後檢查：
- 抓有 `stop_loss_pct` / `take_profit_pct` 的 paper_positions
- 比對 `price_daily` 最新收盤價 → 觸發即執行對應 sell + 推 Discord 通知
- `paper_transactions.note` 會記錄 `stop_loss:daily_close:<date>` 或 `take_profit:daily_close:<date>`
- 不宣稱盤中即時監控；若未來要盤中每 5 分鐘掃描，需先接真正 intraday quote source

**2026-05-12 intraday quote evaluation**：

| Option | Coverage / API | Cost / limit shape | Fit for v1.5 paper SL/TP | Decision |
|--------|----------------|--------------------|--------------------------|----------|
| Keep `price_daily` close | Existing DB path, no new vendor | No new cost; already tested | Best match for v1.5 because alerts are educational/paper-only and deterministic | Keep |
| Fugle Market Data | Official REST API with `/intraday/quote/{symbol}`, API key auth, 429 rate-limit behavior | Plan-dependent rate limits/cost | Viable future source, but requires vendor key, polling budget, failure policy, and secret setup | Defer |
| Fubon / MasterLink market data | Broker API family with intraday/snapshot/historical data and documented rate limits | Broker/account/API dependency | Viable if project standardizes on that brokerage stack | Defer |
| Direct TWSE real-time feed | Official exchange data path | Contract and monthly/usage fees | Too heavy for v1.5 and not justified for paper trading | Reject for now |

Source notes:
- Fugle docs: https://developer.fugle.tw/docs/data/http-api/getting-started/
- Fugle intraday quote: https://developer.fugle.tw/docs/data/http-api/intraday/quote/
- TWSE real-time information: https://www.twse.com.tw/zh/products/information/information.html
- TWSE index real-time fee example: https://wwwc.twse.com.tw/zh/products/information/stock.html

**Decision**: v1.5 stays on daily-close stop-loss/take-profit checks. Intraday monitoring is explicitly deferred until a maintainer chooses a paid/official quote source and accepts polling cost, rate-limit behavior, stale quote handling, and alert semantics. If intraday is later approved, split it into three vertical slices: quote provider adapter with 1Password-backed API key, intraday polling cron with backoff/staleness rules, and paper SL/TP tests that record `intraday:<provider>:<timestamp>` as the execution source.

---

## 8. Real Trade Tracking（v2 規劃，本輪不做）

### 8.1 切入時機
- v1.5 上線 4 週後評估
- 條件：paper trading 互動穩定運行 + 用戶日均 ≥ 5 筆模擬交易（證實有實際使用）

### 8.2 範圍
- `/log-trade buy 2330 100 605 fee=20 tax=18` slash
- `/log-trade-edit <tx_id>` / `/log-trade-delete <tx_id>`
- `tw-fee.ts` 模組化稅費（含當沖減半）
- `trade_diff_daily` 每日計算 paper vs real 滑價

### 8.3 不做的事（明確排除）
- ❌ 接券商 API 直接下單：Workers V8 跑不了 Shioaji（Python+C++），且法規 / 資金安全自負
- ❌ 半自動 deep link 跳券商 app：v3 再評估

---

## 9. Cold Start v2（v1.5 互動式上線後 10 天）

### Day 1（部署日）
- ✅ migrations: paper_transactions / paper_positions / paper_account / nl_intent_log
- ✅ seed paper_account: cash_balance = 1,000,000
- ✅ Discord 註冊 slash commands: /ask /buy /sell /position /liquidate /pnl

### Day 2-3（NL router 觀察期）
- ✅ 啟用 `/ask` NL relay；confidence < 0.7 退回「請打 slash」，0.7-0.85 或金流動作走 confirm
- 看 nl_intent_log 累積樣本 → 校準 prompt

### Day 4-7
- ✅ confidence 門檻已為 0.7
- ✅ 啟用 §5 的 candidate digest button 互動

### Day 8-10
- 觀察 paper_account.equity_value vs 模擬倉 auto/manual 雙倉的差異
- ✅ §7.4 已上線為盤後收盤價檢查；是否升級成盤中 intraday 監控留待後續評估

---

## 10. 風險旗標

| 風險 | 影響 | 緩解 |
|------|------|------|
| 社群來源稀疏 | rule_score 證據少 → candidate 品質下降 | RSS 來源加碼、考慮接 Yahoo 討論區 |
| Haiku NL 誤判金流意圖（買賣） | 用戶 confirm 慢一秒 → 誤點 | confirm prompt 強制顯示「將執行 X 動作 Y 金額」全文，且 confidence ≥ 0.85 才走 confirm，否則退回 slash |
| 模擬倉 vs 實單偏差大 | 用戶失去信任 | v2 trade_diff_daily 上線後監控；偏差 > 3% 跳警示 |
| 真實交易紀錄外洩（D1） | 高度敏感 | ADMIN_BEARER_TOKEN 已就位；real_* 表只允許 owner Discord user_id 讀寫；不寫 console |
| 稅率法規變更 | tw-fee.ts 寫死 | 規則進 `replacement_policy` 表 KV / 環境變數，不寫死在 code |
| **金融建議合規** | 法律灰區 | 所有對外訊息加免責 footer（強制）|
| **LLM 回傳惡意 args（prompt injection）** | SQL injection / 誤執行金流 | §3.6 白名單驗證 + §6.3 nl-validator + 一律 prepared statement bind |
| **Discord 3s ACK 超時** | 用戶看到 "application did not respond" | §3.7 強制 deferred + ctx.waitUntil pattern |
| **ETF 證交稅錯算** | 模擬倉與真實偏差大 | universe.security_type 動態取稅率 |
| **當沖 FIFO 不準** | 已實現損益錯帳 | §4.1 加 lot_id 欄位 + 賣出時對應到買入 lot |
| **D1 INSERT 迴圈延遲超 30s** | cron 整個 fail | §5.5 改 db.batch() |
| **Pending candidate 卡死** | watchlist 永遠不換 | §5.4 24h auto-expire cron |
| **停損停利價格來源誤解** | 用戶以為是盤中即時監控 | 已降級並標示為盤後收盤價檢查；交易 note 記錄 daily_close 日期 |

---

## 11. 待裁決小問題

1. **Real trade 的 broker 欄位是否預先支援多券商**？v2 起步只支援 `manual`（純帳本）就夠，但 schema 要不要先留 broker 欄位避免後續 migration？→ **建議先留**
2. **NL router 用單模型還是 model fallback**？Haiku 掛了要不要 fallback 到 Workers AI llama？→ **建議：Haiku 掛了直接退回「請打 slash」，不 fallback**（避免兩套品質不一致）
3. **Paper trading 起始本金是否可重設**？→ `/reset-paper` 已實作，需兩次確認
4. **是否要做模擬倉公開排行榜**？多人共用同一 Discord channel 的話可考慮 → **v3 評估**

---

## 12. 對股東的關鍵 takeaway（給簡報用）

- **核心邏輯不變**：100 名額替換策略 + 4 層 scoring + 規則映射先於 LLM
- **本月已驗證**：選股 (Pipeline B) 與每日操作建議 (Pipeline A) 都已運轉
- **本月發現**：社群三家被擋 → 補 PTT/RSS、改 48h cluster window
- **v1.5 已新增**：互動式 paper trading + `/ask` NL 關注 + Pipeline B button 真執行
- **再下個月評估（v2）**：實單追蹤 + 模擬 vs 實單差異分析

---

## 13. Cross-Review 紀錄（Gemini 2.5 Pro，2026-05-01）

### 已採納 → 已修進 spec
| Issue | 處置 | 修進章節 |
|-------|------|----------|
| 🔴 NL Router 缺輸入驗證（SQL injection 風險） | 接受 | §3.6, §6.3 nl-validator |
| 🔴 Discord 3s ACK 超時風險 | 接受（現有 button handler 已遵循，spec 寫死原則） | §3.7 |
| 🟡 當沖 FIFO 支援不完整 | 接受 | §4.1 加 lot_id |
| 🟡 D1 INSERT 迴圈未 batch | 接受 | §5.5 |
| 🟡 24h pending 無 auto-expire | 接受 | §5.4 |
| 🟡 ETF 證交稅率不同 | 接受 | §4.1 universe.security_type |
| 💡 candidates.theme_tag 缺 | 確認 schema 已有（migration 0004:114），spec §1.B 描述需更正為「邏輯未套用」 | §1.B 已確認 |
| 💡 手續費 / 稅率參數化 | 接受 | §4.1 移到 replacement_policy KV |

### Push back（不採納）
| Issue | Push back 理由 |
|-------|----------------|
| 🔴 paper_account 多用戶問題 | **個人自用**（progress.md decisions #1 已明確）。§11.4 公開排行榜只是 v3 待評估 idea，未承諾。schema 仍預留 `user_id TEXT NOT NULL DEFAULT 'owner'` 欄位，未來要多用戶遷移成本低 |
| 🔴 Pipeline B LLM Scorer 30s timeout | **誤判**：`candidate/llm-scorer.ts` (58 行) 純 DB 查詢，不呼叫 LLM API。Gemini 被命名 misled。spec 不需動 |

### Top 3 已修
1. ✅ NL Router 白名單驗證（§3.6 + §6.3）
2. ✅ Discord 全面 deferred 模式（§3.7）
3. ✅ 多用戶 schema 預留 user_id 欄位但不切多用戶（§4.1 註記）

---

**P3 完成標記條件**：以上 cross-review 修補入 spec ✅。下一步進 P4 股東簡報。
