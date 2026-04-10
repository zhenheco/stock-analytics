/**
 * Analyze closed positions from the past 7 days and compute
 * hit/miss counts per signal_key.
 *
 * A "hit" means the signal was present on a profitable position (pnl_pct > 0).
 * A "miss" means the signal was present on an unprofitable position (pnl_pct <= 0).
 */

interface ClosedPositionRow {
  id: number;
  pnl_pct: number | null;
  triggered_signals: string | null;
}

export async function analyzeWeeklyPerformance(
  db: D1Database,
): Promise<Map<string, { hits: number; misses: number }>> {
  const result = await db
    .prepare(
      `SELECT p.id, p.pnl_pct, r.triggered_signals
       FROM positions p
       JOIN recommendations r ON p.recommendation_id = r.id
       WHERE p.exit_date >= date('now', '-7 days')
         AND p.exit_date IS NOT NULL`,
    )
    .all<ClosedPositionRow>();

  const perfMap = new Map<string, { hits: number; misses: number }>();

  for (const row of result.results) {
    if (row.triggered_signals == null) continue;

    let signals: string[];
    try {
      signals = JSON.parse(row.triggered_signals) as string[];
    } catch {
      continue;
    }

    const isProfitable = (row.pnl_pct ?? 0) > 0;

    for (const signal of signals) {
      const existing = perfMap.get(signal) ?? { hits: 0, misses: 0 };
      if (isProfitable) {
        existing.hits += 1;
      } else {
        existing.misses += 1;
      }
      perfMap.set(signal, existing);
    }
  }

  // Update cumulative hit/miss counts in signal_weights
  const updateStmts = [...perfMap.entries()].map(([key, counts]) =>
    db
      .prepare(
        `UPDATE signal_weights
         SET hit_count = hit_count + ?, miss_count = miss_count + ?
         WHERE signal_key = ?`,
      )
      .bind(counts.hits, counts.misses, key),
  );

  if (updateStmts.length > 0) {
    await db.batch(updateStmts);
  }

  return perfMap;
}
