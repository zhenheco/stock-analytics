export interface StatScoreEntry {
  score: number;
  mentionCount7d: number;
  mentionCount30d: number;
}

interface ResolvedRow {
  resolved_symbols: string | null;
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

function countMentions(rows: ResolvedRow[]): Map<string, number> {
  const counts = new Map<string, number>();

  for (const row of rows) {
    let symbols: unknown;

    try {
      symbols = JSON.parse(row.resolved_symbols ?? 'null');
    } catch {
      continue;
    }

    if (!Array.isArray(symbols)) {
      continue;
    }

    for (const symbol of symbols) {
      if (typeof symbol !== 'string' || symbol.length === 0) {
        continue;
      }

      counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
    }
  }

  return counts;
}

export async function computeStatScores(
  db: D1Database,
): Promise<Map<string, StatScoreEntry>> {
  const since7d = new Date(Date.now() - 7 * 24 * 3_600_000).toISOString();
  const since30d = new Date(Date.now() - 30 * 24 * 3_600_000).toISOString();

  const recent7d = await db
    .prepare(
      `SELECT resolved_symbols
         FROM raw_news
        WHERE resolved_at IS NOT NULL
          AND resolved_symbols != '[]'
          AND datetime(COALESCE(published_at, scraped_at)) >= datetime(?)
       UNION ALL
       SELECT resolved_symbols
         FROM raw_posts
        WHERE resolved_at IS NOT NULL
          AND resolved_symbols != '[]'
          AND datetime(COALESCE(posted_at, scraped_at)) >= datetime(?)`,
    )
    .bind(since7d, since7d)
    .all<ResolvedRow>();

  const recent30d = await db
    .prepare(
      `SELECT resolved_symbols
         FROM raw_news
        WHERE resolved_at IS NOT NULL
          AND resolved_symbols != '[]'
          AND datetime(COALESCE(published_at, scraped_at)) >= datetime(?)
       UNION ALL
       SELECT resolved_symbols
         FROM raw_posts
        WHERE resolved_at IS NOT NULL
          AND resolved_symbols != '[]'
          AND datetime(COALESCE(posted_at, scraped_at)) >= datetime(?)`,
    )
    .bind(since30d, since30d)
    .all<ResolvedRow>();

  const count7d = countMentions(recent7d.results);
  const count30d = countMentions(recent30d.results);
  const result = new Map<string, StatScoreEntry>();

  for (const [symbol, mentionCount7d] of count7d) {
    const mentionCount30d = count30d.get(symbol) ?? mentionCount7d;
    const dailyAvg30 = mentionCount30d / 30;
    const dailyAvg7 = mentionCount7d / 7;
    const stdDev = Math.max(dailyAvg30 * 0.5, 0.5);
    const zScore =
      dailyAvg30 > 0 ? (dailyAvg7 - dailyAvg30) / stdDev : 0;

    result.set(symbol, {
      score: sigmoid(zScore) * 10,
      mentionCount7d,
      mentionCount30d,
    });
  }

  return result;
}
