import type { Env } from '../env';
import {
  buildCandidateAddCustomId,
  buildCandidateKeepCustomId,
  buildCandidateObserveCustomId,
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
  fundamental_note: string | null;
}

interface ClusterRow {
  id: string;
  title: string;
}

interface DigestResponse {
  sent: true;
  addCount: number;
  removeCount: number;
  summarizedCount: number;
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
  fundamentalNote: string | null;
}

interface NamedRemoveEntry extends WatchlistEntry {
  candidateId: number | null;
  name: string;
}

interface DigestSelection {
  fullAddList: NamedAddCandidate[];
  fullRemoveList: NamedRemoveEntry[];
  summarizedAddList: NamedAddCandidate[];
  summarizedRemoveList: NamedRemoveEntry[];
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
  summarizedAddList?: NamedAddCandidate[];
  summarizedRemoveList?: NamedRemoveEntry[];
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
  const summarizedCount = (args.summarizedAddList?.length ?? 0)
    + (args.summarizedRemoveList?.length ?? 0);
  const overflowSection = summarizedCount > 0
    ? [
      `其餘 ${summarizedCount} 個建議已折疊：`,
      ...(args.summarizedAddList ?? []).map((candidate) => (
        `- 新增觀察：${candidate.symbol} ${candidate.name} [分數 ${candidate.totalScore.toFixed(1)}]`
      )),
      ...(args.summarizedRemoveList ?? []).map((entry) => (
        `- 移除候選：${entry.symbol} ${entry.name} [信心 ${entry.confidence}]`
      )),
    ].join('\n')
    : '無折疊建議';

  return [
    `✨ 建議新增（${args.addList.length} / ${args.dailyMaxNew} 個名額）`,
    addSection,
    '',
    `⚠️ 建議移除（${args.removeList.length} 支）`,
    removeSection,
    '',
    overflowSection,
    '',
    `📈 Metrics：今日候選 ${args.candidateCount} 支`,
    '下方卡片只放最重要決策，可直接執行加入 / 先觀察 / 忽略 / 移除 / 保留。',
  ].join('\n');
}

function buildSummaryPayload(args: {
  date: string;
  addList: NamedAddCandidate[];
  removeList: NamedRemoveEntry[];
  summarizedAddList: NamedAddCandidate[];
  summarizedRemoveList: NamedRemoveEntry[];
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
  const lines = [
    `總分：${candidate.totalScore.toFixed(2)}`,
    `主題：${topFactors}`,
    `📰 相關事件：${topEvents}`,
  ];
  if (candidate.fundamentalNote) {
    lines.push(`基本面：${candidate.fundamentalNote}`);
  }

  return {
    embeds: [
      {
        title: `➕ 建議加入 ${candidate.symbol} ${candidate.name}`,
        description: lines.join('\n'),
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
          {
            type: 2,
            style: 2,
            label: '👀 先觀察',
            custom_id: buildCandidateObserveCustomId(candidate.candidateId, candidate.symbol),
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

export function selectDigestCards(
  addList: NamedAddCandidate[],
  removeList: NamedRemoveEntry[],
  maxFullCards: number,
): DigestSelection {
  const limit = Math.max(1, Math.floor(maxFullCards));
  const combined = [
    ...addList.map((entry) => ({ kind: 'add' as const, entry, score: entry.totalScore })),
    ...removeList.map((entry) => ({
      kind: 'remove' as const,
      entry,
      score: 10 - Math.max(0, Math.min(1, entry.confidence)) * 10,
    })),
  ].sort((a, b) => b.score - a.score);
  const full = combined.slice(0, limit);
  const fullAddSymbols = new Set(
    full.filter((item) => item.kind === 'add').map((item) => item.entry.symbol),
  );
  const fullRemoveSymbols = new Set(
    full.filter((item) => item.kind === 'remove').map((item) => item.entry.symbol),
  );

  return {
    fullAddList: addList.filter((entry) => fullAddSymbols.has(entry.symbol)),
    fullRemoveList: removeList.filter((entry) => fullRemoveSymbols.has(entry.symbol)),
    summarizedAddList: addList.filter((entry) => !fullAddSymbols.has(entry.symbol)),
    summarizedRemoveList: removeList.filter((entry) => !fullRemoveSymbols.has(entry.symbol)),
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

async function loadNumberPolicy(
  db: D1Database,
  key: string,
  fallback: number,
): Promise<number> {
  const row = await db
    .prepare('SELECT value FROM replacement_policy WHERE key = ?')
    .bind(key)
    .first<{ value: string }>();
  const parsed = Number(row?.value ?? fallback);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function getLastRowId(result: Awaited<ReturnType<D1PreparedStatement['run']>>): number {
  const id = Number(result.meta.last_row_id ?? 0);
  if (!Number.isInteger(id) || id < 1) {
    throw new Error('failed to obtain inserted row id');
  }
  return id;
}

async function createDigestRun(
  db: D1Database,
  args: {
    runDate: string;
    candidateCount: number;
    fullCardCount: number;
    summarizedCardCount: number;
  },
): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO candidate_digest_runs (
         run_date,
         sent,
         full_card_count,
         summarized_card_count,
         candidate_count
       ) VALUES (?, 0, ?, ?, ?)`,
    )
    .bind(
      args.runDate,
      args.fullCardCount,
      args.summarizedCardCount,
      args.candidateCount,
    )
    .run();
  return getLastRowId(result);
}

async function markDigestRunSent(
  db: D1Database,
  digestRunId: number,
  discordMessageId: string | null,
): Promise<void> {
  await db
    .prepare(
      `UPDATE candidate_digest_runs
          SET sent = 1,
              discord_message_id = ?,
              sent_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
    )
    .bind(discordMessageId, digestRunId)
    .run();
}

async function insertDigestAction(
  db: D1Database,
  args: {
    digestRunId: number;
    candidateId: number | null;
    symbol: string;
    actionKind: 'add' | 'reject' | 'remove' | 'keep' | 'observe';
    customId: string;
    cardKind: 'full' | 'summary';
    discordMessageId?: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO candidate_digest_actions (
         digest_run_id,
         candidate_id,
         symbol,
         action_kind,
         custom_id,
         card_kind,
         discord_message_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      args.digestRunId,
      args.candidateId,
      args.symbol,
      args.actionKind,
      args.customId,
      args.cardKind,
      args.discordMessageId ?? null,
    )
    .run();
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
         c.top_factors,
         c.fundamental_note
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
  const blockThreshold = await loadNumberPolicy(env.DB, 'candidate_ignore_block_threshold', 3);
  const ignoredRows = await env.DB.prepare(
    `SELECT symbol, COUNT(*) AS cnt
       FROM decision_log
      WHERE action = 'ignore'
      GROUP BY symbol
     HAVING cnt >= ?`,
  )
    .bind(blockThreshold)
    .all<{ symbol: string; cnt: number }>();
  const blockedRows = await env.DB.prepare(
    `SELECT symbol
       FROM trial_candidates
      WHERE status = 'blocked'`,
  ).all<{ symbol: string }>();
  const suppressedSymbols = new Set([
    ...ignoredRows.results.map((row) => row.symbol),
    ...blockedRows.results.map((row) => row.symbol),
  ]);
  const replacement = applyReplacementPolicy(
    watchlistRows.results,
    candidates.filter((candidate) => !suppressedSymbols.has(candidate.symbol)),
    policy,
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
      fundamentalNote: row.fundamental_note,
      clusterTitles: candidate.topClusters
        .map((clusterId) => clusterTitleMap.get(clusterId))
        .filter((title): title is string => typeof title === 'string'),
    };
  });

  const namedRemoveList: NamedRemoveEntry[] = replacement.removeList.map((entry) => {
    const row = watchlistMap.get(entry.symbol);
    const candidateId = latestCandidateIdMap.get(entry.symbol) ?? null;
    return {
      ...entry,
      candidateId,
      name: row?.name ?? entry.symbol,
    };
  });

  const maxFullCards = await loadNumberPolicy(env.DB, 'digest_full_card_limit', 3);
  const selection = selectDigestCards(namedAddList, namedRemoveList, maxFullCards);
  await syncCandidateStatusesForDigest(
    env.DB,
    date,
    selection.fullAddList.map((candidate) => candidate.symbol),
  );
  const summarizedCount = selection.summarizedAddList.length + selection.summarizedRemoveList.length;
  const digestRunId = await createDigestRun(env.DB, {
    runDate: date,
    candidateCount: candidateRows.results.length,
    fullCardCount: selection.fullAddList.length + selection.fullRemoveList.length,
    summarizedCardCount: summarizedCount,
  });

  const summaryMessage = await sendWebhookPayload(env, buildSummaryPayload({
    date,
    addList: selection.fullAddList,
    removeList: selection.fullRemoveList,
    summarizedAddList: selection.summarizedAddList,
    summarizedRemoveList: selection.summarizedRemoveList,
    dailyMaxNew: policy.dailyMaxNew,
    candidateCount: candidateRows.results.length,
  }));
  await markDigestRunSent(env.DB, digestRunId, summaryMessage.id ?? null);

  for (const candidate of selection.fullAddList) {
    const message = await sendWebhookPayload(env, buildAddCandidatePayload(candidate));
    await insertDigestAction(env.DB, {
      digestRunId,
      candidateId: candidate.candidateId,
      symbol: candidate.symbol,
      actionKind: 'add',
      customId: buildCandidateAddCustomId(candidate.candidateId, candidate.symbol),
      cardKind: 'full',
      discordMessageId: message.id,
    });
    await insertDigestAction(env.DB, {
      digestRunId,
      candidateId: candidate.candidateId,
      symbol: candidate.symbol,
      actionKind: 'observe',
      customId: buildCandidateObserveCustomId(candidate.candidateId, candidate.symbol),
      cardKind: 'full',
      discordMessageId: message.id,
    });
    await insertDigestAction(env.DB, {
      digestRunId,
      candidateId: candidate.candidateId,
      symbol: candidate.symbol,
      actionKind: 'reject',
      customId: buildCandidateRejectCustomId(candidate.candidateId, candidate.symbol),
      cardKind: 'full',
      discordMessageId: message.id,
    });
  }

  for (const entry of selection.fullRemoveList) {
    const reasonCode = candidateRemoveReason(entry, policy);
    const message = await sendWebhookPayload(env, buildRemoveCandidatePayload(entry, policy));
    await insertDigestAction(env.DB, {
      digestRunId,
      candidateId: entry.candidateId,
      symbol: entry.symbol,
      actionKind: 'remove',
      customId: buildCandidateRemoveCustomId(entry.candidateId, entry.symbol, reasonCode),
      cardKind: 'full',
      discordMessageId: message.id,
    });
    await insertDigestAction(env.DB, {
      digestRunId,
      candidateId: entry.candidateId,
      symbol: entry.symbol,
      actionKind: 'keep',
      customId: buildCandidateKeepCustomId(entry.candidateId, entry.symbol),
      cardKind: 'full',
      discordMessageId: message.id,
    });
  }

  for (const candidate of selection.summarizedAddList) {
    await insertDigestAction(env.DB, {
      digestRunId,
      candidateId: candidate.candidateId,
      symbol: candidate.symbol,
      actionKind: 'add',
      customId: `summary_cand_add_${candidate.candidateId}_${candidate.symbol}`,
      cardKind: 'summary',
    });
  }

  for (const entry of selection.summarizedRemoveList) {
    await insertDigestAction(env.DB, {
      digestRunId,
      candidateId: entry.candidateId,
      symbol: entry.symbol,
      actionKind: 'remove',
      customId: `summary_cand_remove_${entry.candidateId ?? 'wl'}_${entry.symbol}`,
      cardKind: 'summary',
    });
  }

  return {
    sent: true,
    addCount: selection.fullAddList.length,
    removeCount: selection.fullRemoveList.length,
    summarizedCount,
  };
}

export { buildDigestDescription };
