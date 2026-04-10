export interface WeightProposal {
  signal_key: string;
  current_weight: number;
  proposed_weight: number;
  hits: number;
  misses: number;
  reason: string;
}

/**
 * Bayesian-inspired weight update for a signal.
 *
 * prior = currentWeight
 * hit_rate = hits / (hits + misses)
 * adjustment = (hit_rate - 0.5) * 0.2   (conservative step to avoid overfitting)
 * new_weight = currentWeight + adjustment * |currentWeight| (or 1 if currentWeight is 0)
 * Clamped to [lowerBound, upperBound], rounded to 2 decimals.
 */
export function bayesianUpdate(
  currentWeight: number,
  hits: number,
  misses: number,
  lowerBound: number,
  upperBound: number,
): number {
  const total = hits + misses;
  if (total === 0) return currentWeight;

  const hitRate = hits / total;
  const adjustment = (hitRate - 0.5) * 0.2;
  const base = Math.abs(currentWeight) || 1;
  const proposed = currentWeight + adjustment * base;
  const clamped = Math.max(lowerBound, Math.min(upperBound, proposed));
  return Math.round(clamped * 100) / 100;
}
