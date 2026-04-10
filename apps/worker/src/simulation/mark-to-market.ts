import type { PositionRow } from './positions';
import { generateLearningCase } from './learning';
import { takeSnapshot } from './snapshot';

const TIMEOUT_DAYS = 28;

/**
 * Close a position: write exit data, update recommendation outcome.
 */
export async function closePosition(
  db: D1Database,
  position: PositionRow,
  exitPrice: number,
  exitReason: 'take_profit' | 'stop_loss' | 'timeout' | 'manual',
): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const pnl = (exitPrice - position.entry_price) * position.shares;
  const pnlPct = (exitPrice - position.entry_price) / position.entry_price;

  // Map exit reason to outcome label
  const outcomeMap: Record<string, string> = {
    take_profit: 'win',
    stop_loss: 'loss',
    timeout: 'timeout',
    manual: 'manual_close',
  };
  const outcome = outcomeMap[exitReason] ?? exitReason;

  await db.batch([
    db
      .prepare(
        `UPDATE positions
         SET exit_date = ?, exit_price = ?, exit_reason = ?, pnl = ?, pnl_pct = ?
         WHERE id = ?`,
      )
      .bind(today, exitPrice, exitReason, pnl, pnlPct, position.id),
    db
      .prepare(
        `UPDATE recommendations
         SET outcome = ?, outcome_pnl_pct = ?
         WHERE id = ?`,
      )
      .bind(outcome, pnlPct, position.recommendation_id),
  ]);

  await generateLearningCase(db, position.recommendation_id, outcome, pnlPct);
}

/**
 * Run daily mark-to-market: check TP/SL/timeout for all open positions, then snapshot.
 */
export async function runMarkToMarket(db: D1Database): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);

  // Get all open positions
  const openPositions = await db
    .prepare(`SELECT * FROM positions WHERE exit_date IS NULL`)
    .all<PositionRow>();

  for (const pos of openPositions.results) {
    // Get latest close price
    const priceRow = await db
      .prepare(
        `SELECT close FROM price_daily WHERE symbol = ? ORDER BY date DESC LIMIT 1`,
      )
      .bind(pos.symbol)
      .first<{ close: number | null }>();

    if (!priceRow?.close) continue; // No price data, skip

    const latestClose = priceRow.close;

    // Get recommendation for TP/SL
    const rec = await db
      .prepare(`SELECT take_profit, stop_loss FROM recommendations WHERE id = ?`)
      .bind(pos.recommendation_id)
      .first<{ take_profit: number | null; stop_loss: number | null }>();

    if (!rec) continue;

    // Check close conditions
    if (rec.take_profit != null && latestClose >= rec.take_profit) {
      await closePosition(db, pos, latestClose, 'take_profit');
    } else if (rec.stop_loss != null && latestClose <= rec.stop_loss) {
      await closePosition(db, pos, latestClose, 'stop_loss');
    } else {
      // Check timeout: entry_date + 28 days <= today
      const entryDate = new Date(pos.entry_date);
      const timeoutDate = new Date(entryDate.getTime() + TIMEOUT_DAYS * 24 * 60 * 60 * 1000);
      const todayDate = new Date(today);
      if (todayDate >= timeoutDate) {
        await closePosition(db, pos, latestClose, 'timeout');
      }
    }
  }

  // Take snapshots for both portfolios
  await takeSnapshot(db, 'auto');
  await takeSnapshot(db, 'manual');
}

export { TIMEOUT_DAYS };
