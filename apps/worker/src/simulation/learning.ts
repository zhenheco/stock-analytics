/**
 * Generate a learning case when a position is closed.
 * Captures signals, prediction, actual outcome for future LLM weight tuning.
 */
export async function generateLearningCase(
  db: D1Database,
  recommendationId: number,
  outcome: string,
  pnlPct: number,
): Promise<void> {
  // Get the recommendation
  const rec = await db
    .prepare(
      `SELECT symbol, action, star_rating, reasoning, created_at, session
       FROM recommendations WHERE id = ?`,
    )
    .bind(recommendationId)
    .first<{
      symbol: string;
      action: string;
      star_rating: number;
      reasoning: string | null;
      created_at: string;
      session: string;
    }>();

  if (!rec) return;

  // Get signals for this symbol from the same session
  const signals = await db
    .prepare(
      `SELECT signal_key, raw_value, weighted_value, evidence
       FROM signals
       WHERE symbol = ? AND session = ?`,
    )
    .bind(rec.symbol, rec.session)
    .all<{
      signal_key: string;
      raw_value: number;
      weighted_value: number;
      evidence: string | null;
    }>();

  const signalSnapshot = JSON.stringify(signals.results);
  const predicted = `${rec.action} ★${rec.star_rating}: ${rec.reasoning ?? 'no reasoning'}`;

  const pnlPctFormatted = (pnlPct * 100).toFixed(1);
  const lesson = `Predicted ${rec.action} ★${rec.star_rating}, actual ${outcome} (${pnlPct >= 0 ? '+' : ''}${pnlPctFormatted}%).`;

  await db
    .prepare(
      `INSERT INTO llm_learning_cases (recommendation_id, signal_snapshot, predicted, actual_outcome, pnl_pct, lesson)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(recommendationId, signalSnapshot, predicted, outcome, pnlPct, lesson)
    .run();
}
