import type { Env } from '../env';
import { structureStockProfile, STOCK_PROFILE_PROMPT_VERSION } from './stock-profile-structurer';

export interface BackfillOptions {
  limit: number;
}

export interface BackfillResult {
  processed: number;
  errors: number;
  remaining: number;
}

interface UniverseTodoRow {
  symbol: string;
  name: string;
  industry: string | null;
}

/**
 * Run one batch of stock profile structuring.
 *
 * Finds universe rows that don't yet have a stock_profile entry, picks up to
 * `limit` of them, calls the LLM structurer for each, and writes results.
 * Errors on individual stocks are counted but do not abort the batch.
 * Returns counts so the caller (HTTP loop) knows how much is left.
 */
export async function runStockProfileBackfillBatch(
  env: Env,
  opts: BackfillOptions,
): Promise<BackfillResult> {
  const pending = await env.DB
    .prepare(
      `SELECT u.symbol, u.name, u.industry
       FROM universe u
       LEFT JOIN stock_profile p ON p.symbol = u.symbol
       -- Task 0 prerequisite note: retry_count filter is deferred until migration
       -- 0007 adds stock_profile.retry_count; current 0001-0006 test schema does
       -- not have that column, and this query is exercised by existing tests.
       WHERE p.symbol IS NULL
       ORDER BY u.symbol
       LIMIT ?`,
    )
    .bind(opts.limit)
    .all<UniverseTodoRow>();

  let processed = 0;
  let errors = 0;

  for (const row of pending.results) {
    try {
      const structured = await structureStockProfile(env, {
        symbol: row.symbol,
        name: row.name,
        industry: row.industry,
      });
      await env.DB
        .prepare(
          `INSERT INTO stock_profile (symbol, key_products, sensitive_factors, profile_source, last_llm_version, updated_at)
           VALUES (?, ?, ?, 'llm_structured', ?, CURRENT_TIMESTAMP)
           ON CONFLICT(symbol) DO UPDATE SET
             key_products = excluded.key_products,
             sensitive_factors = excluded.sensitive_factors,
             profile_source = excluded.profile_source,
             last_llm_version = excluded.last_llm_version,
             updated_at = CURRENT_TIMESTAMP`,
        )
        .bind(
          row.symbol,
          JSON.stringify(structured.key_products),
          JSON.stringify(structured.sensitive_factors),
          STOCK_PROFILE_PROMPT_VERSION,
        )
        .run();
      processed += 1;
    } catch (err) {
      errors += 1;
      console.error(`stock_profile backfill failed for ${row.symbol}:`, (err as Error).message);
    }
  }

  const remainingRow = await env.DB
    .prepare(
      `SELECT COUNT(*) as cnt
       FROM universe u
       LEFT JOIN stock_profile p ON p.symbol = u.symbol
       WHERE p.symbol IS NULL`,
    )
    .first<{ cnt: number }>();

  return {
    processed,
    errors,
    remaining: remainingRow?.cnt ?? 0,
  };
}
