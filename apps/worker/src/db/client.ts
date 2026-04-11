import type { NormalizedPost, NormalizedNews, NormalizedPriceRow } from '../ingest/types';
import type { UniverseRow } from '../ingest/twse-universe';

/**
 * Bulk-insert raw posts into raw_posts table.
 * Uses INSERT OR IGNORE to skip duplicates on (source, url).
 * Returns the number of actually inserted rows.
 */
export async function insertRawPosts(db: D1Database, posts: NormalizedPost[]): Promise<number> {
  if (posts.length === 0) return 0;

  const stmts = posts.map((p) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO raw_posts (source, url, title, content, mentioned_symbols, posted_at, sentiment)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        p.source,
        p.url,
        p.title,
        p.content,
        JSON.stringify(p.mentioned_symbols),
        p.posted_at,
        p.sentiment,
      ),
  );

  const changes: number[] = [];
  for (let i = 0; i < stmts.length; i += 100) {
    const results = await db.batch(stmts.slice(i, i + 100));
    for (const r of results) changes.push(r.meta.changes ?? 0);
  }

  return changes.reduce((sum, c) => sum + c, 0);
}

/**
 * Bulk-insert raw news into raw_news table.
 * Uses INSERT OR IGNORE to skip duplicates on (source, url).
 * Returns the number of actually inserted rows.
 */
export async function insertRawNews(db: D1Database, news: NormalizedNews[]): Promise<number> {
  if (news.length === 0) return 0;

  const stmts = news.map((n) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO raw_news (source, url, title, summary, related_tw_symbols, published_at, sentiment)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        n.source,
        n.url,
        n.title,
        n.summary,
        JSON.stringify(n.related_tw_symbols),
        n.published_at,
        n.sentiment,
      ),
  );

  const changes: number[] = [];
  for (let i = 0; i < stmts.length; i += 100) {
    const results = await db.batch(stmts.slice(i, i + 100));
    for (const r of results) changes.push(r.meta.changes ?? 0);
  }

  return changes.reduce((sum, c) => sum + c, 0);
}

/**
 * Bulk-insert/upsert price rows into price_daily table.
 * Uses INSERT ... ON CONFLICT(symbol, date) DO UPDATE to upsert.
 * Returns the number of inserted/updated rows.
 */
export async function insertPriceRows(
  db: D1Database,
  rows: NormalizedPriceRow[],
): Promise<number> {
  if (rows.length === 0) return 0;

  const stmts = rows.map((r) =>
    db
      .prepare(
        `INSERT INTO price_daily (symbol, date, open, high, low, close, volume, foreign_buy, trust_buy, dealer_buy, margin_balance, short_balance)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(symbol, date) DO UPDATE SET
           open = excluded.open,
           high = excluded.high,
           low = excluded.low,
           close = excluded.close,
           volume = excluded.volume,
           foreign_buy = excluded.foreign_buy,
           trust_buy = excluded.trust_buy,
           dealer_buy = excluded.dealer_buy,
           margin_balance = excluded.margin_balance,
           short_balance = excluded.short_balance`,
      )
      .bind(
        r.symbol,
        r.date,
        r.open,
        r.high,
        r.low,
        r.close,
        r.volume,
        r.foreign_buy,
        r.trust_buy,
        r.dealer_buy,
        r.margin_balance,
        r.short_balance,
      ),
  );

  const changes: number[] = [];
  for (let i = 0; i < stmts.length; i += 100) {
    const results = await db.batch(stmts.slice(i, i + 100));
    for (const r of results) changes.push(r.meta.changes ?? 0);
  }

  return changes.reduce((sum, c) => sum + c, 0);
}

/**
 * Upsert universe rows into D1. Uses batched statements (100 per batch, D1 limit).
 * Returns the total number of rows processed.
 */
export async function upsertUniverse(db: D1Database, rows: UniverseRow[]): Promise<number> {
  if (rows.length === 0) return 0;

  const stmts: D1PreparedStatement[] = rows.map((r) =>
    db
      .prepare(
        `INSERT INTO universe (symbol, name, market, industry, sub_industry, is_active, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP)
         ON CONFLICT(symbol) DO UPDATE SET
           name = excluded.name,
           market = excluded.market,
           industry = excluded.industry,
           sub_industry = excluded.sub_industry,
           is_active = 1,
           updated_at = CURRENT_TIMESTAMP`,
      )
      .bind(r.symbol, r.name, r.market, r.industry, r.sub_industry),
  );

  for (let i = 0; i < stmts.length; i += 100) {
    await db.batch(stmts.slice(i, i + 100));
  }

  return rows.length;
}
