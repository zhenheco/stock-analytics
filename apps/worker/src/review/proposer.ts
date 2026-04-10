import { bayesianUpdate } from './bayesian';
import type { WeightProposal } from './bayesian';
import { analyzeWeeklyPerformance } from './analyzer';

interface SignalWeightRow {
  signal_key: string;
  weight: number;
  lower_bound: number;
  upper_bound: number;
}

const MIN_DIFF = 0.01;

/**
 * Generate weight proposals by analyzing last week's closed positions
 * and applying Bayesian updates to signal weights.
 *
 * Only creates proposals for signals whose weight actually changes (diff > 0.01).
 * Writes proposals to weight_proposals table.
 */
export async function generateProposals(
  db: D1Database,
): Promise<WeightProposal[]> {
  const performance = await analyzeWeeklyPerformance(db);

  const weights = await db
    .prepare('SELECT signal_key, weight, lower_bound, upper_bound FROM signal_weights')
    .all<SignalWeightRow>();

  const proposals: WeightProposal[] = [];

  for (const sw of weights.results) {
    const perf = performance.get(sw.signal_key);
    if (!perf) continue;

    const proposed = bayesianUpdate(
      sw.weight,
      perf.hits,
      perf.misses,
      sw.lower_bound,
      sw.upper_bound,
    );

    if (Math.abs(proposed - sw.weight) < MIN_DIFF) continue;

    const direction = proposed > sw.weight ? 'increase' : 'decrease';
    const hitRate = perf.hits / (perf.hits + perf.misses);

    proposals.push({
      signal_key: sw.signal_key,
      current_weight: sw.weight,
      proposed_weight: proposed,
      hits: perf.hits,
      misses: perf.misses,
      reason: `${direction}: hit rate ${(hitRate * 100).toFixed(0)}% (${perf.hits}/${perf.hits + perf.misses})`,
    });
  }

  // Write proposals to DB
  if (proposals.length > 0) {
    const stmts = proposals.map((p) =>
      db
        .prepare(
          `INSERT INTO weight_proposals (signal_key, current_weight, proposed_weight, reason, status)
           VALUES (?, ?, ?, ?, 'pending')`,
        )
        .bind(p.signal_key, p.current_weight, p.proposed_weight, p.reason),
    );
    await db.batch(stmts);
  }

  return proposals;
}
