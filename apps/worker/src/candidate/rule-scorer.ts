export interface RuleScoreEntry {
  score: number;
  topClusters: string[];
  topFactors: string[];
}

export interface RuleScoreOptions {
  windowHours?: number;
}

interface ClusterRow {
  id: string;
  importance: number;
  affected_factors: string | null;
}

interface MappingRow {
  symbol: string;
  confidence: number;
  order_of_effect: number;
}

export async function computeRuleScores(
  db: D1Database,
  opts: RuleScoreOptions = {},
): Promise<Map<string, RuleScoreEntry>> {
  const windowHours = opts.windowHours ?? 48;
  const sinceIso = new Date(Date.now() - windowHours * 3_600_000).toISOString();

  const clusters = await db
    .prepare(
      `SELECT id, importance, affected_factors
         FROM event_clusters
        WHERE summarized_at IS NOT NULL
          AND affected_factors IS NOT NULL
          AND affected_factors != '[]'
          AND datetime(last_seen_at) >= datetime(?)
        ORDER BY importance DESC`,
    )
    .bind(sinceIso)
    .all<ClusterRow>();

  const result = new Map<string, RuleScoreEntry>();

  for (const cluster of clusters.results) {
    let factors: string[];

    try {
      factors = JSON.parse(cluster.affected_factors ?? 'null') as string[];
    } catch {
      continue;
    }

    if (!Array.isArray(factors) || factors.length === 0) {
      continue;
    }

    for (const factor of factors) {
      if (typeof factor !== 'string' || factor.length === 0) {
        continue;
      }

      const mappings = await db
        .prepare(
          `SELECT symbol, confidence, order_of_effect
             FROM sensitive_factor_mapping
            WHERE factor_key = ?`,
        )
        .bind(factor)
        .all<MappingRow>();

      for (const mapping of mappings.results) {
        if (!mapping.order_of_effect) {
          continue;
        }

        const delta =
          cluster.importance * mapping.confidence * (1 / mapping.order_of_effect);

        let entry = result.get(mapping.symbol);
        if (!entry) {
          entry = { score: 0, topClusters: [], topFactors: [] };
          result.set(mapping.symbol, entry);
        }

        entry.score += delta;

        if (
          !entry.topClusters.includes(cluster.id) &&
          entry.topClusters.length < 3
        ) {
          entry.topClusters.push(cluster.id);
        }

        if (!entry.topFactors.includes(factor) && entry.topFactors.length < 5) {
          entry.topFactors.push(factor);
        }
      }
    }
  }

  return result;
}
