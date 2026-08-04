import {
  buildAliasIndex,
  resolveSymbols,
  type AliasRow,
} from '../ingest/entity-resolve';

export interface LlmScoreEntry {
  score: number;
}

export interface LlmScoreOptions {
  windowHours?: number;
}

interface ClusterSummaryRow {
  id: string;
  importance: number;
  title: string | null;
  summary: string | null;
}

export async function computeLlmScores(
  db: D1Database,
  opts: LlmScoreOptions = {},
): Promise<Map<string, LlmScoreEntry>> {
  const windowHours = opts.windowHours ?? 48;
  const sinceIso = new Date(Date.now() - windowHours * 3_600_000).toISOString();

  const aliases = await db
    .prepare(`SELECT alias, symbol FROM stock_aliases`)
    .all<AliasRow>();
  const aliasIndex = buildAliasIndex(aliases.results);

  const clusters = await db
    .prepare(
      `SELECT id, importance, title, summary
         FROM event_clusters
        WHERE summarized_at IS NOT NULL
          AND datetime(last_seen_at) >= datetime(?)`,
    )
    .bind(sinceIso)
    .all<ClusterSummaryRow>();

  const result = new Map<string, LlmScoreEntry>();

  for (const cluster of clusters.results) {
    const text = [cluster.title ?? '', cluster.summary ?? ''].join(' ');
    const symbols = resolveSymbols(text, aliasIndex);

    for (const symbol of symbols) {
      const entry = result.get(symbol) ?? { score: 0 };
      entry.score += cluster.importance * 0.3;
      result.set(symbol, entry);
    }
  }

  return result;
}
