const INITIAL_CAPITAL = 1_000_000;

/**
 * Take a portfolio snapshot: calculate cash, holdings value, total value, daily PnL.
 */
export async function takeSnapshot(db: D1Database, portfolio: string): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);

  // Calculate cash: initial - total entry costs + total exit proceeds
  const cashResult = await db
    .prepare(
      `SELECT
        COALESCE(SUM(entry_price * shares), 0) AS total_entry_cost,
        COALESCE(SUM(CASE WHEN exit_price IS NOT NULL THEN exit_price * shares ELSE 0 END), 0) AS total_exit_proceeds
      FROM positions
      WHERE portfolio = ?`,
    )
    .bind(portfolio)
    .first<{ total_entry_cost: number; total_exit_proceeds: number }>();

  const totalEntryCost = cashResult?.total_entry_cost ?? 0;
  const totalExitProceeds = cashResult?.total_exit_proceeds ?? 0;
  const cash = INITIAL_CAPITAL - totalEntryCost + totalExitProceeds;

  // Get all open positions and their latest prices
  const openPositions = await db
    .prepare(
      `SELECT p.symbol, p.shares
       FROM positions p
       WHERE p.portfolio = ? AND p.exit_date IS NULL`,
    )
    .bind(portfolio)
    .all<{ symbol: string; shares: number }>();

  let holdingsValue = 0;

  for (const pos of openPositions.results) {
    const priceRow = await db
      .prepare(`SELECT close FROM price_daily WHERE symbol = ? ORDER BY date DESC LIMIT 1`)
      .bind(pos.symbol)
      .first<{ close: number | null }>();

    if (priceRow?.close) {
      holdingsValue += pos.shares * priceRow.close;
    }
  }

  const totalValue = cash + holdingsValue;

  // Get yesterday's snapshot for daily PnL
  const yesterday = await db
    .prepare(
      `SELECT total_value FROM portfolio_snapshot
       WHERE portfolio = ? AND date < ?
       ORDER BY date DESC LIMIT 1`,
    )
    .bind(portfolio, today)
    .first<{ total_value: number }>();

  const prevTotal = yesterday?.total_value ?? INITIAL_CAPITAL;
  const dailyPnl = totalValue - prevTotal;
  const cumulativePnlPct = (totalValue - INITIAL_CAPITAL) / INITIAL_CAPITAL;

  await db
    .prepare(
      `INSERT OR REPLACE INTO portfolio_snapshot (date, portfolio, cash, holdings_value, total_value, daily_pnl, cumulative_pnl_pct)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(today, portfolio, cash, holdingsValue, totalValue, dailyPnl, cumulativePnlPct)
    .run();
}
