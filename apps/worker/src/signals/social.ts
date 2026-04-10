// ============================================================
// Social signal detectors (query raw_posts in D1)
// ============================================================

/**
 * Social heat spike: mentions in last 24h > 7-day average * 3.
 */
export async function detectSocialHeatSpike(
  db: D1Database,
  symbol: string,
): Promise<number> {
  const countQuery = `
    SELECT
      COALESCE(SUM(CASE WHEN scraped_at > datetime('now', '-24 hours') THEN 1 ELSE 0 END), 0) AS recent,
      COALESCE(SUM(CASE WHEN scraped_at > datetime('now', '-7 days') THEN 1 ELSE 0 END), 0) AS week
    FROM raw_posts
    WHERE mentioned_symbols LIKE ?
  `;
  const pattern = `%"${symbol}"%`;
  const row = await db.prepare(countQuery).bind(pattern).first<{ recent: number; week: number }>();
  if (!row) return 0;

  const dailyAvg7d = row.week / 7;
  return dailyAvg7d > 0 && row.recent > dailyAvg7d * 3 ? 1 : 0;
}

/**
 * Positive social sentiment: avg sentiment > 0.5 with at least 10 samples in 24h.
 */
export async function detectSocialSentimentPositive(
  db: D1Database,
  symbol: string,
): Promise<number> {
  const query = `
    SELECT AVG(sentiment) AS avg_sentiment, COUNT(*) AS cnt
    FROM raw_posts
    WHERE mentioned_symbols LIKE ?
      AND scraped_at > datetime('now', '-24 hours')
      AND sentiment IS NOT NULL
  `;
  const pattern = `%"${symbol}"%`;
  const row = await db.prepare(query).bind(pattern).first<{ avg_sentiment: number | null; cnt: number }>();
  if (!row || row.cnt < 10 || row.avg_sentiment === null) return 0;
  return row.avg_sentiment > 0.5 ? 1 : 0;
}

/**
 * Negative social sentiment: avg sentiment < -0.5 with at least 10 samples in 24h.
 */
export async function detectSocialSentimentNegative(
  db: D1Database,
  symbol: string,
): Promise<number> {
  const query = `
    SELECT AVG(sentiment) AS avg_sentiment, COUNT(*) AS cnt
    FROM raw_posts
    WHERE mentioned_symbols LIKE ?
      AND scraped_at > datetime('now', '-24 hours')
      AND sentiment IS NOT NULL
  `;
  const pattern = `%"${symbol}"%`;
  const row = await db.prepare(query).bind(pattern).first<{ avg_sentiment: number | null; cnt: number }>();
  if (!row || row.cnt < 10 || row.avg_sentiment === null) return 0;
  return row.avg_sentiment < -0.5 ? -1 : 0;
}

/**
 * PTT explicit buy keywords in titles (last 24h).
 * Keywords: 買進, 布局, 翻倍, 看多, 加碼
 */
export async function detectPttExplicitBuy(
  db: D1Database,
  symbol: string,
): Promise<number> {
  const query = `
    SELECT COUNT(*) AS cnt
    FROM raw_posts
    WHERE mentioned_symbols LIKE ?
      AND source = 'ptt'
      AND scraped_at > datetime('now', '-24 hours')
      AND (
        title LIKE '%買進%'
        OR title LIKE '%布局%'
        OR title LIKE '%翻倍%'
        OR title LIKE '%看多%'
        OR title LIKE '%加碼%'
      )
  `;
  const pattern = `%"${symbol}"%`;
  const row = await db.prepare(query).bind(pattern).first<{ cnt: number }>();
  if (!row) return 0;
  return row.cnt > 0 ? 1 : 0;
}

/**
 * Social contrarian warning: extremely positive sentiment (> 0.8)
 * combined with heat spike. Suggests excessive optimism.
 */
export async function detectSocialContrarianWarn(
  db: D1Database,
  symbol: string,
): Promise<number> {
  // Check heat spike first
  const heatSpike = await detectSocialHeatSpike(db, symbol);
  if (heatSpike !== 1) return 0;

  // Check if sentiment is extremely positive
  const query = `
    SELECT AVG(sentiment) AS avg_sentiment, COUNT(*) AS cnt
    FROM raw_posts
    WHERE mentioned_symbols LIKE ?
      AND scraped_at > datetime('now', '-24 hours')
      AND sentiment IS NOT NULL
  `;
  const pattern = `%"${symbol}"%`;
  const row = await db.prepare(query).bind(pattern).first<{ avg_sentiment: number | null; cnt: number }>();
  if (!row || row.cnt < 5 || row.avg_sentiment === null) return 0;
  return row.avg_sentiment > 0.8 ? -1 : 0;
}
