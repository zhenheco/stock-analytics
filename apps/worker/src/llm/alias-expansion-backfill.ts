import type { Env } from '../env';
import { expandAliases } from './alias-expander';

interface PendingAliasExpansionRow {
  symbol: string;
  name: string;
  industry: string | null;
}

export async function runAliasExpansionBatch(
  env: Env,
  opts: { limit?: number },
): Promise<{ processed: number; aliasesInserted: number; skipped: number; errors: number }> {
  const limit = opts.limit ?? 20;
  const pending = await env.DB
    .prepare(
      `SELECT u.symbol, u.name, u.industry
       FROM universe u
       LEFT JOIN stock_aliases a
         ON a.symbol = u.symbol
        AND a.alias_type = 'en'
       LEFT JOIN stock_profile p
         ON p.symbol = u.symbol
       WHERE u.is_active = 1
         AND a.symbol IS NULL
         AND (p.profile_source IS NULL OR p.profile_source != 'etf_skip')
       ORDER BY u.symbol
       LIMIT ?`,
    )
    .bind(limit)
    .all<PendingAliasExpansionRow>();

  let processed = 0;
  let aliasesInserted = 0;
  let skipped = 0;
  let errors = 0;

  for (const row of pending.results) {
    try {
      const expanded = await expandAliases(env, row);
      processed += 1;

      const aliases = [
        expanded.english_name
          ? {
              alias: expanded.english_name.trim(),
              alias_type: 'en',
              confidence: 0.9,
            }
          : null,
        ...expanded.abbreviations.map((alias) => ({
          alias: alias.trim(),
          alias_type: 'short',
          confidence: 0.8,
        })),
        ...expanded.product_aliases.map((alias) => ({
          alias: alias.trim(),
          alias_type: 'product',
          confidence: 0.7,
        })),
      ]
        .filter(
          (
            item,
          ): item is {
            alias: string;
            alias_type: 'en' | 'short' | 'product';
            confidence: number;
          } => Boolean(item && item.alias.length > 0),
        )
        .filter(
          (item, index, list) =>
            list.findIndex((candidate) => candidate.alias === item.alias) === index,
        );

      if (aliases.length === 0) {
        skipped += 1;
        continue;
      }

      const results = await env.DB.batch(
        aliases.map((item) =>
          env.DB
            .prepare(
              `INSERT OR IGNORE INTO stock_aliases (alias, symbol, alias_type, confidence)
               VALUES (?, ?, ?, ?)`,
            )
            .bind(item.alias, row.symbol, item.alias_type, item.confidence),
        ),
      );

      aliasesInserted += results.reduce((sum, result) => sum + (result.meta.changes ?? 0), 0);
    } catch (err) {
      errors += 1;
      console.error(`alias expansion backfill failed for ${row.symbol}:`, (err as Error).message);
    }
  }

  return { processed, aliasesInserted, skipped, errors };
}
