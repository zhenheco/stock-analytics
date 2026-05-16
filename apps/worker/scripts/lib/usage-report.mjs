function toNumber(value) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function countBy(rows, key, value, countKey = 'cnt') {
  return rows
    .filter((row) => row[key] === value)
    .reduce((sum, row) => sum + toNumber(row[countKey]), 0);
}

function formatPercent(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function renderTable(rows) {
  if (!rows.length) {
    return '_No rows._';
  }
  const columns = Array.from(rows.reduce((set, row) => {
    Object.keys(row).forEach((key) => set.add(key));
    return set;
  }, new Set()));
  return [
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${columns.map((column) => String(row[column] ?? '')).join(' | ')} |`),
  ].join('\n');
}

export function computeUsageMetrics(rows) {
  const digestRuns = rows.digestRuns ?? [];
  const digestActions = rows.digestActions ?? [];
  const decisions = rows.decisions ?? [];
  const nl = rows.nl ?? [];
  const paper = rows.paper ?? [];
  const metricsDaily = rows.metricsDaily ?? [];
  const watchlist = rows.watchlist ?? [];

  const digestDelivered = digestRuns.reduce((sum, row) => sum + toNumber(row.sent), 0);
  const fullCards = digestRuns.reduce((sum, row) => sum + toNumber(row.full_card_count), 0);
  const summarizedCards = digestRuns.reduce((sum, row) => sum + toNumber(row.summarized_card_count), 0);
  const candidateActionsSent = digestActions.length;
  const candidateActionsConsumed = countBy(digestActions, 'status', 'consumed', 'cnt')
    || digestActions.filter((row) => row.status === 'consumed').length;
  const candidateActionsExpired = countBy(digestActions, 'status', 'expired', 'cnt')
    || digestActions.filter((row) => row.status === 'expired').length;
  const candidateAdds = countBy(decisions, 'action', 'add');
  const candidateRemoves = countBy(decisions, 'action', 'remove');
  const candidateIgnores = countBy(decisions, 'action', 'ignore');
  const candidateKeeps = decisions
    .filter((row) => row.action === 'ignore' && row.reason_code === 'keep_current')
    .reduce((sum, row) => sum + toNumber(row.cnt), 0);

  const nlTotal = nl.reduce((sum, row) => sum + toNumber(row.cnt), 0);
  const nlExecuted = nl
    .filter((row) => row.outcome_reason === 'executed')
    .reduce((sum, row) => sum + toNumber(row.cnt), 0);
  const nlExecutionRate = nlTotal > 0 ? nlExecuted / nlTotal : 0;

  const paperTradeCount = paper
    .filter((row) => row.kind === 'trade')
    .reduce((sum, row) => sum + toNumber(row.cnt), 0);
  const paperCommandCount = paper.reduce((sum, row) => sum + toNumber(row.cnt), 0);

  const llmCallsHaiku = metricsDaily.reduce((sum, row) => sum + toNumber(row.llm_calls_haiku), 0);
  const llmCallsDeepseek = metricsDaily.reduce((sum, row) => sum + toNumber(row.llm_calls_deepseek), 0);
  const llmCostUsd = metricsDaily.reduce((sum, row) => sum + toNumber(row.llm_cost_usd), 0);
  const llmCostVerified = llmCostUsd > 0 || (llmCallsHaiku + llmCallsDeepseek) === 0;

  const watchlistCurrent = countBy(watchlist, 'bucket', 'current');
  const watchlistAdded = countBy(watchlist, 'bucket', 'added');
  const watchlistRemoved = countBy(watchlist, 'bucket', 'removed');
  const watchlistChurn = watchlistAdded + watchlistRemoved;

  const autoExecuteReady = candidateAdds + candidateRemoves >= 5
    && candidateIgnores > 0
    && candidateActionsExpired <= candidateActionsConsumed;
  const v2Ready = paperTradeCount >= 10 && nlExecutionRate >= 0.7;

  return {
    digestDelivered,
    fullCards,
    summarizedCards,
    candidateActionsSent,
    candidateActionsConsumed,
    candidateActionsExpired,
    candidateAdds,
    candidateRemoves,
    candidateIgnores,
    candidateKeeps,
    nlTotal,
    nlExecuted,
    nlExecutionRate,
    paperTradeCount,
    paperCommandCount,
    llmCallsHaiku,
    llmCallsDeepseek,
    llmCostUsd,
    llmCostVerified,
    watchlistCurrent,
    watchlistAdded,
    watchlistRemoved,
    watchlistChurn,
    autoExecuteReady,
    v2Ready,
  };
}

export function buildUsageReport({ generatedAt = new Date().toISOString(), rows }) {
  const metrics = computeUsageMetrics(rows);
  const autoExecuteLine = metrics.autoExecuteReady
    ? '達到觀察門檻；仍需人工確認後才可另行啟用。'
    : '未達標；維持 dry-run。';
  const v2Line = metrics.v2Ready
    ? '可進入 v2 討論；仍需用戶明確確認。'
    : '未達標；先累積 paper trading 與 NL 使用。';
  const llmCostStatus = metrics.llmCostVerified ? 'verified' : 'unverified';

  return `# v1.6 Weekly Usage Report

Generated at: ${generatedAt}

## Dashboard

| Metric | Value |
| --- | --- |
| Digest delivered | ${metrics.digestDelivered} |
| Full candidate cards | ${metrics.fullCards} |
| Summarized candidate cards | ${metrics.summarizedCards} |
| Candidate actions consumed | ${metrics.candidateActionsConsumed}/${metrics.candidateActionsSent} |
| Candidate actions expired | ${metrics.candidateActionsExpired} |
| Candidate add/remove/ignore | ${metrics.candidateAdds}/${metrics.candidateRemoves}/${metrics.candidateIgnores} |
| NL executed | ${metrics.nlExecuted}/${metrics.nlTotal} (${formatPercent(metrics.nlExecutionRate)}) |
| Paper trade count | ${metrics.paperTradeCount} |
| Paper command count | ${metrics.paperCommandCount} |
| Watchlist churn | ${metrics.watchlistChurn} |
| LLM calls haiku/deepseek | ${metrics.llmCallsHaiku}/${metrics.llmCallsDeepseek} |
| LLM cost | $${metrics.llmCostUsd.toFixed(4)} (${llmCostStatus}) |

## Readiness

- \`replacement_policy.auto_execute_enabled\`: ${autoExecuteLine}
- v2 real trade tracking: ${v2Line}

## Raw Inputs

### Candidate digest runs

${renderTable(rows.digestRuns ?? [])}

### Candidate digest actions

${renderTable(rows.digestActions ?? [])}

### Candidate decisions

${renderTable(rows.decisions ?? [])}

### NL outcomes

${renderTable(rows.nl ?? [])}

### Paper usage

${renderTable(rows.paper ?? [])}

### Metrics daily

${renderTable(rows.metricsDaily ?? [])}

### Watchlist churn

${renderTable(rows.watchlist ?? [])}
`;
}
