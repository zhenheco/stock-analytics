# v1.5 上線 2 週評估 Checklist

**Trigger date**: 2026-05-16
**Companion**: `2026-05-01-revised-design.md` §9 cold start v2 計劃
**Owner**: 用戶（讓 Claude 跑）

---

## 0.1 目前實作狀態（2026-05-12 更新）

v1.5 互動功能已實作，可在 2026-05-16 評估實際使用數據：

- Pipeline B candidate digest buttons 已可真執行 add / remove / keep / reject，並寫 `decision_log`。
- candidate remove / keep 不再依賴近期 `candidates` row；watchlist-only removal 也能發布互動卡。
- candidate button 已有 consumed replay guard，重複點擊不會重複執行。
- `/ask` 已走 Discord deferred ACK，再由 followup edit 回覆 NL router 結果，避免 3 秒 timeout。
- Paper trading slash commands 已有 `/buy` / `/sell` / `/position` / `/liquidate` / `/pnl` / `/reset-paper`。
- 停損停利目前是盤後收盤價檢查，不是盤中即時監控；交易 note 會記錄 `daily_close` 日期。

評估報告要以這些行為為準；不要再把它們視為「待實作」功能。

---

## 0. 觸發方式

5/16 macOS Reminders 提醒 → 開 Claude Code 說一句：
> 跑 v1.5 2 週評估報告

Claude 會自動：
1. 跑下面 6 個 wrangler 查詢
2. 對照 §9 cold start v2 預期
3. 產出報告到 `docs/investor/2026-05-16-v15-2week-review.md`

Automation command（只在 2026-05-16 或之後跑 live）：

```bash
pnpm --filter worker v15:review -- --live
```

Dry-run / fixture 測試可用：

```bash
pnpm --filter worker v15:review -- --from-dir <fixture-dir> --output /tmp/v15-review.md
```

---

## 1. 6 個 wrangler 查詢（複製貼上即跑）

```bash
cd "/Volumes/500G/Claude Code Projects/Stock analytics/apps/worker"

# Q1 — candidates 過去 14 天 status 分布（看用戶有沒有點 button）
pnpm exec wrangler d1 execute stock-analytics --remote --command="
SELECT status, COUNT(*) AS cnt
FROM candidates
WHERE created_at > datetime('now', '-14 days')
GROUP BY status"

# Q2 — watchlist diff（14 天前 vs 今天 symbol 差異）
pnpm exec wrangler d1 execute stock-analytics --remote --command="
SELECT 'current' AS bucket, COUNT(*) AS cnt FROM watchlist
UNION ALL
SELECT 'added_14d', COUNT(*) FROM decision_log
  WHERE action='add' AND created_at > datetime('now', '-14 days')
UNION ALL
SELECT 'removed_14d', COUNT(*) FROM decision_log
  WHERE action='remove' AND created_at > datetime('now', '-14 days')"

# Q3 — NL router 準確度（/ask 解析品質）
pnpm exec wrangler d1 execute stock-analytics --remote --command="
SELECT parsed_intent, COUNT(*) AS total,
       SUM(executed) AS executed_cnt,
       AVG(confidence) AS avg_conf
FROM nl_intent_log
WHERE created_at > datetime('now', '-14 days')
GROUP BY parsed_intent"

# Q4 — Paper trading 使用頻率
pnpm exec wrangler d1 execute stock-analytics --remote --command="
SELECT side, source, COUNT(*) AS cnt, SUM(qty * price) AS gross
FROM paper_transactions
WHERE executed_at > datetime('now', '-14 days')
GROUP BY side, source
ORDER BY cnt DESC"

# Q5 — Paper account 績效
pnpm exec wrangler d1 execute stock-analytics --remote --command="
SELECT user_id, cash_balance, equity_value, realized_pnl_total,
       (equity_value - initial_capital) AS total_pnl,
       ROUND((equity_value - initial_capital) * 100.0 / initial_capital, 2) AS total_pnl_pct
FROM paper_account"

# Q6 — LLM 成本累計
pnpm exec wrangler d1 execute stock-analytics --remote --command="
SELECT
  SUM(llm_calls_haiku) AS haiku_total,
  SUM(llm_calls_deepseek) AS deepseek_total,
  ROUND(SUM(llm_cost_usd), 2) AS cost_usd_total,
  COUNT(*) AS days_with_data
FROM metrics_daily
WHERE date > date('now', '-14 days')"
```

### 1.1 輔助 audit 查詢（不算 #6 驗收的 6 個核心查詢）

這兩個查詢用來支援 #10 / #11 的後續判斷；若時間很趕，先完成上面 6 個核心查詢與報告。

```bash
# A1 — decision reason 分布（看 reject / keep / remove 是否集中在某些理由）
pnpm exec wrangler d1 execute stock-analytics --remote --command="
SELECT action, COALESCE(reason_code, '(none)') AS reason_code, COUNT(*) AS cnt
FROM decision_log
WHERE created_at > datetime('now', '-14 days')
GROUP BY action, reason_code
ORDER BY action, cnt DESC"

# A2 — pending action 消耗率（看確認流程是否被大量放棄或過期）
pnpm exec wrangler d1 execute stock-analytics --remote --command="
SELECT action_type,
       COUNT(*) AS total,
       SUM(CASE WHEN consumed_at IS NOT NULL THEN 1 ELSE 0 END) AS consumed,
       SUM(CASE WHEN consumed_at IS NULL AND expires_at <= datetime('now') THEN 1 ELSE 0 END) AS expired_unconsumed
FROM pending_actions
WHERE created_at > datetime('now', '-14 days')
GROUP BY action_type
ORDER BY total DESC"
```

---

## 2. 評估框架（spec §9 預期 vs 實際）

| 指標 | 預期（spec §9）| 實際（5/16 填）| 結論 |
|------|----------------|----------------|------|
| Candidates accepted/rejected ratio | accepted ≥ 30%（用戶會點 button）| `____%` | 達標→可開 auto_execute / 未達→保持 dry-run |
| Watchlist 14 天淨換股 | 5-10 支 | `____` 支 | 太少→放寬 daily_max_new / 太多→收緊 |
| NL router executed 比例 | ≥ 70%（confidence 過門檻）| `____%` | 太低→調 prompt / 改 model |
| NL router avg confidence | ≥ 0.75 | `____` | 太低→prompt 重寫 |
| Paper trading 14 天交易 | ≥ 10 筆 | `____` 筆 | 達標→評估 v2 / 未達→先觀察 |
| LLM 成本（14 天）| ≤ $5 | `$____` | 超→看是哪個 model 暴衝 |
| 停損停利盤後觸發 | note 含 `daily_close` 且 webhook 標示收盤價 | `____` 筆 | 無觸發→正常；有觸發需抽查價格來源 |

計算備註：
- `accepted/rejected ratio` 以 Q1 的 accepted / rejected 類 status 為主；若 status 命名與實作不同，改用 Q2/A1 的 `decision_log.action` 補算。
- `Watchlist 14 天淨換股` = Q2 `added_14d - removed_14d`，並同時看 current count 是否接近 100。
- `Paper trading 14 天交易` 以 Q4 所有 side/source 的 `cnt` 加總；另看 `source IN ('stop_loss','take_profit')` 是否與停損停利指標相符。
- `停損停利盤後觸發` 以 Q4 的 `source='stop_loss'/'take_profit'` 加總；抽查時確認 `paper_transactions.note` 仍含 `daily_close`。
- `誤點客訴` 目前沒有獨立表；用 A1/A2 找異常模式，再人工對照 Discord 記錄。若要進 auto-execute，報告必須明寫「未觀察到誤點證據」或列出疑似案例。

---

## 3. 3 個決策點

### 決策 1：`replacement_policy.auto_execute_enabled` 切 true？

- **切 true 條件**：accepted/rejected ≥ 30% AND 14 天無誤點客訴 AND watchlist diff 變動合理
- **動作**：`UPDATE replacement_policy SET value='true' WHERE key='auto_execute_enabled'`

### 決策 2：`per_theme_max` 是否從 15 收緊到 10？

- **收緊條件**：14 天有 ≥ 2 個主題佔 watchlist 超過 30%（過度集中）
- **動作**：`UPDATE replacement_policy SET value='10' WHERE key='per_theme_max'`

### 決策 3：進 v2（real trade tracking）？

- **進 v2 條件**：paper trading 14 天 ≥ 10 筆 AND NL 解析準確 ≥ 0.75 AND 用戶口頭確認想做
- **動作**：開 v2 spec（real_transactions/real_positions/real_account schema、/log-trade slash、tw-fee.ts 加 day_trade flag、trade_diff_daily cron）

---

## 4. 報告產出位置

`docs/investor/2026-05-16-v15-2week-review.md`，結構：

```markdown
# v1.5 2 週評估報告

## 1. 數字 dashboard（§2 表格填完）

## 2. 達標 vs 未達標

## 3. 3 個決策（採納 / 不採納 + 理由）

## 4. 是否進 v2（含時程）

## 5. 下個 2 週要做的事
```

---

## 5. 自動化提醒

macOS Reminder 已設：2026-05-16 09:00（看到提醒打開 Claude Code 說「跑 v1.5 2 週評估」）

如果遺失提醒可以手動再建：
```bash
osascript -e 'tell application "Reminders" to make new reminder with properties {name:"v1.5 2 週評估報告", body:"打開 Claude Code 說：跑 v1.5 2 週評估", due date:date "2026/5/16 09:00"}'
```
