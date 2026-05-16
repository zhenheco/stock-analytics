const STATUS_PASS = '達標';
const STATUS_FAIL = '未達標';
const STATUS_UNKNOWN = '資料不足';

function toNumber(value) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function countBy(rows, keyName, keyValue, countName = 'cnt') {
  return rows
    .filter((row) => row[keyName] === keyValue)
    .reduce((sum, row) => sum + toNumber(row[countName]), 0);
}

function formatPercent(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function statusLabel(pass) {
  return pass ? STATUS_PASS : STATUS_FAIL;
}

export function parseWranglerJson(raw) {
  const parsed = JSON.parse(raw);

  if (Array.isArray(parsed)) {
    if (Array.isArray(parsed[0]?.results)) {
      return parsed[0].results;
    }
    return parsed;
  }

  if (Array.isArray(parsed?.results)) {
    return parsed.results;
  }

  if (Array.isArray(parsed?.result?.[0]?.results)) {
    return parsed.result[0].results;
  }

  if (Array.isArray(parsed?.result)) {
    return parsed.result;
  }

  throw new Error('Unsupported wrangler JSON output shape');
}

export function computeReviewMetrics(rows) {
  const q1 = rows.q1 ?? [];
  const q2 = rows.q2 ?? [];
  const q3 = rows.q3 ?? [];
  const q4 = rows.q4 ?? [];
  const q5 = rows.q5 ?? [];
  const q6 = rows.q6 ?? [];
  const a1 = rows.a1 ?? [];
  const a2 = rows.a2 ?? [];

  const accepted = countBy(a1, 'action', 'add') + countBy(a1, 'action', 'remove');
  const rejected = countBy(a1, 'action', 'ignore');
  const decided = accepted + rejected;
  const acceptanceRate = decided > 0 ? round(accepted / decided, 4) : 0;
  const candidateStatusAccepted = countBy(q1, 'status', 'accepted');
  const candidateStatusRejected = countBy(q1, 'status', 'rejected');
  const candidateStatusExpired = countBy(q1, 'status', 'expired');
  const candidateStatusPending = countBy(q1, 'status', 'pending');

  const watchlistCurrent = countBy(q2, 'bucket', 'current');
  const watchlistAdded = countBy(q2, 'bucket', 'added_14d');
  const watchlistRemoved = countBy(q2, 'bucket', 'removed_14d');
  const watchlistNetChange = watchlistAdded - watchlistRemoved;

  const nlTotal = q3.reduce((sum, row) => sum + toNumber(row.total), 0);
  const nlExecuted = q3.reduce((sum, row) => sum + toNumber(row.executed_cnt), 0);
  const nlExecutedRate = nlTotal > 0 ? round(nlExecuted / nlTotal, 4) : 0;
  const nlAvgConfidence = nlTotal > 0
    ? round(q3.reduce((sum, row) => sum + (toNumber(row.avg_conf) * toNumber(row.total)), 0) / nlTotal, 2)
    : 0;

  const paperTradeCount = q4.reduce((sum, row) => sum + toNumber(row.cnt), 0);
  const stopLossTakeProfitCount = q4
    .filter((row) => row.source === 'stop_loss' || row.source === 'take_profit')
    .reduce((sum, row) => sum + toNumber(row.cnt), 0);

  const paperAccounts = q5.map((row) => ({
    userId: String(row.user_id ?? ''),
    totalPnl: toNumber(row.total_pnl),
    totalPnlPct: toNumber(row.total_pnl_pct),
  }));

  const llmCallsHaiku = q6.reduce((sum, row) => sum + toNumber(row.haiku_total), 0);
  const llmCallsDeepseek = q6.reduce((sum, row) => sum + toNumber(row.deepseek_total), 0);
  const llmCostUsd = round(q6.reduce((sum, row) => sum + toNumber(row.cost_usd_total), 0), 2);
  const llmDaysWithData = q6.reduce((sum, row) => sum + toNumber(row.days_with_data), 0);
  const llmCostVerified = llmCostUsd > 0 || (llmCallsHaiku + llmCallsDeepseek) === 0;

  const pendingTotal = a2.reduce((sum, row) => sum + toNumber(row.total), 0);
  const pendingConsumed = a2.reduce((sum, row) => sum + toNumber(row.consumed), 0);
  const pendingConsumedRate = pendingTotal > 0 ? round(pendingConsumed / pendingTotal, 4) : 0;
  const pendingExpiredUnconsumed = a2.reduce((sum, row) => sum + toNumber(row.expired_unconsumed), 0);

  const autoExecuteReady = acceptanceRate >= 0.3
    && watchlistNetChange >= 5
    && watchlistNetChange <= 10;
  const v2Ready = paperTradeCount >= 10 && nlAvgConfidence >= 0.75 && nlExecutedRate >= 0.7;

  return {
    accepted,
    rejected,
    acceptanceRate,
    candidateStatusAccepted,
    candidateStatusRejected,
    candidateStatusExpired,
    candidateStatusPending,
    watchlistCurrent,
    watchlistAdded,
    watchlistRemoved,
    watchlistNetChange,
    nlTotal,
    nlExecuted,
    nlExecutedRate,
    nlAvgConfidence,
    paperTradeCount,
    stopLossTakeProfitCount,
    paperAccounts,
    llmCallsHaiku,
    llmCallsDeepseek,
    llmCostUsd,
    llmCostVerified,
    llmDaysWithData,
    pendingTotal,
    pendingConsumed,
    pendingConsumedRate,
    pendingExpiredUnconsumed,
    autoExecuteRecommendation: autoExecuteReady ? 'consider_enable' : 'keep_disabled',
    v2Recommendation: v2Ready ? 'consider_after_user_confirmation' : 'defer',
  };
}

function renderRawTable(rows) {
  if (!rows.length) {
    return '_No rows._';
  }

  const columns = Array.from(rows.reduce((keys, row) => {
    Object.keys(row).forEach((key) => keys.add(key));
    return keys;
  }, new Set()));

  return [
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${columns.map((column) => String(row[column] ?? '')).join(' | ')} |`),
  ].join('\n');
}

export function buildReviewReport({ generatedAt = new Date().toISOString(), rows }) {
  const metrics = computeReviewMetrics(rows);
  const acceptedRejectedStatus = metrics.acceptanceRate >= 0.3;
  const watchlistStatus = metrics.watchlistNetChange >= 5 && metrics.watchlistNetChange <= 10;
  const nlExecutedStatus = metrics.nlExecutedRate >= 0.7;
  const nlConfidenceStatus = metrics.nlAvgConfidence >= 0.75;
  const paperTradeStatus = metrics.paperTradeCount >= 10;
  const llmCostStatus = metrics.llmCostVerified
    ? statusLabel(metrics.llmCostUsd <= 5)
    : STATUS_UNKNOWN;

  const autoExecuteLine = metrics.autoExecuteRecommendation === 'consider_enable'
    ? '建議可考慮啟用，但仍需人工確認 14 天內沒有誤點或客訴。'
    : '不建議啟用；維持 dry-run，等下一輪 review。';
  const v2Line = metrics.v2Recommendation === 'consider_after_user_confirmation'
    ? '可進入 PRD 草稿，但需要用戶口頭確認要做 real trade tracking。'
    : '暫緩；先累積更多 paper trading / NL 使用數據。';

  return `# v1.5 2 週評估報告

Generated at: ${generatedAt}

## 1. 數字 dashboard

| 指標 | 預期 | 實際 | 結論 |
|------|------|------|------|
| Candidates accepted/rejected ratio | >= 30% | ${formatPercent(metrics.acceptanceRate)} | ${statusLabel(acceptedRejectedStatus)} |
| Watchlist 14 天淨換股 | 5-10 支 | ${metrics.watchlistNetChange} 支 | ${statusLabel(watchlistStatus)} |
| NL router executed 比例 | >= 70% | ${formatPercent(metrics.nlExecutedRate)} | ${statusLabel(nlExecutedStatus)} |
| NL router avg confidence | >= 0.75 | ${metrics.nlAvgConfidence.toFixed(2)} | ${statusLabel(nlConfidenceStatus)} |
| Paper trading 14 天交易 | >= 10 筆 | ${metrics.paperTradeCount} 筆 | ${statusLabel(paperTradeStatus)} |
| LLM 成本（14 天） | <= $5 | $${metrics.llmCostUsd.toFixed(2)} | ${llmCostStatus} |
| 停損停利盤後觸發 | note 含 daily_close | ${metrics.stopLossTakeProfitCount} 筆 | ${metrics.stopLossTakeProfitCount === 0 ? '無觸發' : '需抽查'} |

## 2. 達標 vs 未達標

- accepted: ${metrics.accepted}
- rejected: ${metrics.rejected}
- candidate status accepted: ${metrics.candidateStatusAccepted}
- candidate status rejected: ${metrics.candidateStatusRejected}
- candidate status expired: ${metrics.candidateStatusExpired}
- candidate status pending: ${metrics.candidateStatusPending}
- current watchlist count: ${metrics.watchlistCurrent}
- added_14d: ${metrics.watchlistAdded}
- removed_14d: ${metrics.watchlistRemoved}
- NL executed: ${metrics.nlExecuted}/${metrics.nlTotal}
- pending action consumed rate: ${formatPercent(metrics.pendingConsumedRate)}
- pending expired unconsumed: ${metrics.pendingExpiredUnconsumed}
- LLM days with data: ${metrics.llmDaysWithData}
- LLM calls haiku: ${metrics.llmCallsHaiku}
- LLM calls deepseek: ${metrics.llmCallsDeepseek}
- LLM cost verified: ${metrics.llmCostVerified ? 'yes' : 'no'}

Note: accepted/rejected ratio is computed from \`decision_log\` user actions (\`add\`/\`remove\` vs \`ignore\`). \`candidates.status = rejected\` also includes pipeline-screened candidates that were not surfaced as user decisions.
${metrics.llmCostVerified ? '' : '\nNote: metrics_daily 有 LLM call count 但成本為 0；本次成本指標只能視為資料不足，不應解讀為達標。'}

## 3. 3 個決策

- \`replacement_policy.auto_execute_enabled\`：${autoExecuteLine}
- \`per_theme_max\`：本報告不自動變更；若主題集中度查詢顯示 >= 2 個主題超過 30%，再收緊到 10。
- v2 real trade tracking：${v2Line}

## 4. 是否進 v2

${v2Line}

## 5. 下個 2 週要做的事

- 若 auto-execute 未啟用：維持 Discord button 人工確認，下一輪 review 再判斷。
- 若 paper trading 未達標：先改善 slash command / NL command 使用體驗，不急著做 real trade ledger。
- 若 LLM 成本超標：拆模型成本來源並降低高成本 pipeline 頻率。
- 若 LLM 成本資料不足：補齊 metrics_daily 的 token/cost 寫入後再判斷是否達標。

## Appendix: raw query outputs

### Q1 candidates status

${renderRawTable(rows.q1 ?? [])}

### Q2 watchlist diff

${renderRawTable(rows.q2 ?? [])}

### Q3 NL router

${renderRawTable(rows.q3 ?? [])}

### Q4 paper trading

${renderRawTable(rows.q4 ?? [])}

### Q5 paper account

${renderRawTable(rows.q5 ?? [])}

### Q6 LLM cost

${renderRawTable(rows.q6 ?? [])}

### A1 decision reason audit

${renderRawTable(rows.a1 ?? [])}

### A2 pending action audit

${renderRawTable(rows.a2 ?? [])}
`;
}
