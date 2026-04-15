import type { Env } from './env';
import { runLlmPipeline } from './llm/pipeline';
import { publishRecommendations } from './discord/publisher';

interface SignalRow {
  signal_key: string;
  raw_value: number;
  weighted_value: number;
}

/**
 * Force one LLM analysis + Discord publish for a freshly-added symbol,
 * bypassing the signal-engine filter. Uses the latest available signals
 * (may be empty if symbol has never been scanned yet).
 */
export async function runOnboardingAnalysis(
  env: Env,
  symbol: string,
): Promise<void> {
  const signalsQuery = await env.DB.prepare(
    `SELECT signal_key, raw_value, weighted_value FROM signals
     WHERE symbol = ? AND run_at = (SELECT MAX(run_at) FROM signals WHERE symbol = ?)`,
  )
    .bind(symbol, symbol)
    .all<SignalRow>();

  const signals = signalsQuery.results;
  const totalScore = signals.reduce((sum, s) => sum + s.weighted_value, 0);

  const hour = new Date().getUTCHours();
  const session: 'pre_market' | 'post_market' =
    hour < 5 ? 'pre_market' : 'post_market';

  await runLlmPipeline(env, symbol, signals, totalScore, session);
  await publishRecommendations(env, session);
}
