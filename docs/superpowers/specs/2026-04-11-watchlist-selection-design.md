# Watchlist 選股系統設計 Spec

**Date**: 2026-04-11
**Status**: Design approved, pending implementation plan
**Supersedes**: `docs/selection-logic.md`（初版，已依 Codex 審查重寫）

---

## 0. 核心洞察

這個系統最大的風險不是技術，是**設計哲學**。第一版誤把問題框成「分析系統外掛 discovery layer」，Codex 審查點出正確框架：

> 這是一個 **以 100 名額替換策略為中心的決策系統**。因果推理只是候選訊號之一，不是主幹。

換句話說：

- **核心問題不是「LLM 夠不夠聰明」，是「100 支名額怎麼進、怎麼出」**
- **資料品質 > 推理漂亮度**
- **人工維護的靜態映射表 > LLM 動態因果推理**（至少初期）
- **Error amplification pipeline 是大敵**：LLM 串聯式呼叫任何一層錯後面全錯，應改為多訊號 gating，LLM 只是其中一個訊號

---

## 1. 架構：3 核心循環 + 3 支撐系統

```
┌─────────────────────────────────────────────────────────────────┐
│  核心循環                                                        │
│                                                                  │
│  ┌─ (1) Ingest ──────────────────────────────────────────────┐ │
│  │ raw_news / raw_posts / price_daily / chips                │ │
│  │    ↓                                                       │ │
│  │ 去重 → cluster → entity resolve → 結構化入庫              │ │
│  └───────────────────────────────────────────────────────────┘ │
│                             ↓                                    │
│  ┌─ (2) Candidate ───────────────────────────────────────────┐ │
│  │ 多訊號 scoring（規則 + 統計 + LLM，各自權重）            │ │
│  │    ↓                                                       │ │
│  │ 產出候選清單 + score_components + 理由摘要               │ │
│  │    ↓                                                       │ │
│  │ 套用 replacement_policy（每日上限、主題上限、降權規則）  │ │
│  └───────────────────────────────────────────────────────────┘ │
│                             ↓                                    │
│  ┌─ (3) Decision ────────────────────────────────────────────┐ │
│  │ Discord digest → 用戶 add / remove + 強制選原因           │ │
│  │    ↓                                                       │ │
│  │ decision_log → 回灌到 candidate 權重（未來自動學習用）   │ │
│  └───────────────────────────────────────────────────────────┘ │
│                                                                  │
├─────────────────────────────────────────────────────────────────┤
│  支撐系統（和主循環同步建）                                      │
│                                                                  │
│  A. Entity / Alias Registry（`stock_aliases`）                  │
│  B. Sensitive Factor Map（`sensitive_factors` + 映射表）        │
│  C. Metrics & Observability（`metrics_daily`）                  │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

---

## 2. 資料模型

### 2.1 新增表

#### `universe`（候選池全量）
```sql
CREATE TABLE universe (
  symbol TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  market TEXT NOT NULL CHECK (market IN ('TWSE', 'TPEx', 'ESB')),
  industry TEXT,
  sub_industry TEXT,
  listed_at DATETIME,
  is_active INTEGER NOT NULL DEFAULT 1,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```
初始資料來源：TWSE 開放資料上市清單 + 上櫃清單。月度 refresh。

#### `stock_profile`（精簡版，只保留 v1 高價值欄位）
```sql
CREATE TABLE stock_profile (
  symbol TEXT PRIMARY KEY REFERENCES universe(symbol),
  key_products TEXT,         -- JSON array：主要產品
  sensitive_factors TEXT,    -- JSON array：油價 / 記憶體報價 / 匯率 / 運價 / 電價 / ...
  profile_source TEXT,       -- 'twse_scrape' | 'llm_structured' | 'manual' | 'news_enriched'
  confidence REAL NOT NULL DEFAULT 0.5,
  last_llm_version TEXT,     -- 對應 prompt_versions，用於追蹤來源
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```
**對 Codex 審查的回應：**
- 捨棄 `main_inputs` / `main_customers` / `themes` 欄位（高 hallucination 風險、難結構化、品質難控）
- 改以 `sensitive_factors` 作為「這支股票對什麼敏感」的錨點，和 sensitive_factor_mapping 對接
- `themes` 動態 append 機制全部取消（會失控變垃圾桶標籤）

#### `stock_aliases`（entity resolution — 這是最脆弱的一步）
```sql
CREATE TABLE stock_aliases (
  alias TEXT NOT NULL,
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  alias_type TEXT NOT NULL CHECK (alias_type IN ('name', 'short', 'en', 'product', 'subsidiary')),
  confidence REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (alias, symbol)
);
CREATE INDEX idx_aliases_lookup ON stock_aliases(alias);
```
初始資料：TWSE 正式名稱 + 英文名 + LLM 生一次「常見簡稱」種子（之後人工修正）。
新聞/貼文做 entity resolution 時，優先查這張表，查不到才用 LLM fallback（且 fallback 結果要人工確認才進表）。

#### `sensitive_factor_catalog` + `sensitive_factor_mapping`
```sql
-- 敏感因子總表（人工維護）
CREATE TABLE sensitive_factor_catalog (
  factor_key TEXT PRIMARY KEY,       -- 'oil_price' | 'dram_spot' | 'usd_twd' | 'freight_index' | ...
  display_name TEXT NOT NULL,
  description TEXT,
  data_source TEXT,                  -- 該 factor 的市場價 / 指標資料源
  direction_hint TEXT                -- '上漲對 X 類股有利，對 Y 類股不利'
);

-- 敏感股對照（人工 seed + 新聞補強）
CREATE TABLE sensitive_factor_mapping (
  factor_key TEXT NOT NULL REFERENCES sensitive_factor_catalog(factor_key),
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  direction TEXT NOT NULL CHECK (direction IN ('positive', 'negative')),
  order_of_effect INTEGER NOT NULL DEFAULT 1,    -- 1=直接 / 2=供應鏈 / 3=二階效應
  confidence REAL NOT NULL DEFAULT 0.8,
  source TEXT NOT NULL,                          -- 'manual' | 'llm_seed' | 'news_derived'
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (factor_key, symbol, direction)
);
```
**這是 v1 的主力映射引擎**，取代 LLM 動態因果推理。初期人工維護約 10-15 個 factors × 每個 10-30 支相關股 ≈ 150-500 條映射。

#### `event_clusters`（cluster 優先於單篇）
```sql
CREATE TABLE event_clusters (
  id TEXT PRIMARY KEY,              -- uuid
  cluster_key TEXT,                 -- embedding / topic hash
  title TEXT NOT NULL,              -- cluster 代表標題
  summary TEXT,                     -- LLM 生的 cluster 摘要
  event_type TEXT,                  -- 'supply_chain' | 'policy' | 'commodity_price' | 'incident' | 'earnings' | 'geopolitical' | ...
  importance REAL NOT NULL,         -- 0-10
  mention_count INTEGER NOT NULL,   -- 聚合的新聞/貼文數
  source_diversity INTEGER,         -- 不同來源數
  first_seen_at DATETIME NOT NULL,
  last_seen_at DATETIME NOT NULL,
  affected_factors TEXT,            -- JSON array of factor_key
  llm_prompt_version TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE event_cluster_members (
  cluster_id TEXT NOT NULL REFERENCES event_clusters(id),
  source_type TEXT NOT NULL CHECK (source_type IN ('news', 'post')),
  source_id TEXT NOT NULL,          -- raw_news.id 或 raw_posts.id
  PRIMARY KEY (cluster_id, source_type, source_id)
);
```
**對 Codex 審查的回應：cluster 優先於單篇**。LLM 只對 cluster 跑（成本砍 5-10x），不對每篇跑。

#### `candidates`（候選清單 — 這是 discovery pipeline 的最終產出）
```sql
CREATE TABLE candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  run_date DATE NOT NULL,
  total_score REAL NOT NULL,

  -- 訊號分量（每一層都獨立記下來，便於 debug 和未來 calibrate）
  rule_score REAL NOT NULL DEFAULT 0,       -- 規則層：sensitive_factor_mapping hit
  stat_score REAL NOT NULL DEFAULT 0,       -- 統計層：提及異常度、cluster 熱度
  llm_score REAL NOT NULL DEFAULT 0,        -- LLM 層：cluster 摘要中直接命中
  liquidity_score REAL NOT NULL DEFAULT 0,  -- 流動性分量
  technical_score REAL NOT NULL DEFAULT 0,  -- 技術面分量（既有 signal engine 產出）

  -- 推理軌跡
  top_clusters TEXT,                        -- JSON array of cluster_id（最多 3 個）
  top_factors TEXT,                         -- JSON array of factor_key
  reasoning_summary TEXT,                   -- 一句話解釋為何入選（LLM 生或規則生）

  -- 名額管理用
  confidence REAL NOT NULL DEFAULT 0.5,
  theme_tag TEXT,                           -- 主要主題（用於 per-theme 上限）
  is_new_today INTEGER NOT NULL DEFAULT 1,  -- 是否今日新進入

  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(symbol, run_date)
);
```

#### `decision_log`（用戶回饋 — feedback loop 的骨幹）
```sql
CREATE TABLE decision_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('add', 'remove', 'pin', 'unpin', 'ignore')),
  reason_code TEXT,  -- 'too_early' | 'not_relevant' | 'already_priced_in' | 'low_liquidity' | 'theme_duplicate' | 'no_confidence' | 'manual_pin' | 'manual_add' | ...
  reason_text TEXT,
  candidate_id INTEGER REFERENCES candidates(id),
  actor TEXT NOT NULL DEFAULT 'user',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```
**Codex 審查重點：手動 remove 必須強制選原因**，否則 feedback 資料沒用。Discord 指令會用 button row 提供原因選項。

#### `replacement_policy`（100 名額的管理規則）
```sql
CREATE TABLE replacement_policy (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- v1 預設值（seed）：
-- max_slots = 100                   ← watchlist 總名額上限（包含 pinned）
-- pinned_reserve_max = 30           ← pinned 最多佔 30 席（動態區至少保留 70 席）
-- daily_max_new = 10                ← 每日最多自動建議新加入 10 支
-- per_theme_max = 15                ← 每個主題最多佔 15 席
-- stale_days_threshold = 14         ← 14 天沒新證據就降權
-- stale_days_to_drop = 30           ← 30 天沒新證據就建議移除
-- min_confidence_to_keep = 0.3      ← confidence < 0.3 建議移除
-- 備註：pin 超過 pinned_reserve_max 時，Discord 會警告但仍允許（用戶判斷）
```

#### `prompt_versions`（LLM pipeline 版本化）
```sql
CREATE TABLE prompt_versions (
  version_key TEXT PRIMARY KEY,    -- 'cluster_summary_v1' | 'event_classify_v2' | ...
  prompt_text TEXT NOT NULL,
  model TEXT NOT NULL,             -- 'haiku-4.5' | 'deepseek-chat' | ...
  params TEXT,                     -- JSON
  notes TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```
每次跑 LLM 都記 `prompt_version_key`，之後 metrics 出問題才能分辨是資料變了還是 prompt 變差了。

#### `metrics_daily`（觀測與評估）
```sql
CREATE TABLE metrics_daily (
  date DATE PRIMARY KEY,
  candidates_generated INTEGER,
  candidates_accepted INTEGER,      -- 用戶 add
  candidates_rejected INTEGER,      -- 用戶 ignore
  watchlist_size INTEGER,
  watchlist_churn INTEGER,          -- 當日新增 + 移除總數
  llm_calls_haiku INTEGER,
  llm_calls_deepseek INTEGER,
  llm_cost_usd REAL,
  clusters_formed INTEGER,
  avg_cluster_size REAL,
  entity_resolution_hit_rate REAL,  -- 查 alias 成功率
  entity_resolution_llm_fallback INTEGER
);
```

### 2.2 修改既有表

#### `watchlist`
```sql
-- 新增欄位
ALTER TABLE watchlist ADD COLUMN added_reason_code TEXT;
ALTER TABLE watchlist ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE watchlist ADD COLUMN theme_tag TEXT;
ALTER TABLE watchlist ADD COLUMN confidence REAL NOT NULL DEFAULT 0.5;
ALTER TABLE watchlist ADD COLUMN last_evidence_at DATETIME;
```

既有 `watchlist` seed 資料保留（當作手動 pin）。

### 2.3 被取消的設計（對照 v1 初版）

- ❌ `causal_links` + `expires_at`（改 confidence decay + 用 sensitive_factor_mapping 取代）
- ❌ `theme_tags` + `stock_themes`（被 sensitive_factor_mapping 取代）
- ❌ `keyword_trends`（cluster 機制直接承擔）
- ❌ `watchlist_overrides` 的 pin/ban/expires 複雜狀態機（簡化為 watchlist.is_pinned）
- ❌ Mode A / Mode C 所有 strategy abstraction

---

## 3. Loop 1：Ingest

### 責任
從 raw_news / raw_posts / FinMind 產出**乾淨、去重、已映射到 symbol** 的結構化事件。

### 流程
1. **Raw ingest**（既有）：RSS + 爬蟲寫入 `raw_news` / `raw_posts`
2. **Entity resolution**（新）：
   - 對每條 raw 記錄，用 `stock_aliases` 表做字串匹配（含 Aho-Corasick / trie）
   - 命中：寫入 `raw_news.resolved_symbols` / `raw_posts.resolved_symbols`（新增欄位，JSON array）
   - 未命中且看起來可能含股票：進 LLM fallback（一日一次 batch，Haiku）產生候選 alias，**不直接用**，寫入 `alias_candidates` 表等人工審核
3. **Clustering**（新）：
   - 對 24 小時內的 raw 記錄做聚類
   - v1 採**輕量聚類**：標題 embedding（用 Workers AI 免費 tier 的 bge-small 或直接用 hash + n-gram Jaccard）+ title similarity > 0.7 → 同 cluster
   - 每個 cluster 選出「代表記錄」（最早出現、來源權威度最高）
   - 寫入 `event_clusters` + `event_cluster_members`
4. **Cluster summarization**（新）：
   - 對每個新 cluster 跑一次 Haiku：產出 `title` / `summary` / `event_type` / `importance` / `affected_factors[]`
   - 注意：LLM 只產「事件特徵」，**不產 `event → stock` 映射**
   - 記錄 `llm_prompt_version`

### LLM 成本控制
- 每則 raw 不跑 LLM（只跑 entity resolution 的字串匹配）
- Cluster summarization 一日約 20-80 個 cluster × Haiku ≈ 每日 $0.01-0.05
- DeepSeek 只用於後續 Candidate 階段的高價值 cluster 解釋

### Fallback
- Entity resolution LLM 掛掉 → 跳過，只用 `stock_aliases` 本地匹配
- Clustering embedding 掛掉 → fallback 到標題 Jaccard
- Cluster summarization LLM 全掛 → 跳過摘要，cluster 仍然建立，`summary` 留空

---

## 4. Loop 2：Candidate

### 責任
從 `event_clusters` + 既有 signals 產生今日候選股票清單，套用 replacement policy，產出可被用戶決策的短清單。

### 多訊號 scoring（4 層訊號，各自獨立加權）

#### 層 1：Rule Score（sensitive factor 命中）
- 對每個 `event_cluster`，取其 `affected_factors[]`
- 查 `sensitive_factor_mapping`：`factor → [symbols]`
- 每個命中的股票加分：`rule_score += cluster.importance × mapping.confidence × (1 / order_of_effect)`
- **這是 v1 的主力訊號**

#### 層 2：Stat Score（統計異常度）
- 對每個 symbol，看最近 7 天被 cluster 提及的次數
- 對比過去 30 天均值 → 計算 z-score
- `stat_score = sigmoid(z_score) × 10`
- 不需要 LLM

#### 層 3：LLM Score（cluster 摘要中直接命中的股票）
- 對每個 cluster，看其 `summary` 文字中是否直接提及某 symbol（走 alias 匹配）
- 命中給一個小的 boost：`llm_score += cluster.importance × 0.3`
- 注意：這不是「LLM 推理」，是「LLM 產的摘要裡有直接提到」。降權因為直接命中的股票通常已反映

#### 層 4：Technical + Liquidity
- `technical_score`：既有 signal engine 產出，取 `weighted_value.sum()` 對接
- `liquidity_score`：日均成交金額 → sigmoid 到 0-10

#### 最終
```
total_score = 0.40 × rule_score
            + 0.20 × stat_score
            + 0.10 × llm_score
            + 0.20 × technical_score
            + 0.10 × liquidity_score
```
初始權重是拍腦袋，`prompt_versions` + `metrics_daily` 累積 2-4 週後根據 decision_log 校準。

### Replacement Policy 套用
1. 讀 `replacement_policy` 設定
2. 取出當前 watchlist 全量
3. 依規則計算「建議移除清單」：
   - `confidence < min_confidence_to_keep` 的
   - `last_evidence_at` 距今 > `stale_days_to_drop` 的
   - **排除 `is_pinned = 1` 的**
4. 依規則計算「建議新增清單」：
   - 按 `total_score` 排序
   - 排除已在 watchlist 的
   - 排除 `per_theme_max` 已達上限的主題
   - 取 top `daily_max_new` 支
5. 最終輸出：`(add_list, remove_list, unchanged_list)` → 下一個 Loop

---

## 5. Loop 3：Decision

### 責任
把 Candidate 的建議交給用戶，收集決策 + 原因，回灌資料。

### Discord Digest（每日一次，post-market cron 觸發）
```
📊 Watchlist 建議 — 2026-04-11
═════════════════════════════════════

✨ 建議新增（3 / 10 個名額）

1. 2610 華航  [分數 8.2]
   主題：運價敏感 / 能源敏感
   證據：🔥 伊朗-以色列衝突升溫（cluster #a3f1, 12 則報導）
         📈 國際油價 3 日漲幅 +8%
   [  ➕ 加入  ] [ 🚫 忽略：理由 ▾ ]

2. 6505 台塑化  [分數 7.8]
   ...

3. 5248 景傳  [分數 7.1]
   ...

⚠️ 建議移除（2 支）

4. 2498 宏達電  [信心 0.2 · 已 17 天無新證據]
   [  ➖ 移除  ] [ 🔒 保留 ]

5. ...

📈 Metrics：昨日候選 15 支，接受 4，拒絕 3，忽略 8
```

### Discord Commands
```
/watchlist add <symbol> [reason]
/watchlist remove <symbol> <reason_code>   ← reason 必填
/watchlist pin <symbol>
/watchlist unpin <symbol>
/watchlist list
/watchlist why <symbol>                    ← 顯示分數拆解 + 最近事件
```

### Button-based Feedback
拒絕/移除時跳出 reason 選單（不是自由文字）：
```
- 相關但太早 (too_early)
- 不相關 (not_relevant)
- 已反映在股價 (already_priced_in)
- 流動性不足 (low_liquidity)
- 主題已有代表股 (theme_duplicate)
- 沒信心 (no_confidence)
- 其他（自由文字）
```
每個 reason_code 寫入 `decision_log`，之後做權重校準用。

---

## 6. 支撐系統

### A. Entity / Alias Registry
- `stock_aliases` 初始化：TWSE 正式名 + 英文名 + 人工種子常見簡稱
- 更新機制：管理指令 `/alias add 3706 神雲` 寫入 + LLM fallback 候選進 `alias_candidates` 等審核
- 定期掃描 `decision_log` 中 `reason_code='not_relevant'` 的，反查是不是 entity 錯誤，累積足夠就加 blacklist

### B. Sensitive Factor Map
- **v1 手動 seed 約 10-15 個 factors**：
  ```
  oil_price            原油價格
  dram_spot            DRAM 現貨價
  nand_spot            NAND 現貨價
  usd_twd              美元台幣
  freight_baltic       波羅的海運價 BDI
  freight_container    貨櫃運價 SCFI
  power_rate           台灣電價
  copper_lme           銅價
  nickel_lme           鎳價
  defense_budget       國防預算/軍工訂單
  ai_server_capex      AI server 資本支出
  low_earth_satellite  低軌衛星
  us_chip_sanction     美中晶片制裁
  fed_rate_direction   Fed 利率方向
  ```
- 每個 factor × 相關股票 10-30 支：由 Codex/Gemini 協助產初稿後人工修正
- 監控：新聞 cluster 反覆 hit 某 factor 但映射股票太少 → 觸發「主題擴充」提醒

### C. Metrics & Observability
- `metrics_daily` 每日 post-market cron 寫入
- Discord 每週發一次週報：候選接受率、各 reason_code 分布、LLM 成本、top performing factors
- 成本異常（超過設定閾值 2x）自動告警

---

## 7. LLM 使用策略

| 用途 | 模型 | 頻率 | 成本估算 |
|---|---|---|---|
| Stock profile 一次性結構化（`sensitive_factors`）| Haiku | 一次性 ~1800 支 | ~$0.5-1.0 一次 |
| Entity alias fallback | Haiku | 每日 < 50 次 | < $0.01/day |
| Cluster summarization | Haiku | 每日 20-80 cluster | $0.01-0.05/day |
| High-importance event deep analysis（v1 可選）| DeepSeek | 每日 0-5 cluster | $0.02-0.10/day |
| Per-watchlist-stock analysis（既有）| DeepSeek | 每日 ~100 支 × 2 session | 沿用既有成本 |

**總新增 LLM 成本：v1 估計每日 < $0.20**（不含既有 sonnet-analyze）

### 節約原則
- **永不重算**：cluster 摘要、profile 結構化、entity resolution 結果都寫 DB
- **Cluster 先於單篇**：LLM 只對 cluster 跑
- **本地規則先於 LLM**：能用 `sensitive_factor_mapping` 算的就不問 LLM
- **Prompt 版本化**：`prompt_versions` 表追蹤每次結果的來源 prompt，後續 calibration 用

---

## 8. 錯誤恢復與 Fallback

| 故障場景 | Fallback 行為 |
|---|---|
| Haiku API 全掛 | Entity fallback 跳過；cluster summary 留空；candidate pipeline 仍用規則層 + 統計層運作 |
| DeepSeek API 全掛 | Deep analysis 跳過；不阻擋 digest |
| FinMind 限流 | 當日 technical/chip signals 用 T-1 資料 fallback；標註 stale |
| 爬蟲失敗 | 沿用 T-1 的 cluster + candidate（digest 標註「資料未更新」）|
| D1 寫入失敗 | 重試 3 次後進 `ingest_jobs` retry queue；cron 下次重跑 |
| 無新事件產生 | 沿用昨日 candidates，`is_new_today = 0`，digest 發「今日無變化」 |

---

## 9. 冷啟動計劃（Day 1 - Day 14）

### Day 1（部署日）
- [ ] 跑 migrations 建所有新表
- [ ] 從 TWSE 爬 universe 初始化（~1800 支）
- [ ] Seed `sensitive_factor_catalog` 15 個 factors
- [ ] Seed `sensitive_factor_mapping` 初稿（由 Codex/Gemini 產，人工修）
- [ ] 從既有 watchlist 60 支全部標為 `is_pinned = 1`（避免 v1 啟動就被移除）
- [ ] 跑一次 stock_profile 結構化 LLM job（一次性）

### Day 2-7（資料累積期）
- Ingest loop 跑起來，每日 cluster + summarize
- Candidate loop 產出 candidates 但**不執行 replacement**，只記錄到表
- 每日 Discord digest 發「觀察期候選」

### Day 8-14（開始執行 replacement）
- 啟用 replacement policy（daily_max_new=5 保守值）
- 開始收集 decision_log
- 每日 metrics 觀察，根據 reason_code 分布調整 scoring 權重

### Day 15+（進入穩態）
- daily_max_new 依品質調整到 10
- 開始校準權重
- 考慮啟用 LLM deep analysis（DeepSeek 對高分 cluster）

---

## 10. v1 範圍（MVP）

### In scope
- [x] 這份 design spec
- [ ] 所有新表 migrations
- [ ] `universe` 爬蟲（TWSE 上市 + 上櫃清單，月更）
- [ ] `stock_profile` v1 欄位 + 一次性 LLM 結構化
- [ ] `stock_aliases` 初始化 + 手動指令
- [ ] `sensitive_factor_catalog` + `mapping` seed（人工 + AI 協作）
- [ ] Ingest loop：cluster + summarize + entity resolve
- [ ] Candidate loop：4 層 scoring + replacement policy
- [ ] Decision loop：Discord digest + commands + button-based reason
- [ ] `decision_log` + `metrics_daily`
- [ ] Fallback 機制（所有「LLM 掛掉」場景）
- [ ] 冷啟動 14 天計劃執行

### Out of scope（v2+）
- LLM 動態因果推理（Codex review 建議延到 v2 當訊號之一）
- Mode A / Mode C 自動選股策略
- 自動 entity alias 學習（v1 都走人工審核）
- 基本面資料（月營收、P/E、P/B）
- `sonnet-analyze` prompt 注入事件上下文（先看 Candidate 品質穩了再接）
- 回測系統（v2 再來，`candidates` 和 `decision_log` 的歷史本身就是 v2 回測資料）

---

## 11. 待實作時再決定的小問題

這些不阻擋設計定案，但實作階段需要選：

1. **Clustering 用 embedding 還是 Jaccard**：Workers AI 的 bge-small 免費 tier 夠嗎？不夠就先 Jaccard。
2. **Discord button 的互動 token 時效**：Discord interaction token 只活 15 分鐘，每日 digest 要考慮 token expiry → 用 persistent components。
3. **`stock_profile` LLM 結構化如何分批**：1800 支 × Haiku 一次性 job，要分批避免 timeout；每批 50 支、錯誤 retry。
4. **`metrics_daily` 的 LLM 成本如何估算**：從 CF AI Gateway 的 logs 抓 token 數 × 單價。

---

## 12. 對原始用戶需求的回應檢查表

| 需求 | 這份 spec 的實現方式 |
|---|---|
| 只有 100 支如何選 | `replacement_policy` + daily_max_new + per_theme_max |
| 從新聞/社群找關鍵字 | Ingest loop 的 cluster + summarize |
| 映射到台股公司 | `stock_aliases` + `sensitive_factor_mapping` + entity resolution |
| 第一性原理因果推理 | v1 用 `sensitive_factor_mapping` 模擬一階/二階/三階效應（`order_of_effect` 欄位）；v2 加 LLM 層補動態推理 |
| 雙向（事件→股票 / 股票→事件）| `sensitive_factor_mapping` 雙向可查；`candidates.top_clusters` 保留反查能力 |
| Mode B 為主、可切換 | v1 只做 Mode B，但 schema 已保留 `decision_log` 等資料，Mode A/C 實作成本極低 |
| 手動 add/remove watchlist | Discord `/watchlist add/remove` |
| CP 值最佳化 | Cluster-level LLM + 本地規則優先 + 永不重算 |

---

**這份 spec 到此為止。**
下一步：經用戶審核後，invoke writing-plans skill 產生 implementation plan。
