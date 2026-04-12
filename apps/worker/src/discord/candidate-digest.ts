import type { Env } from '../env';
import {
  applyReplacementPolicy,
  loadPolicyConfig,
  type WatchlistEntry,
} from '../candidate/replacement';
import type { ScoredCandidate } from '../candidate/combiner';

interface CandidateRow {
  symbol: string;
  name: string;
  total_score: number;
  rule_score: number;
  stat_score: number;
  llm_score: number;
  technical_score: number;
  liquidity_score: number;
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
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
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
    topClusters: parseStringArray(row.top_clusters),
    topFactors: parseStringArray(row.top_factors),
  };
}

function buildDigestDescription(args: {
  date: string;
  addList: Array<ScoredCandidate & { name: string; clusterTitles: string[] }>;
  removeList: Array<WatchlistEntry & { name: string }>;
  dailyMaxNew: number;
  candidateCount: number;
}): string {
  const addSection = args.addList.length > 0
    ? args.addList.map((candidate, index) => {
      const topFactors = candidate.topFactors.length > 0
        ? candidate.topFactors.join(', ')
        : '無';
      const topEvents = candidate.clusterTitles.length > 0
        ? candidate.clusterTitles.join(' / ')
        : '無';
      return [
        `${index + 1}. ${candidate.symbol} ${candidate.name}  [分數 ${candidate.totalScore}]`,
        `   主題：${topFactors}`,
        `   📰 相關事件：${topEvents}`,
      ].join('\n');
    }).join('\n\n')
    : '今日無建議新增';

  const removeSection = args.removeList.length > 0
    ? args.removeList.map((entry) => (
      `${entry.symbol} ${entry.name}  [信心 ${entry.confidence} · 已 ${daysSince(entry.lastEvidenceAt)} 天無新證據]`
    )).join('\n')
    : '今日無建議移除';

  return [
    '═══════════════════',
    '',
    `✨ 建議新增（${args.addList.length} / ${args.dailyMaxNew} 個名額）`,
    '',
    addSection,
    '',
    `⚠️ 建議移除（${args.removeList.length} 支）`,
    '',
    removeSection,
    '',
    `📈 Metrics：今日候選 ${args.candidateCount} 支`,
  ].join('\n');
}

export async function publishCandidateDigest(env: Env): Promise<DigestResponse> {
  const date = todayTpe();
  const [candidateRows, watchlistRows, policy] = await Promise.all([
    env.DB.prepare(
      `SELECT
         c.symbol,
         u.name AS name,
         c.total_score,
         c.rule_score,
         c.stat_score,
         c.llm_score,
         c.technical_score,
         c.liquidity_score,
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

  const clusterIds = new Set<string>();
  for (const candidate of replacement.addList) {
    for (const clusterId of candidate.topClusters) {
      clusterIds.add(clusterId);
    }
  }

  const clusterTitleMap = new Map<string, string>();
  if (clusterIds.size > 0) {
    const placeholders = Array.from({ length: clusterIds.size }, () => '?').join(', ');
    const clusterRows = await env.DB.prepare(
      `SELECT id, title FROM event_clusters WHERE id IN (${placeholders})`,
    )
      .bind(...Array.from(clusterIds))
      .all<ClusterRow>();
    for (const row of clusterRows.results) {
      clusterTitleMap.set(row.id, row.title);
    }
  }

  const namedAddList = replacement.addList.map((candidate) => {
    const row = candidateRows.results.find((entry) => entry.symbol === candidate.symbol);
    return {
      ...candidate,
      name: row?.name ?? candidate.symbol,
      clusterTitles: candidate.topClusters
        .map((clusterId) => clusterTitleMap.get(clusterId))
        .filter((title): title is string => Boolean(title)),
    };
  });

  const namedRemoveList = replacement.removeList.map((entry) => {
    const row = watchlistRows.results.find((watchlistRow) => watchlistRow.symbol === entry.symbol);
    return { ...entry, name: row?.name ?? entry.symbol };
  });

  const payload = {
    embeds: [
      {
        title: `📊 Watchlist 建議 — ${date}`,
        description: buildDigestDescription({
          date,
          addList: namedAddList,
          removeList: namedRemoveList,
          dailyMaxNew: policy.dailyMaxNew,
          candidateCount: candidateRows.results.length,
        }),
        color: 0x1f8b4c,
        timestamp: new Date().toISOString(),
      },
    ],
  };

  const response = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(`candidate digest webhook failed: ${response.status}`);
  }

  return {
    sent: true,
    addCount: namedAddList.length,
    removeCount: namedRemoveList.length,
  };
}

export { buildDigestDescription };
