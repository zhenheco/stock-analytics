import type { Env } from '../env';
import { runHaikuCleanse } from './haiku-cleanse';
import { runSonnetAnalysis } from './sonnet-analyze';
import type { LearningCase } from './sonnet-analyze';

export interface SignalResult {
  signal_key: string;
  raw_value: number;
  weighted_value: number;
}

interface WatchlistRow {
  symbol: string;
  name: string;
}

interface PriceRow {
  close: number | null;
  high: number | null;
  low: number | null;
  volume: number | null;
  foreign_buy: number | null;
  trust_buy: number | null;
  dealer_buy: number | null;
}

interface LearningCaseRow {
  predicted: string;
  actual_outcome: string;
  pnl_pct: number;
  lesson: string | null;
}

interface PostCountRow {
  cnt: number;
}

function buildTechnicalSummary(signals: SignalResult[]): string {
  const technical = signals.filter((s) =>
    ['rsi_oversold', 'rsi_overbought', 'macd_golden_cross', 'macd_death_cross',
     'ma_breakout_60', 'ma_breakdown_60', 'kd_low_cross', 'bb_lower_touch'].includes(s.signal_key),
  );
  if (technical.length === 0) return '無明顯技術訊號';
  return technical.map((s) => `${s.signal_key}(${s.raw_value})`).join(', ');
}

function buildChipsSummary(price: PriceRow): string {
  const parts: string[] = [];
  if (price.foreign_buy !== null) parts.push(`外資 ${price.foreign_buy > 0 ? '+' : ''}${price.foreign_buy}`);
  if (price.trust_buy !== null) parts.push(`投信 ${price.trust_buy > 0 ? '+' : ''}${price.trust_buy}`);
  if (price.dealer_buy !== null) parts.push(`自營 ${price.dealer_buy > 0 ? '+' : ''}${price.dealer_buy}`);
  return parts.length > 0 ? parts.join(', ') : '無籌碼資料';
}

export async function runLlmPipeline(
  env: Env,
  symbol: string,
  signals: SignalResult[],
  totalScore: number,
): Promise<void> {
  // 1. Get symbol name from watchlist
  const watchlistRow = await env.DB.prepare(
    'SELECT symbol, name FROM watchlist WHERE symbol = ?',
  )
    .bind(symbol)
    .first<WatchlistRow>();

  if (!watchlistRow) {
    throw new Error(`Symbol ${symbol} not found in watchlist`);
  }

  const symbolName = watchlistRow.name;

  // 2. Run Haiku cleanse
  const cleanseResult = await runHaikuCleanse(env, symbol, symbolName);

  // 3. Get latest price data
  const priceRow = await env.DB.prepare(
    'SELECT close, high, low, volume, foreign_buy, trust_buy, dealer_buy FROM price_daily WHERE symbol = ? ORDER BY date DESC LIMIT 1',
  )
    .bind(symbol)
    .first<PriceRow>();

  const close = priceRow?.close ?? 0;
  const prevRow = await env.DB.prepare(
    'SELECT close FROM price_daily WHERE symbol = ? ORDER BY date DESC LIMIT 1 OFFSET 1',
  )
    .bind(symbol)
    .first<{ close: number | null }>();

  const prevClose = prevRow?.close ?? close;
  const changePct = prevClose !== 0 ? Math.round(((close - prevClose) / prevClose) * 10000) / 100 : 0;

  const technicalSummary = buildTechnicalSummary(signals);
  const chipsSummary = priceRow ? buildChipsSummary(priceRow) : '無籌碼資料';

  // 4. Get social mentions count
  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const mentions24h = await env.DB.prepare(
    `SELECT COUNT(*) as cnt FROM raw_posts WHERE mentioned_symbols LIKE ? AND scraped_at > ?`,
  )
    .bind(`%"${symbol}"%`, twentyFourHoursAgo)
    .first<PostCountRow>();

  const mentions7d = await env.DB.prepare(
    `SELECT COUNT(*) as cnt FROM raw_posts WHERE mentioned_symbols LIKE ? AND scraped_at > ?`,
  )
    .bind(`%"${symbol}"%`, sevenDaysAgo)
    .first<PostCountRow>();

  const m24h = mentions24h?.cnt ?? 0;
  const m7d = mentions7d?.cnt ?? 0;

  const socialSummary = {
    mentions_24h: m24h,
    mentions_7d_avg: m7d > 0 ? Math.round((m7d / 7) * 10) / 10 : 0,
    sentiment: cleanseResult.overall_sentiment,
  };

  // 5. Get similar learning cases (top 3 by signal overlap)
  const allCases = await env.DB.prepare(
    `SELECT predicted, actual_outcome, pnl_pct, lesson FROM llm_learning_cases ORDER BY created_at DESC LIMIT 50`,
  )
    .all<LearningCaseRow>();

  const similarCases: LearningCase[] = allCases.results.slice(0, 3).map((c) => ({
    predicted: c.predicted,
    actual_outcome: c.actual_outcome,
    pnl_pct: c.pnl_pct,
    lesson: c.lesson ?? '',
  }));

  // 6. Run Sonnet analysis
  const triggeredSignals = signals.map((s) => s.signal_key);

  const analysisResult = await runSonnetAnalysis(
    env,
    symbol,
    symbolName,
    { close, change_pct: changePct },
    technicalSummary,
    chipsSummary,
    socialSummary,
    cleanseResult,
    triggeredSignals,
    totalScore,
    similarCases,
  );

  // 7. Collect evidence_posts (search 7d window for better coverage)
  const evidenceWindow = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const evidencePosts = await env.DB.prepare(
    `SELECT source, url FROM raw_posts WHERE mentioned_symbols LIKE ? AND scraped_at > ? ORDER BY scraped_at DESC LIMIT 5`,
  )
    .bind(`%"${symbol}"%`, evidenceWindow)
    .all<{ source: string; url: string }>();

  const evidenceNews = await env.DB.prepare(
    `SELECT source, url FROM raw_news WHERE related_tw_symbols LIKE ? AND scraped_at > ? ORDER BY scraped_at DESC LIMIT 5`,
  )
    .bind(`%"${symbol}"%`, evidenceWindow)
    .all<{ source: string; url: string }>();

  const evidenceAll = [
    ...evidencePosts.results.map((p) => ({ source: p.source, url: p.url })),
    ...evidenceNews.results.map((n) => ({ source: n.source, url: n.url })),
  ];

  // 8. Determine session based on current hour (UTC)
  const hour = new Date().getUTCHours();
  const session = hour < 12 ? 'pre_market' : 'post_market';

  // 9. Write to recommendations table
  await env.DB.prepare(
    `INSERT INTO recommendations (symbol, session, action, star_rating, entry_low, entry_high,
      take_profit, stop_loss, operation, reasoning, risks, evidence_posts, triggered_signals, total_score)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      symbol,
      session,
      analysisResult.action,
      analysisResult.star_rating,
      analysisResult.entry_low,
      analysisResult.entry_high,
      analysisResult.take_profit,
      analysisResult.stop_loss,
      analysisResult.operation,
      analysisResult.reasoning,
      JSON.stringify(analysisResult.risks),
      JSON.stringify(evidenceAll),
      JSON.stringify(triggeredSignals),
      totalScore,
    )
    .run();
}
