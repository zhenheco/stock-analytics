# 台股個人操作助手 — 設計文件

**Date:** 2026-04-10
**Status:** Spec — pending user approval
**Owner:** acejou

---

## 1. 系統定位

- **使用者**：純個人自用（單用戶）
- **核心價值**：每天盤前 / 盤後彙整社群、新聞、籌碼、技術面訊號 → 規則引擎篩選 → LLM 深度分析觸發訊號股 → Discord 推播建議 → 雙向回饋優化 LLM 判斷與訊號權重 → 雙模擬倉追蹤績效
- **非目標**：即時當沖警報、對外服務、自動下單、面向多用戶的 SaaS

### 操作風格定義
- **時間框架**：混合（短線 + 波段），持有上限 **4 週**，超過自動 timeout 平倉
- **停損預設**：**-5%**（LLM 可微調但禁止放寬超過 -7%）
- **建議內容**：每筆建議含買入區間、停利價、停損價、操作方式（分批、加碼條件）

---

## 2. 高階架構

```
┌─────────────────────────────────────────────────────────────────┐
│  Cloudflare Workers Pro (TypeScript)                            │
│                                                                 │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────────┐  │
│  │ Cron Workers │  │ HTTP Worker  │  │ Queue Consumers      │  │
│  │              │  │              │  │                      │  │
│  │ 06:00 凌晨爬 │  │ /ingest      │  │ ingest-queue         │  │
│  │ 08:00 訊號   │  │ /interactions│  │ analysis-queue       │  │
│  │ 08:25 推播   │  │ Discord      │  │ llm-queue            │  │
│  │ 14:30 盤後   │  │ buttons      │  │                      │  │
│  │ 14:40 模擬   │  │              │  │                      │  │
│  │ 週日 20:00   │  │              │  │                      │  │
│  │ 權重複核     │  │              │  │                      │  │
│  └──────┬───────┘  └──────┬───────┘  └──────┬───────────────┘  │
│         │                 │                 │                  │
│         └─────────────────┴─────────────────┘                  │
│                           │                                    │
│                    ┌──────▼──────┐                             │
│                    │  D1 (SQLite)│  ← 所有狀態                  │
│                    └─────────────┘                             │
└─────────────────────────────────────────────────────────────────┘
         ▲                              │                ▲
         │                              ▼                │
┌────────┴─────────┐            Discord Channel    Anthropic API
│ GitHub Actions   │            (推播 + buttons)    (Haiku + Sonnet)
│ Playwright 爬蟲  │
│ Threads/Dcard/   │
│ CMoney           │
│ → POST /ingest   │
└──────────────────┘
         ▲
         │
┌────────┴─────────────────────────────────────────────┐
│ 純 API 來源（Workers 直接拉）                          │
│ • PTT API (jsonp)                                     │
│ • FinMind API（台股價、籌碼、月營收）                  │
│ • twstock（價格驗證用）                                │
│ • Finnhub / Alpha Vantage（美股新聞）                  │
│ • RSS（Reuters / Bloomberg / CNBC / Yahoo Finance）    │
└───────────────────────────────────────────────────────┘
```

### 為什麼這樣切

| 元件 | 為什麼放這裡 |
|---|---|
| Workers + D1 | 用戶已付 Workers Pro；serverless 模型符合「排程觸發 + 互動觸發」本質 |
| Discord HTTP Interactions + Buttons | Workers 不適合長連線 WebSocket；Buttons UX 比 emoji reactions 更明確 |
| GitHub Actions 跑 Playwright | Workers 無真實 browser；Browser Rendering API 計費高且可能被反爬蟲擋；GitHub Actions 月 2000 分鐘免費，足夠每 2h 爬一次 |
| Anthropic Haiku + Sonnet 兩階段 | Haiku 清洗 raw_posts 降本，Sonnet 只看清洗後內容降幻覺 |

---

## 3. 核心模組（7 個）

### 3.1 Scrapers
- **Workers 內**：API 類來源（FinMind、Finnhub、Alpha Vantage、RSS、PTT JSONP）
  - 06:00 cron 觸發 `ingest-queue`，每個來源一個 job，平行抓取
  - 慢速模式（rate-limit-aware）：FinMind 限 300/hr，分批抓並 sleep
- **GitHub Actions 內**：Playwright 抓 Threads / Dcard / CMoney
  - 每 2h 觸發一次（也可手動 dispatch）
  - 抓完 → POST `/ingest/social` webhook → Workers 寫入 D1
  - 用 secret token 認證，防止 webhook 被亂打
- 統一輸出格式 → 寫入 `raw_posts` / `raw_news` / `price_daily`

### 3.2 Signal Engine
- 08:00 cron 觸發
- 對每檔 watchlist + 過去 24h 社群熱度暴增的「社群發掘股」（去重後）執行
- 計算所有訊號的 `raw_value`，乘上 `signal_weights.weight` 得到 `weighted_value`
- 寫入 `signals` 表（保留 raw + weighted，方便回測）

### 3.3 Candidate Filter
- 對每檔股票算總分 = Σ(weighted_value)
- 入選條件：
  1. `|total_score| >= 2.5`
  2. 至少 **2 個不同類別**（技術 / 籌碼 / 社群 / 新聞）有訊號
- 入選股票 → 推進 `analysis-queue`（一檔一個 job，平行 LLM 分析）

### 3.4 LLM Analyzer（兩階段）
- **Stage 1 — Haiku 4.5 清洗**：把該股相關的 raw_posts / raw_news 壓成結構化摘要
  - 輸出：`{entities: [], sentiment: float, key_quotes: [], summary_zh: ""}`
- **Stage 2 — Sonnet 4.6 分析**：吃技術 / 籌碼數字 + Stage 1 摘要 + 過去 3 個相似案例（從 `llm_learning_cases` 撈）→ 產出結構化建議
  - 輸出 JSON: `{action, star_rating, entry_low, entry_high, take_profit, stop_loss, operation, reasoning, risks[]}`
  - **強制驗證**：`stop_loss >= entry_low * 0.93`（不可超過 -7%），違反時直接覆寫成 -5%
- 寫入 `recommendations` 表

### 3.5 Discord Publisher
- 08:25 / 14:35 cron 觸發
- 每檔推薦一個 embed：
  - 標題：`📈 2330 台積電 [買入訊號 ★★★★☆]`
  - 欄位：建議區間 / 停利停損 / 操作方式 / 觸發訊號（縮寫）/ LLM 理由（150 字）/ 風險點
  - **附原始連結**：embed 底部列出 evidence_posts 的 URL（最多 5 條，PTT/Threads/News 各取一些）
- 訊息底下加 Buttons：`⭐1 ⭐2 ⭐3 ⭐4 ⭐5` `✅ 加入模擬倉` `❌ 爛推薦`
- 把 Discord 回的 `message_id` 存回 `recommendations.discord_message_id`

### 3.6 Simulation Engine
- 14:40 cron 觸發（盤後）
- **Auto Portfolio**（benchmark）：自動跟所有當日推薦
  - 起始資金 100 萬，每筆固定 10% 部位（10 萬）
  - 用建議的 `entry_low` 當成成交價（假設「精準執行」）
  - 持有期間每日 mark-to-market，觸及 take_profit / stop_loss / 4 週 timeout 自動平倉
- **Manual Portfolio**：只跟用戶按 `✅ 加入模擬倉` 的推薦
  - 同樣 100 萬起始、每筆 10% 部位
- 寫入 `positions` + `portfolio_snapshot`
- 平倉時，把績效寫回對應 `recommendation` 並產生 `llm_learning_cases` 記錄

### 3.7 Feedback & Weight Review
- **即時 feedback**（用戶按 button）→ 寫 `feedback` 表
  - HTTP Worker 收到 interaction 立刻回 `DEFERRED`，重活丟 `ctx.waitUntil()`
  - 3 秒內必須 ACK，否則 Discord 顯示「互動失敗」
- **每週日 20:00 — Weight Review Job**
  - 撈過去 7 天的已平倉 positions
  - 對每個 `signal_key` 計算命中率（採貝氏更新：prior = 目前 weight，likelihood = 本週 hit/miss 比例）
  - 提出新權重，硬限制 `lower_bound <= new_weight <= upper_bound`（預設 ±50% 原值）
  - 寫入 `weight_proposals` 表並推 Discord
  - **必須用戶按 ✅ 套用** 才會真的更新 `signal_weights`（避免 overfit 自動災難）
- **LLM 學習**：每次平倉產生 `llm_learning_cases`（含當時 signal snapshot、預測、實際結果、自動產生的 lesson 文字）
  - 下次有相似 signal 組合時，從這個表撈最相似的 3 筆塞進 Sonnet prompt 當 few-shot 範例

---

## 4. 資料模型（D1 Schema）

### 設定類

```sql
CREATE TABLE watchlist (
  symbol TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  notes TEXT
);

CREATE TABLE signal_weights (
  signal_key TEXT PRIMARY KEY,
  weight REAL NOT NULL,
  lower_bound REAL NOT NULL,         -- 硬上下界，防學習漂移
  upper_bound REAL NOT NULL,
  hit_count INTEGER DEFAULT 0,
  miss_count INTEGER DEFAULT 0,
  last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_reviewed_at DATETIME
);
```

### 原始資料（append-only）

```sql
CREATE TABLE raw_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,              -- 'ptt' | 'threads' | 'dcard' | 'cmoney'
  url TEXT NOT NULL,
  title TEXT,
  content TEXT,
  mentioned_symbols TEXT,            -- JSON array
  posted_at DATETIME,
  scraped_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  sentiment REAL,
  UNIQUE(source, url)
);
CREATE INDEX idx_raw_posts_posted_at ON raw_posts(posted_at);

CREATE TABLE raw_news (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT,
  summary TEXT,
  related_tw_symbols TEXT,           -- JSON array
  published_at DATETIME,
  scraped_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  sentiment REAL,
  UNIQUE(source, url)
);
CREATE INDEX idx_raw_news_published_at ON raw_news(published_at);

CREATE TABLE price_daily (
  symbol TEXT NOT NULL,
  date DATE NOT NULL,
  open REAL, high REAL, low REAL, close REAL,
  volume INTEGER,
  foreign_buy INTEGER,               -- 外資買賣超（張）
  trust_buy INTEGER,                 -- 投信
  dealer_buy INTEGER,                -- 自營商
  margin_balance INTEGER,            -- 融資餘額
  short_balance INTEGER,             -- 融券餘額
  PRIMARY KEY (symbol, date)
);
```

### 分析產物

```sql
CREATE TABLE signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  run_at DATETIME NOT NULL,
  session TEXT NOT NULL,             -- 'pre_market' | 'post_market'
  signal_key TEXT NOT NULL,
  raw_value REAL NOT NULL,           -- 未加權強度
  weighted_value REAL NOT NULL,      -- 乘上權重後
  evidence TEXT                      -- JSON: 對應的 raw_posts/news id
);
CREATE INDEX idx_signals_run_at ON signals(run_at);
CREATE INDEX idx_signals_symbol ON signals(symbol);

CREATE TABLE recommendations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  session TEXT NOT NULL,
  action TEXT NOT NULL,              -- 'buy' | 'hold' | 'sell' | 'watch'
  star_rating INTEGER NOT NULL,
  entry_low REAL,
  entry_high REAL,
  take_profit REAL,
  stop_loss REAL,
  operation TEXT,
  reasoning TEXT,
  risks TEXT,                        -- JSON array
  evidence_posts TEXT,               -- JSON: [{url, title, source}]
  triggered_signals TEXT,            -- JSON: signal_key[]
  total_score REAL,
  discord_message_id TEXT,
  outcome TEXT,                      -- NULL | 'hit_take_profit' | 'hit_stop_loss' | 'timeout' | 'manual_close'
  outcome_pnl_pct REAL
);
CREATE INDEX idx_recommendations_symbol ON recommendations(symbol);
CREATE INDEX idx_recommendations_created_at ON recommendations(created_at);
```

### 回饋與模擬

```sql
CREATE TABLE feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recommendation_id INTEGER NOT NULL REFERENCES recommendations(id),
  user_rating INTEGER,               -- 1-5 或 NULL
  action TEXT NOT NULL,              -- 'add_to_sim' | 'rate' | 'reject'
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio TEXT NOT NULL,           -- 'auto' | 'manual'
  recommendation_id INTEGER NOT NULL REFERENCES recommendations(id),
  symbol TEXT NOT NULL,
  entry_date DATE NOT NULL,
  entry_price REAL NOT NULL,
  shares INTEGER NOT NULL,
  exit_date DATE,
  exit_price REAL,
  exit_reason TEXT,                  -- 'take_profit' | 'stop_loss' | 'timeout' | 'manual'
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
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  recommendation_id INTEGER NOT NULL REFERENCES recommendations(id),
  signal_snapshot TEXT NOT NULL,     -- JSON: 當時所有 signals
  predicted TEXT NOT NULL,           -- LLM 原本的判斷 JSON
  actual_outcome TEXT NOT NULL,
  pnl_pct REAL NOT NULL,
  lesson TEXT                        -- LLM 自己寫的反省
);

CREATE TABLE weight_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  signal_key TEXT NOT NULL,
  current_weight REAL NOT NULL,
  proposed_weight REAL NOT NULL,
  reason TEXT,
  status TEXT DEFAULT 'pending',     -- 'pending' | 'approved' | 'rejected'
  reviewed_at DATETIME,
  discord_message_id TEXT
);

CREATE TABLE ingest_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  started_at DATETIME NOT NULL,
  finished_at DATETIME,
  status TEXT NOT NULL,              -- 'success' | 'partial' | 'failed'
  items_fetched INTEGER,
  error TEXT
);
```

---

## 5. Signal 定義表

### 5.1 技術面（Technical）

| signal_key | 定義 | 初始 weight | bounds |
|---|---|---|---|
| `rsi_oversold` | RSI(14) < 30 | 1.0 | [0.5, 1.5] |
| `rsi_overbought` | RSI(14) > 70 | -1.0 | [-1.5, -0.5] |
| `macd_golden_cross` | DIF 上穿 MACD | 1.2 | [0.6, 1.8] |
| `macd_death_cross` | 死亡交叉 | -1.2 | [-1.8, -0.6] |
| `ma_breakout_60` | 收盤站上 60 日均線且量增 1.5x | 1.0 | [0.5, 1.5] |
| `ma_breakdown_60` | 跌破 60 日均線且量增 | -1.0 | [-1.5, -0.5] |
| `kd_low_cross` | K<20 且 K 上穿 D | 0.8 | [0.4, 1.2] |
| `bb_lower_touch` | 觸碰布林通道下緣 | 0.6 | [0.3, 0.9] |

### 5.2 籌碼面（Chips）— 台股最重要

| signal_key | 定義 | 初始 weight | bounds |
|---|---|---|---|
| `foreign_buy_3d` | 外資連買 3 日且總量 > 流通 0.5% | **1.5** | [0.75, 2.25] |
| `foreign_sell_3d` | 外資連賣 3 日 | **-1.5** | [-2.25, -0.75] |
| `trust_buy_5d` | 投信連買 5 日 | 1.3 | [0.65, 1.95] |
| `dealer_self_buy` | 自營商自行買賣大幅買超 | 0.6 | [0.3, 0.9] |
| `chip_concentration` | 大戶持股比例上升 | 1.0 | [0.5, 1.5] |
| `margin_increase_warn` | 融資餘額增加 > 10% 但股價未漲 | -0.8 | [-1.2, -0.4] |

### 5.3 社群面（Social）

| signal_key | 定義 | 初始 weight | bounds |
|---|---|---|---|
| `social_heat_spike` | 24h 提及次數 > 7 日均 × 3 | 0.8 | [0.4, 1.2] |
| `social_sentiment_positive` | 平均 sentiment > 0.5 且樣本 > 10 | 0.6 | [0.3, 0.9] |
| `social_sentiment_negative` | 平均 sentiment < -0.5 | -0.8 | [-1.2, -0.4] |
| `ptt_titles_explicit_buy` | 標題出現「買進」「布局」「翻倍」等關鍵字 | 0.4 | [0.2, 0.6] |
| `social_contrarian_warn` | 極度樂觀（sentiment > 0.8 且熱度暴增） | **-1.0** | [-1.5, -0.5] |

### 5.4 新聞面（News）

| signal_key | 定義 | 初始 weight | bounds |
|---|---|---|---|
| `us_supplychain_positive` | 相關美股昨夜大漲 > 3% | 1.2 | [0.6, 1.8] |
| `us_supplychain_negative` | 相關美股大跌 > 3% | -1.2 | [-1.8, -0.6] |
| `industry_news_positive` | 產業利多 sentiment > 0.5 | 0.8 | [0.4, 1.2] |
| `company_specific_news` | 個股名稱出現於新聞且情緒強烈 | 1.0 | [0.5, 1.5] |
| `fed_hawkish` | Fed 鷹派發言 | -0.5 | [-0.75, -0.25] |

---

## 6. 排程時間表

| 時間 | 任務 | 平台 |
|---|---|---|
| 06:00 daily | 凌晨慢爬 API 來源（FinMind/Finnhub/RSS/PTT JSONP） | Workers cron |
| 每 2h | Playwright 爬 Threads/Dcard/CMoney → POST /ingest/social | GitHub Actions |
| 08:00 daily | 跑 Signal Engine + Candidate Filter | Workers cron |
| 08:00–08:25 | LLM Analyzer 平行處理候選股 | Workers Queue |
| 08:25 daily | Discord Publisher 推盤前建議 | Workers cron |
| 13:35 daily | 抓盤後價格與籌碼 | Workers cron |
| 14:00–14:30 | 跑盤後 Signal + LLM | Workers cron + Queue |
| 14:35 daily | Discord Publisher 推盤後建議 | Workers cron |
| 14:40 daily | Simulation Engine：mark-to-market、自動平倉 | Workers cron |
| 週日 20:00 | Weight Review Job：產生權重提案 | Workers cron |

---

## 7. LLM Prompt 設計

### Stage 1 — Haiku 清洗 prompt（每檔股票一次）

```
你是金融資料清洗助手。以下是 {symbol} {name} 的相關貼文與新聞，請輸出結構化摘要 JSON：

【貼文】
{raw_posts 的 title + content，最多 30 篇}

【新聞】
{raw_news 的 title + summary，最多 15 則}

請輸出：
{
  "entities": ["關鍵實體，例如人名/公司/產品/數字"],
  "overall_sentiment": <-1.0 ~ 1.0>,
  "key_quotes": ["最有資訊量的 3-5 句原文"],
  "summary_zh": "<200 字內中文總結，去除廢話>"
}
```

### Stage 2 — Sonnet 分析 prompt

```
你是一位謹慎的台股操作顧問。使用者操作風格：混合（短中線），最大持有 4 週，停損 -5%。

【標的】{symbol} {name}
【收盤】{close}, 漲跌 {chg}%

【技術面】RSI: {rsi}, MACD: {macd_state}, 60MA: {ma60_state}
【籌碼面】外資 {foreign_3d}, 投信 {trust_5d}, 融資 {margin_chg}, 三大法人合計 {total_inst}
【社群熱度】24h 提及 {mentions_24h} 次（7日均 {mentions_7d_avg}），sentiment {social_sentiment}
【相關新聞】{news_summary_from_haiku}
【貼文摘要】{post_summary_from_haiku}
【觸發訊號】{signal_keys_with_values}
【總分】{total_score}

【過去類似情境】（從 llm_learning_cases 撈最相似的 3 筆）
{cases}

請輸出 JSON（不要 markdown，只要 JSON）：
{
  "action": "buy" | "hold" | "watch",
  "star_rating": 1-5,
  "entry_low": <價格>,
  "entry_high": <價格>,
  "take_profit": <價格>,
  "stop_loss": <價格，必須 >= entry_low * 0.93，即不超過 -7%>,
  "operation": "<具體分批進場與加碼條件，例如：分 2 批進，第一批 50% on 583，第二批 50% on 578；跌破 575 全停損；觸及 615 出 50%，640 全出>",
  "reasoning": "<150 字內為何給此建議>",
  "risks": ["<風險點1>", "<風險點2>"]
}
```

**後處理驗證**：parse JSON 後檢查 `stop_loss >= entry_low * 0.93`，違反就強制覆寫成 `entry_low * 0.95`。

---

## 8. 失敗處理

| 失敗類型 | 處理方式 |
|---|---|
| FinMind 429 | 指數退避重試 3 次；最終失敗 → 用 twstock 當 fallback；都失敗 → 寫 ingest_jobs.status='failed' 並推 Discord 告警 |
| GitHub Actions 爬蟲失敗 | Action 內 retry；最終失敗 → POST 錯誤訊息給 /ingest/social 的 error 端點 → Workers 推 Discord |
| LLM API 失敗 | retry 3 次；最終失敗 → 該檔不產 recommendation 但寫入 `ingest_jobs`（source='llm_analyzer'）|
| Discord 推送失敗 | retry 3 次（exponential backoff）；最終失敗 → 寫到 D1 待手動排查 |
| Discord interaction 超時（>3s） | 必須先回 DEFERRED 再用 ctx.waitUntil() 處理重活 |
| 模擬倉執行失敗（價格抓不到） | 跳過該日 mark-to-market，下個交易日補做 |

---

## 9. 安全與部署

- **Secrets**（CF Workers Secret Store）：
  - `FINMIND_TOKEN`、`FINNHUB_KEY`、`ALPHAVANTAGE_KEY`
  - `DISCORD_BOT_TOKEN`、`DISCORD_WEBHOOK_URL`、`DISCORD_PUBLIC_KEY`、`DISCORD_CHANNEL_ID`
  - `ANTHROPIC_API_KEY`
  - `INGEST_WEBHOOK_TOKEN`（給 GitHub Actions 用）
- **GitHub Actions Secrets**：`INGEST_WEBHOOK_TOKEN`、`INGEST_WEBHOOK_URL`
- **Git 帳號**：`acejou27@gmail.com`
- **環境變數設定一律用 `printf` 不用 `echo`**（防 `\n` 污染，CLAUDE.md 鐵律）
- **Watchlist 初始化**：用 D1 migration seed，一份 SQL 檔，使用者可直接編輯

---

## 10. 開發階段（建議切 5 個 Phase）

### Phase 1 — 資料收集骨架
- D1 schema migration
- Workers 基本骨架 + Cron Triggers
- API Scrapers（FinMind / Finnhub / RSS）
- GitHub Actions Playwright workflow + /ingest/social webhook
- 驗證：能持續抓資料進 D1

### Phase 2 — Signal Engine + Candidate Filter
- 實作 5.1–5.4 所有 signals
- Signal Engine + Filter 邏輯
- 單元測試覆蓋每個 signal
- 驗證：對歷史資料跑一遍能算出合理 signals

### Phase 3 — LLM Analyzer + Discord Publisher
- 兩階段 Haiku/Sonnet pipeline
- Discord embed + buttons
- HTTP Worker 處理 interactions
- 驗證：手動觸發 → Discord 收到完整訊息

### Phase 4 — Simulation + Feedback
- Simulation Engine（雙倉）
- Feedback 寫入
- llm_learning_cases 產生
- 驗證：模擬一週交易 → 驗證 P&L 計算正確

### Phase 5 — Weight Review
- 週日 cron + Bayesian update
- weight_proposals 流程
- 驗證：跑兩週 → 收到第一份 proposal

每個 Phase 結束都要做交叉審查（Codex / Gemini）+ 全鏈路同步檢查。

---

## 11. 開放問題（不阻擋開發）

1. **Watchlist 初始內容**：用戶要在 Phase 1 結束前提供首批清單
2. **Discord channel 設定**：需要使用者提供 channel ID 和建立 bot application
3. **FinMind 會員等級**：先用免費版開發，若 rate limit 卡死再評估付費（$1.99/month）
4. **是否要 Web Dashboard**：本期不做。Discord 是唯一前端
5. **回測**：Phase 6+ 再做（用 `signals` + `price_daily` 歷史資料）

---

## 12. 不做的事（YAGNI）

- 自動下單接券商 API
- 多用戶帳號系統
- Web 介面
- 即時盤中警報（盤前/盤後就夠）
- 期貨、選擇權、ETF、海外股
- 自動學習權重（必須人工核可）
- 推播到 Telegram/Line（只用 Discord）
