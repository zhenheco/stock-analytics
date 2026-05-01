import type { RuleScoreEntry } from './rule-scorer';
import type { StatScoreEntry } from './stat-scorer';
import type { LlmScoreEntry } from './llm-scorer';
import type {
  LiquidityScoreEntry,
  TechScoreEntry,
} from './tech-liquidity-scorer';

export interface ScoredCandidate {
  symbol: string;
  totalScore: number;
  ruleScore: number;
  statScore: number;
  llmScore: number;
  technicalScore: number;
  liquidityScore: number;
  themeTag: string | null;
  topClusters: string[];
  topFactors: string[];
}

const WEIGHTS = {
  rule: 0.4,
  stat: 0.2,
  llm: 0.1,
  technical: 0.2,
  liquidity: 0.1,
} as const;

export function combineScores(
  rule: Map<string, RuleScoreEntry>,
  stat: Map<string, StatScoreEntry>,
  llm: Map<string, LlmScoreEntry>,
  tech: Map<string, TechScoreEntry>,
  liquidity: Map<string, LiquidityScoreEntry>,
): ScoredCandidate[] {
  const symbols = new Set<string>();

  for (const scores of [rule, stat, llm, tech, liquidity]) {
    for (const symbol of scores.keys()) {
      symbols.add(symbol);
    }
  }

  const candidates: ScoredCandidate[] = [];

  for (const symbol of symbols) {
    const ruleEntry = rule.get(symbol);
    const statEntry = stat.get(symbol);
    const llmEntry = llm.get(symbol);
    const techEntry = tech.get(symbol);
    const liquidityEntry = liquidity.get(symbol);

    const ruleScore = ruleEntry?.score ?? 0;
    const statScore = statEntry?.score ?? 0;
    const llmScore = llmEntry?.score ?? 0;
    const technicalScore = techEntry?.score ?? 0;
    const liquidityScore = liquidityEntry?.score ?? 0;

    candidates.push({
      symbol,
      totalScore:
        ruleScore * WEIGHTS.rule +
        statScore * WEIGHTS.stat +
        llmScore * WEIGHTS.llm +
        technicalScore * WEIGHTS.technical +
        liquidityScore * WEIGHTS.liquidity,
      ruleScore,
      statScore,
      llmScore,
      technicalScore,
      liquidityScore,
      themeTag: ruleEntry?.topFactors[0] ?? null,
      topClusters: ruleEntry?.topClusters ?? [],
      topFactors: ruleEntry?.topFactors ?? [],
    });
  }

  candidates.sort((left, right) => right.totalScore - left.totalScore);

  return candidates;
}
