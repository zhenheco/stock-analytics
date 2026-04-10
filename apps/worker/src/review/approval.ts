interface PendingProposal {
  id: number;
  signal_key: string;
  proposed_weight: number;
}

/**
 * Approve all pending weight proposals:
 * - Update signal_weights with proposed_weight
 * - Mark proposals as 'approved'
 * Returns count of approved proposals.
 */
export async function approveWeightProposals(db: D1Database): Promise<number> {
  const pending = await db
    .prepare(
      `SELECT id, signal_key, proposed_weight FROM weight_proposals WHERE status = 'pending'`,
    )
    .all<PendingProposal>();

  if (pending.results.length === 0) return 0;

  const stmts: D1PreparedStatement[] = [];

  for (const p of pending.results) {
    // Update signal_weights
    stmts.push(
      db
        .prepare(
          `UPDATE signal_weights
           SET weight = ?, last_updated = datetime('now'), last_reviewed_at = datetime('now')
           WHERE signal_key = ?`,
        )
        .bind(p.proposed_weight, p.signal_key),
    );

    // Mark proposal as approved
    stmts.push(
      db
        .prepare(
          `UPDATE weight_proposals
           SET status = 'approved', reviewed_at = datetime('now')
           WHERE id = ?`,
        )
        .bind(p.id),
    );
  }

  await db.batch(stmts);
  return pending.results.length;
}

/**
 * Reject all pending weight proposals:
 * - Mark proposals as 'rejected'
 * - Do NOT update signal_weights
 * Returns count of rejected proposals.
 */
export async function rejectWeightProposals(db: D1Database): Promise<number> {
  const pending = await db
    .prepare(
      `SELECT id FROM weight_proposals WHERE status = 'pending'`,
    )
    .all<{ id: number }>();

  if (pending.results.length === 0) return 0;

  const stmts = pending.results.map((p) =>
    db
      .prepare(
        `UPDATE weight_proposals
         SET status = 'rejected', reviewed_at = datetime('now')
         WHERE id = ?`,
      )
      .bind(p.id),
  );

  await db.batch(stmts);
  return pending.results.length;
}
