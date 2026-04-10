const INITIAL_CAPITAL = 1_000_000;
const POSITION_SIZE = 100_000;

export interface PositionRow {
  id: number;
  portfolio: string;
  recommendation_id: number;
  symbol: string;
  entry_date: string;
  entry_price: number;
  shares: number;
  exit_date: string | null;
  exit_price: number | null;
  exit_reason: string | null;
  pnl: number | null;
  pnl_pct: number | null;
}

interface RecommendationRow {
  id: number;
  symbol: string;
  action: string;
  entry_low: number | null;
  entry_high: number | null;
  take_profit: number | null;
  stop_loss: number | null;
  created_at: string;
}

/**
 * Get current cash for a portfolio.
 * Cash = INITIAL_CAPITAL - sum(entry cost of all positions) + sum(exit proceeds of closed positions)
 */
async function getPortfolioCash(db: D1Database, portfolio: string): Promise<number> {
  const result = await db
    .prepare(
      `SELECT
        COALESCE(SUM(entry_price * shares), 0) AS total_entry_cost,
        COALESCE(SUM(CASE WHEN exit_price IS NOT NULL THEN exit_price * shares ELSE 0 END), 0) AS total_exit_proceeds
      FROM positions
      WHERE portfolio = ?`,
    )
    .bind(portfolio)
    .first<{ total_entry_cost: number; total_exit_proceeds: number }>();

  if (!result) return INITIAL_CAPITAL;
  return INITIAL_CAPITAL - result.total_entry_cost + result.total_exit_proceeds;
}

/**
 * Open auto positions for today's recommendations.
 * Only opens for recommendations with action='buy' that don't already have an auto position.
 */
export async function openAutoPositions(db: D1Database): Promise<number> {
  const today = new Date().toISOString().slice(0, 10);

  // Get today's buy recommendations without auto positions
  const recs = await db
    .prepare(
      `SELECT r.id, r.symbol, r.action, r.entry_low, r.entry_high, r.take_profit, r.stop_loss, r.created_at
       FROM recommendations r
       WHERE date(r.created_at) = ?
         AND r.action = 'buy'
         AND NOT EXISTS (
           SELECT 1 FROM positions p
           WHERE p.recommendation_id = r.id AND p.portfolio = 'auto'
         )`,
    )
    .bind(today)
    .all<RecommendationRow>();

  if (recs.results.length === 0) return 0;

  let cash = await getPortfolioCash(db, 'auto');
  let opened = 0;

  for (const rec of recs.results) {
    const entryPrice = rec.entry_low;
    if (entryPrice == null || entryPrice <= 0) continue;

    const shares = Math.floor(POSITION_SIZE / entryPrice);
    if (shares <= 0) continue;

    const cost = shares * entryPrice;
    if (cash < cost) continue;

    await db
      .prepare(
        `INSERT INTO positions (portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
         VALUES ('auto', ?, ?, ?, ?, ?)`,
      )
      .bind(rec.id, rec.symbol, today, entryPrice, shares)
      .run();

    cash -= cost;
    opened++;
  }

  return opened;
}

/**
 * Open a manual position for a specific recommendation.
 * Called when user clicks the Discord button.
 */
export async function openManualPosition(db: D1Database, recommendationId: number): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);

  // Check recommendation exists and is a buy
  const rec = await db
    .prepare(`SELECT id, symbol, entry_low FROM recommendations WHERE id = ? AND action = 'buy'`)
    .bind(recommendationId)
    .first<{ id: number; symbol: string; entry_low: number | null }>();

  if (!rec) throw new Error(`Recommendation ${recommendationId} not found or not a buy`);

  // Check no existing manual position
  const existing = await db
    .prepare(`SELECT id FROM positions WHERE recommendation_id = ? AND portfolio = 'manual'`)
    .bind(recommendationId)
    .first<{ id: number }>();

  if (existing) throw new Error(`Manual position already exists for recommendation ${recommendationId}`);

  const entryPrice = rec.entry_low;
  if (entryPrice == null || entryPrice <= 0) {
    throw new Error(`Invalid entry_low for recommendation ${recommendationId}`);
  }

  const cash = await getPortfolioCash(db, 'manual');
  const shares = Math.floor(POSITION_SIZE / entryPrice);
  if (shares <= 0) throw new Error('Position size too small');

  const cost = shares * entryPrice;
  if (cash < cost) throw new Error('Insufficient cash in manual portfolio');

  await db
    .prepare(
      `INSERT INTO positions (portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
       VALUES ('manual', ?, ?, ?, ?, ?)`,
    )
    .bind(recommendationId, rec.symbol, today, entryPrice, shares)
    .run();
}

export { INITIAL_CAPITAL, POSITION_SIZE, getPortfolioCash };
