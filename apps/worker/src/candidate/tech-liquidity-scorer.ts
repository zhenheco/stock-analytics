export interface TechScoreEntry {
  score: number;
}

export interface LiquidityScoreEntry {
  score: number;
  avgVolume: number;
}

function sigmoid10(x: number): number {
  return 10 / (1 + Math.exp(-x));
}

export async function computeTechScores(
  db: D1Database,
): Promise<Map<string, TechScoreEntry>> {
  const latestRun = await db
    .prepare(`SELECT MAX(run_at) AS latest FROM signals`)
    .first<{ latest: string | null }>();

  if (!latestRun?.latest) {
    return new Map();
  }

  const rows = await db
    .prepare(
      `SELECT symbol, SUM(weighted_value) AS total
         FROM signals
        WHERE run_at = ?
        GROUP BY symbol`,
    )
    .bind(latestRun.latest)
    .all<{ symbol: string; total: number }>();

  const result = new Map<string, TechScoreEntry>();

  for (const row of rows.results) {
    result.set(row.symbol, { score: row.total });
  }

  return result;
}

export async function computeLiquidityScores(
  db: D1Database,
): Promise<Map<string, LiquidityScoreEntry>> {
  const since = new Date(Date.now() - 20 * 24 * 3_600_000)
    .toISOString()
    .slice(0, 10);
  const rows = await db
    .prepare(
      `SELECT symbol, AVG(volume * close) AS avg_turnover
         FROM price_daily
        WHERE date >= ?
          AND volume IS NOT NULL
          AND close IS NOT NULL
        GROUP BY symbol`,
    )
    .bind(since)
    .all<{ symbol: string; avg_turnover: number }>();

  const result = new Map<string, LiquidityScoreEntry>();
  const midpoint = 100_000_000;

  for (const row of rows.results) {
    const normalized = Math.log(Math.max(row.avg_turnover, 1) / midpoint);
    result.set(row.symbol, {
      score: sigmoid10(normalized),
      avgVolume: row.avg_turnover,
    });
  }

  return result;
}
