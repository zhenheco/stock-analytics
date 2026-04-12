export interface SeedResult {
  inserted: number;
  skipped: number;
}

interface ProfileRow {
  symbol: string;
  sensitive_factors: string | null;
}

export async function seedFactorMappingFromProfiles(
  db: D1Database,
): Promise<SeedResult> {
  const profiles = await db
    .prepare(
      `SELECT sp.symbol, sp.sensitive_factors
         FROM stock_profile sp
         JOIN universe u ON u.symbol = sp.symbol
        WHERE u.is_active = 1
          AND sp.sensitive_factors IS NOT NULL
          AND sp.sensitive_factors != '[]'`,
    )
    .all<ProfileRow>();

  let inserted = 0;
  let skipped = 0;

  for (const row of profiles.results) {
    let factors: string[];

    try {
      factors = JSON.parse(row.sensitive_factors ?? 'null') as string[];
    } catch {
      skipped += 1;
      continue;
    }

    if (!Array.isArray(factors) || factors.length === 0) {
      skipped += 1;
      continue;
    }

    for (const factor of factors) {
      if (typeof factor !== 'string' || factor.length === 0) {
        continue;
      }

      const result = await db
        .prepare(
          `INSERT OR IGNORE INTO sensitive_factor_mapping (
             factor_key,
             symbol,
             direction,
             order_of_effect,
             confidence,
             source
           ) VALUES (?, ?, 'positive', 1, 0.7, 'llm_seed')`,
        )
        .bind(factor, row.symbol)
        .run();

      inserted += result.meta.changes ?? 0;
    }
  }

  return { inserted, skipped };
}
