import type { Env } from '../env';
import {
  buildCandidateAddCustomId,
  buildCandidateKeepCustomId,
  buildCandidateRejectCustomId,
  buildCandidateRemoveCustomId,
  CANDIDATE_REJECT_OPTIONS,
  DISCORD_REPLY_DISCLAIMER,
  reasonCodeLabel,
} from './candidate-actions';
import {
  applyReplacementPolicy,
  loadPolicyConfig,
  type PolicyConfig,
  type WatchlistEntry,
} from '../candidate/replacement';
import type { ScoredCandidate } from '../candidate/combiner';

interface CandidateRow {
  id: number;
  symbol: string;
  name: string | null;
  total_score: number;
  rule_score: number;
  stat_score: number;
  llm_score: number;
  technical_score: number;
  liquidity_score: number;
  theme_tag: string | null;
  top_clusters: string | null;
  top_factors: string | null;
}

interface ClusterRow {
  id: string;
  title: string;
}

interface DigestResponse {
  sent: true;
  addCount: number;
  removeCount: number;
}

interface DiscordMessage {
  id: string;
}

interface LatestCandidateIdRow {
  id: number;
  symbol: string;
}

interface NamedAddCandidate extends ScoredCandidate {
  candidateId: number;
  name: string;
  clusterTitles: string[];
}

interface NamedRemoveEntry extends WatchlistEntry {
  candidateId: number;
  name: string;
}

function todayTpe(): string {
  const now = new Date(Date.now() + 8 * 3600_000);
  return now.toISOString().slice(0, 10);
}

function daysSince(timestamp: string | null): number {
  if (!timestamp) {
    return 0;
  }
  const diffMs = Date.now() - Date.parse(timestamp);
  return Math.max(0, Math.floor(diffMs / (24 * 3600_000)));
}

function parseStringArray(value: string | null): string[] {
  if (!value) {
    return [];
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}

function toScoredCandidate(row: CandidateRow): ScoredCandidate {
  return {
    symbol: row.symbol,
    totalScore: row.total_score,
    ruleScore: row.rule_score,
    statScore: row.stat_score,
    llmScore: row.llm_score,
    technicalScore: row.technical_score,
    liquidityScore: row.liquidity_score,
    themeTag: row.theme_tag,
    topClusters: parseStringArray(row.top_clusters),
    topFactors: parseStringArray(row.top_factors),
  };
}

function candidateRemoveReason(
  entry: WatchlistEntry,
  policy: PolicyConfig,
): 'stale_evidence' | 'no_confidence' {
  if (entry.confidence < policy.minConfidenceToKeep) {
    return 'no_confidence';
  }

  const staleDays = daysSince(entry.lastEvidenceAt);
  return staleDays > policy.staleDaysToDropInDays ? 'stale_evidence' : 'no_confidence';
}

function buildDigestDescription(args: {
  addList: NamedAddCandidate[];
  removeList: NamedRemoveEntry[];
  dailyMaxNew: number;
  candidateCount: number;
}): string {
  const addSection = args.addList.length > 0
    ? args.addList.map((candidate, index) => (
      `${index + 1}. ${candidate.symbol} ${candidate.name}  [分數 ${candidate.totalScore.toFixed(1)}]`
    )).join('\n')
    : '今日無建議新增';

  const removeSection = args.removeList.length > 0
    ? args.removeList.map((entry) => (
      `${entry.symbol} ${entry.name}  [信心 ${entry.confidence} · 已 ${daysSince(entry.lastEvidenceAt)} 天無新證據]`
    )).join('\n')
    : '今日無建議移除';

  return [
    `✨ 建議新增（${args.addList.length} / ${args.dailyMaxNew} 個名額）`,
    addSection,
    '',
    `⚠️ 建議移除（${args.removeList.length} 支）`,
    removeSection,
    '',
    `📈 Metrics：今日候選 ${args.candidateCount} 支`,
    '下方卡片可直接執行加入 / 忽略 / 移除 / 保留。',
  ].join('\n');
}

function buildSummaryPayload(args: {
  date: string;
  addList: NamedAddCandidate[];
  removeList: NamedRemoveEntry[];
  dailyMaxNew: number;
  candidateCount: number;
}): Record<string, unknown> {
  return {
    embeds: [
      {
        title: `📊 Watchlist 建議 — ${args.date}`,
        description: buildDigestDescription(args),
        color: 0x1f8b4c,
        footer: { text: DISCORD_REPLY_DISCLAIMER },
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

function buildAddCandidatePayload(candidate: NamedAddCandidate): Record<string, unknown> {
  const topFactors = candidate.topFactors.length > 0
    ? candidate.topFactors.join(', ')
    : '無';
  const topEvents = candidate.clusterTitles.length > 0
    ? candidate.clusterTitles.join(' / ')
    : '無';

  return {
    embeds: [
      {
        title: `➕ 建議加入 ${candidate.symbol} ${candidate.name}`,
        description: [
          `總分：${candidate.totalScore.toFixed(2)}`,
          `主題：${topFactors}`,
          `📰 相關事件：${topEvents}`,
        ].join('\n'),
        color: 0x2ecc71,
        footer: { text: DISCORD_REPLY_DISCLAIMER },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: '➕ 加入',
            custom_id: buildCandidateAddCustomId(candidate.candidateId, candidate.symbol),
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: buildCandidateRejectCustomId(candidate.candidateId, candidate.symbol),
            placeholder: '🚫 忽略原因',
            options: CANDIDATE_REJECT_OPTIONS,
          },
        ],
      },
    ],
  };
}

function buildRemoveCandidatePayload(
  entry: NamedRemoveEntry,
  policy: PolicyConfig,
): Record<string, unknown> {
  const reasonCode = candidateRemoveReason(entry, policy);
  const daysWithoutEvidence = daysSince(entry.lastEvidenceAt);

  return {
    embeds: [
      {
        title: `➖ 建議移除 ${entry.symbol} ${entry.name}`,
        description: [
          `原因：${reasonCodeLabel(reasonCode)}`,
          `信心：${entry.confidence}`,
          `已 ${daysWithoutEvidence} 天無新證據`,
        ].join('\n'),
        color: 0xe67e22,
        footer: { text: DISCORD_REPLY_DISCLAIMER },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 4,
            label: '➖ 移除',
            custom_id: buildCandidateRemoveCustomId(entry.candidateId, entry.symbol, reasonCode),
          },
          {
            type: 2,
            style: 2,
            label: '🔒 保留',
            custom_id: buildCandidateKeepCustomId(entry.candidateId, entry.symbol),
          },
        ],
      },
    ],
  };
}

async function syncCandidateStatusesForDigest(
  db: D1Database,
  runDate: string,
  addSymbols: string[],
): Promise<void> {
  const statements = [
    db.prepare(
      `UPDATE candidates
       SET status = 'rejected',
           decided_at = CURRENT_TIMESTAMP
       WHERE run_date = ?
         AND status = 'pending'`,
    ).bind(runDate),
    ...addSymbols.map((symbol) => db.prepare(
      `UPDATE candidates
       SET status = 'pending',
           decided_at = NULL,
           created_at = CURRENT_TIMESTAMP
       WHERE symbol = ?
         AND run_date = ?`,
    ).bind(symbol, runDate)),
  ];

  if (statements.length > 0) {
    await db.batch(statements);
  }
}

async function sendWebhookPayload(
  env: Env,
  payload: Record<string, unknown>,
): Promise<DiscordMessage> {
  const response = await fetch(`${env.DISCORD_WEBHOOK_URL}?wait=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(`candidate digest webhook failed: ${response.status}`);
  }

  return response.json<DiscordMessage>();
}

export async function publishCandidateDigest(env: Env): Promise<DigestResponse> {
  const date = todayTpe();
  const [candidateRows, watchlistRows, policy] = await Promise.all([
    env.DB.prepare(
      `SELECT
         c.id,
         c.symbol,
         u.name AS name,
         c.total_score,
         c.rule_score,
         c.stat_score,
         c.llm_score,
         c.technical_score,
         c.liquidity_score,
         c.theme_tag,
         c.top_clusters,
         c.top_factors
       FROM candidates c
       LEFT JOIN universe u ON u.symbol = c.symbol
       WHERE c.run_date = ?
       ORDER BY c.total_score DESC
       LIMIT 10`,
    )
      .bind(date)
      .all<CandidateRow>(),
    env.DB.prepare(
      `SELECT
         symbol,
         is_pinned AS isPinned,
         confidence,
         last_evidence_at AS lastEvidenceAt,
         theme_tag AS themeTag,
         name
       FROM watchlist`,
    ).all<WatchlistEntry & { name: string }>(),
    loadPolicyConfig(env.DB),
  ]);

  const candidates = candidateRows.results.map(toScoredCandidate);
  const replacement = applyReplacementPolicy(watchlistRows.results, candidates, policy);

  await syncCandidateStatusesForDigest(
    env.DB,
    date,
    replacement.addList.map((candidate) => candidate.symbol),
  );

  const clusterIds = new Set<string>();
  for (const candidate of replacement.addList) {
    for (const clusterId of candidate.topClusters) {
      clusterIds.add(clusterId);
    }
  }

  const clusterTitleMap = new Map<string, string>();
  if (clusterIds.size > 0) {
    const clusterRows = await env.DB.prepare(
      `SELECT id, title
       FROM event_clusters
       WHERE id IN (SELECT value FROM json_each(?))`,
    )
      .bind(JSON.stringify(Array.from(clusterIds)))
      .all<ClusterRow>();
    for (const row of clusterRows.results) {
      clusterTitleMap.set(row.id, row.title);
    }
  }

  const rowMap = new Map(candidateRows.results.map((row) => [row.symbol, row] as const));
  const watchlistMap = new Map(
    watchlistRows.results.map((row) => [row.symbol, row] as const),
  );
  const latestCandidateIdMap = new Map<string, number>();

  const removeSymbols = replacement.removeList.map((entry) => entry.symbol);
  if (removeSymbols.length > 0) {
    const latestCandidateRows = await env.DB.prepare(
      `SELECT c.id, c.symbol
       FROM candidates c
       JOIN (
         SELECT symbol, MAX(run_date) AS max_run_date
         FROM candidates
         WHERE symbol IN (SELECT value FROM json_each(?))
         GROUP BY symbol
       ) latest
         ON latest.symbol = c.symbol
        AND latest.max_run_date = c.run_date`,
    )
      .bind(JSON.stringify(removeSymbols))
      .all<LatestCandidateIdRow>();
    for (const row of latestCandidateRows.results) {
      latestCandidateIdMap.set(row.symbol, row.id);
    }
  }

  const namedAddList: NamedAddCandidate[] = replacement.addList.map((candidate) => {
    const row = rowMap.get(candidate.symbol);
    if (!row) {
      throw new Error(`missing candidate row for ${candidate.symbol}`);
    }
    return {
      ...candidate,
      candidateId: row.id,
      name: row?.name ?? candidate.symbol,
      clusterTitles: candidate.topClusters
        .map((clusterId) => clusterTitleMap.get(clusterId))
        .filter((title): title is string => typeof title === 'string'),
    };
  });

  const namedRemoveList: NamedRemoveEntry[] = replacement.removeList.map((entry) => {
    const row = watchlistMap.get(entry.symbol);
    const candidateId = latestCandidateIdMap.get(entry.symbol);
    if (!candidateId) {
      throw new Error(`missing candidate row for removal symbol ${entry.symbol}`);
    }
    return {
      ...entry,
      candidateId,
      name: row?.name ?? entry.symbol,
    };
  });

  await sendWebhookPayload(env, buildSummaryPayload({
    date,
    addList: namedAddList,
    removeList: namedRemoveList,
    dailyMaxNew: policy.dailyMaxNew,
    candidateCount: candidateRows.results.length,
  }));

  for (const candidate of namedAddList) {
    await sendWebhookPayload(env, buildAddCandidatePayload(candidate));
  }

  for (const entry of namedRemoveList) {
    await sendWebhookPayload(env, buildRemoveCandidatePayload(entry, policy));
  }

  return {
    sent: true,
    addCount: namedAddList.length,
    removeCount: namedRemoveList.length,
  };
}

export { buildDigestDescription };
