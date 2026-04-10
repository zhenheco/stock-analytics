// ============================================================
// News signal detectors (query raw_news + price_daily in D1)
// ============================================================

/**
 * US supply chain positive: related US stock up >3%.
 * tickerMap maps TW symbol → related US symbols (e.g. '2330' → ['TSM','NVDA']).
 * We check if any related US symbol's latest price shows >3% gain from previous close.
 */
export async function detectUsSupplychainPositive(
  db: D1Database,
  symbol: string,
  tickerMap: Record<string, string[]>,
): Promise<number> {
  const usSymbols = tickerMap[symbol];
  if (!usSymbols || usSymbols.length === 0) return 0;

  for (const usSym of usSymbols) {
    const rows = await db
      .prepare(
        `SELECT close FROM price_daily WHERE symbol = ? ORDER BY date DESC LIMIT 2`,
      )
      .bind(usSym)
      .all<{ close: number | null }>();

    if (rows.results.length < 2) continue;
    const latest = rows.results[0]?.close;
    const prev = rows.results[1]?.close;
    if (latest === null || latest === undefined || prev === null || prev === undefined || prev === 0)
      continue;

    const change = (latest - prev) / prev;
    if (change > 0.03) return 1;
  }
  return 0;
}

/**
 * US supply chain negative: related US stock down >3%.
 */
export async function detectUsSupplychainNegative(
  db: D1Database,
  symbol: string,
  tickerMap: Record<string, string[]>,
): Promise<number> {
  const usSymbols = tickerMap[symbol];
  if (!usSymbols || usSymbols.length === 0) return 0;

  for (const usSym of usSymbols) {
    const rows = await db
      .prepare(
        `SELECT close FROM price_daily WHERE symbol = ? ORDER BY date DESC LIMIT 2`,
      )
      .bind(usSym)
      .all<{ close: number | null }>();

    if (rows.results.length < 2) continue;
    const latest = rows.results[0]?.close;
    const prev = rows.results[1]?.close;
    if (latest === null || latest === undefined || prev === null || prev === undefined || prev === 0)
      continue;

    const change = (latest - prev) / prev;
    if (change < -0.03) return -1;
  }
  return 0;
}

/**
 * Industry news positive: news mentioning this symbol with sentiment > 0.5 in last 24h.
 */
export async function detectIndustryNewsPositive(
  db: D1Database,
  symbol: string,
): Promise<number> {
  const query = `
    SELECT AVG(sentiment) AS avg_sentiment, COUNT(*) AS cnt
    FROM raw_news
    WHERE related_tw_symbols LIKE ?
      AND scraped_at > datetime('now', '-24 hours')
      AND sentiment IS NOT NULL
  `;
  const pattern = `%"${symbol}"%`;
  const row = await db.prepare(query).bind(pattern).first<{ avg_sentiment: number | null; cnt: number }>();
  if (!row || row.cnt === 0 || row.avg_sentiment === null) return 0;
  return row.avg_sentiment > 0.5 ? 1 : 0;
}

/**
 * Company-specific news: symbol appears in news AND sentiment is strong (|sentiment| > 0.6).
 */
export async function detectCompanySpecificNews(
  db: D1Database,
  symbol: string,
): Promise<number> {
  const query = `
    SELECT sentiment
    FROM raw_news
    WHERE related_tw_symbols LIKE ?
      AND scraped_at > datetime('now', '-24 hours')
      AND sentiment IS NOT NULL
    ORDER BY scraped_at DESC
    LIMIT 1
  `;
  const pattern = `%"${symbol}"%`;
  const row = await db.prepare(query).bind(pattern).first<{ sentiment: number }>();
  if (!row) return 0;

  if (row.sentiment > 0.6) return 1;
  if (row.sentiment < -0.6) return -1;
  return 0;
}

/**
 * Fed hawkish signal: news about Fed/FOMC with negative sentiment in last 48h.
 */
export async function detectFedHawkish(db: D1Database): Promise<number> {
  const query = `
    SELECT AVG(sentiment) AS avg_sentiment, COUNT(*) AS cnt
    FROM raw_news
    WHERE scraped_at > datetime('now', '-48 hours')
      AND sentiment IS NOT NULL
      AND (
        title LIKE '%Fed%'
        OR title LIKE '%FOMC%'
        OR title LIKE '%聯準會%'
        OR title LIKE '%升息%'
        OR title LIKE '%鷹派%'
      )
  `;
  const row = await db.prepare(query).first<{ avg_sentiment: number | null; cnt: number }>();
  if (!row || row.cnt === 0 || row.avg_sentiment === null) return 0;
  return row.avg_sentiment < -0.3 ? -1 : 0;
}
