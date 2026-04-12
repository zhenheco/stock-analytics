import type { ScoredCandidate } from './combiner';

export interface PolicyConfig {
  maxSlots: number;
  pinnedReserveMax: number;
  dailyMaxNew: number;
  perThemeMax: number;
  staleDaysThreshold: number;
  staleDaysToDropInDays: number;
  minConfidenceToKeep: number;
}

export interface WatchlistEntry {
  symbol: string;
  isPinned: number;
  confidence: number;
  lastEvidenceAt: string | null;
  themeTag: string | null;
}

export interface ReplacementResult {
  addList: ScoredCandidate[];
  removeList: WatchlistEntry[];
}

export function applyReplacementPolicy(
  watchlist: WatchlistEntry[],
  candidates: ScoredCandidate[],
  policy: PolicyConfig,
): ReplacementResult {
  const now = Date.now();
  const watchlistSymbols = new Set(watchlist.map((entry) => entry.symbol));

  const removeList = watchlist.filter((entry) => {
    if (entry.isPinned) {
      return false;
    }

    const lastEvidenceMs = entry.lastEvidenceAt
      ? Date.parse(entry.lastEvidenceAt)
      : 0;
    const daysSinceEvidence = (now - lastEvidenceMs) / (24 * 3600_000);

    return (
      daysSinceEvidence > policy.staleDaysToDropInDays ||
      entry.confidence < policy.minConfidenceToKeep
    );
  });

  const currentSize = watchlist.length - removeList.length;
  const availableSlots = Math.max(0, policy.maxSlots - currentSize);
  const maxToAdd = Math.min(policy.dailyMaxNew, availableSlots);

  const addList = candidates
    .filter((candidate) => !watchlistSymbols.has(candidate.symbol))
    .slice(0, maxToAdd);

  return { addList, removeList };
}

export async function loadPolicyConfig(db: D1Database): Promise<PolicyConfig> {
  const rows = await db
    .prepare('SELECT key, value FROM replacement_policy')
    .all<{ key: string; value: string }>();
  const values = new Map(rows.results.map((row) => [row.key, row.value]));

  return {
    maxSlots: Number(values.get('max_slots') ?? '100'),
    pinnedReserveMax: Number(values.get('pinned_reserve_max') ?? '30'),
    dailyMaxNew: Number(values.get('daily_max_new') ?? '10'),
    perThemeMax: Number(values.get('per_theme_max') ?? '15'),
    staleDaysThreshold: Number(values.get('stale_days_threshold') ?? '14'),
    staleDaysToDropInDays: Number(values.get('stale_days_to_drop') ?? '30'),
    minConfidenceToKeep: Number(values.get('min_confidence_to_keep') ?? '0.3'),
  };
}
