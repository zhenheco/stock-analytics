// ============================================================
// Candidate filter: score + category thresholds
// ============================================================

export interface SignalResult {
  symbol: string;
  signal_key: string;
  raw_value: number;
  weighted_value: number;
  evidence: string | null;
}

export interface CandidateResult {
  symbol: string;
  totalScore: number;
  categories: Set<string>;
  signals: SignalResult[];
}

/** Map signal_key prefix to category */
function getCategory(signalKey: string): string {
  if (
    signalKey.startsWith('rsi') ||
    signalKey.startsWith('macd') ||
    signalKey.startsWith('ma_') ||
    signalKey.startsWith('kd') ||
    signalKey.startsWith('bb_')
  ) {
    return 'technical';
  }
  if (
    signalKey.startsWith('foreign') ||
    signalKey.startsWith('trust') ||
    signalKey.startsWith('dealer') ||
    signalKey.startsWith('chip') ||
    signalKey.startsWith('margin')
  ) {
    return 'chips';
  }
  if (signalKey.startsWith('social') || signalKey.startsWith('ptt')) {
    return 'social';
  }
  if (
    signalKey.startsWith('us_supplychain') ||
    signalKey.startsWith('industry') ||
    signalKey.startsWith('company') ||
    signalKey.startsWith('fed')
  ) {
    return 'news';
  }
  return 'unknown';
}

/**
 * Filter candidates based on:
 * - |totalScore| >= 2.5
 * - at least 2 different categories with non-zero signals
 */
export function filterCandidates(
  signalsBySymbol: Map<string, SignalResult[]>,
): CandidateResult[] {
  const results: CandidateResult[] = [];

  for (const [symbol, signals] of signalsBySymbol) {
    let totalScore = 0;
    const categories = new Set<string>();

    for (const sig of signals) {
      totalScore += sig.weighted_value;
      if (sig.raw_value !== 0) {
        categories.add(getCategory(sig.signal_key));
      }
    }

    // Remove 'unknown' from category count
    categories.delete('unknown');

    if (Math.abs(totalScore) >= 2.5 && categories.size >= 2) {
      results.push({ symbol, totalScore, categories, signals });
    }
  }

  // Sort by absolute score descending
  results.sort((a, b) => Math.abs(b.totalScore) - Math.abs(a.totalScore));
  return results;
}
