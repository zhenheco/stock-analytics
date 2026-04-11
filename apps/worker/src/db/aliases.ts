/**
 * Seed stock_aliases from universe names using INSERT OR IGNORE.
 * Idempotent: second run inserts 0 rows. Manual aliases (e.g. TSMC/Getac)
 * are preserved because the PK is (alias, symbol).
 *
 * Returns the number of rows inserted by this call.
 */
export async function seedAliasesFromUniverse(db: D1Database): Promise<number> {
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO stock_aliases (alias, symbol, alias_type, confidence)
       SELECT name, symbol, 'name', 1.0
       FROM universe
       WHERE is_active = 1 AND name IS NOT NULL AND name != ''`,
    )
    .run();
  return result.meta.changes ?? 0;
}
