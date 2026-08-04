import type { Env } from '../env';
import { runHaikuCleanse } from './haiku-cleanse';
import { runSonnetAnalysis, SONNET_ANALYZE_VERSION } from './sonnet-analyze';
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

interface QuarterlyRow {
  quarter: string;
  eps: number | null;
  gross_margin: number | null;
  roe_ttm: number | null;
}

interface MonthlyRow {
  month: string;
  revenue_yoy: number | null;
}

interface ValuationSnapshot {
  per: number | null;
  per_percentile_3y: number | null;
  pbr: number | null;
  dividend_yield: number | null;
  dividend_yield_mean_3y: number | null;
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

function pct(ratio: number | null): string {
  return ratio === null || ratio === undefined ? '—' : `${Math.round(ratio * 100)}%`;
}

function signedPct(ratio: number | null): string {
  if (ratio === null || ratio === undefined) return '—';
  const v = Math.round(ratio * 100);
  return `${v >= 0 ? '+' : ''}${v}%`;
}

function num(n: number | null): string {
  return n === null || n === undefined ? '—' : String(n);
}

function percentagePoint(n: number | null): string {
  if (n === null || n === undefined) return '—';
  return `${Number.isInteger(n) ? n.toFixed(1) : String(n)}%`;
}

export function buildFundamentalsSnapshot(
  quarterly: QuarterlyRow[],
  monthly: MonthlyRow[],
  valuation: ValuationSnapshot | null,
): string {
  if (quarterly.length === 0 && monthly.length === 0 && valuation === null) {
    return '基本面資料不足';
  }

  const lines: string[] = [];

  if (quarterly.length > 0) {
    const eps = quarterly.map((q) => num(q.eps)).join('/');
    const gm = quarterly.map((q) => pct(q.gross_margin)).join('/');
    const roe = pct(quarterly[0]!.roe_ttm);
    lines.push(`近 4 季 EPS: ${eps}；毛利率: ${gm}；ROE(TTM): ${roe}`);
  } else {
    lines.push('近 4 季財報資料不足');
  }

  if (monthly.length > 0) {
    const yoy = monthly.map((m) => signedPct(m.revenue_yoy)).join('/');
    lines.push(`近 3 月營收 YoY: ${yoy}`);
  } else {
    lines.push('近 3 月營收資料不足');
  }

  if (valuation !== null) {
    lines.push(
      `估值: PER ${num(valuation.per)}（3 年百分位 ${pct(valuation.per_percentile_3y)}）, ` +
        `PBR ${num(valuation.pbr)}, 殖利率 ${percentagePoint(valuation.dividend_yield)}（3 年均 ${percentagePoint(valuation.dividend_yield_mean_3y)}）`,
    );
  } else {
    lines.push('估值資料不足');
  }

  return lines.join('\n');
}

async function loadFundamentalsSnapshot(env: Env, symbol: string): Promise<string> {
  try {
    const quarterly = await env.DB.prepare(
      `SELECT quarter, eps, gross_margin, roe_ttm
         FROM fundamentals_quarterly WHERE symbol = ? ORDER BY quarter DESC LIMIT 4`,
    )
      .bind(symbol)
      .all<QuarterlyRow>();

    const monthly = await env.DB.prepare(
      `SELECT month, revenue_yoy
         FROM fundamentals_monthly WHERE symbol = ? ORDER BY month DESC LIMIT 3`,
    )
      .bind(symbol)
      .all<MonthlyRow>();

    const latestVal = await env.DB.prepare(
      `SELECT per, pbr, dividend_yield
         FROM valuation_daily WHERE symbol = ? ORDER BY date DESC LIMIT 1`,
    )
      .bind(symbol)
      .first<{ per: number | null; pbr: number | null; dividend_yield: number | null }>();

    let valuation: ValuationSnapshot | null = null;
    if (latestVal) {
      const threeYearsAgo = new Date(Date.now() - 3 * 365 * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);

      let perPercentile: number | null = null;
      let dividendYieldMean: number | null = null;

      if (latestVal.per !== null && latestVal.per !== undefined) {
        const perStats = await env.DB.prepare(
          `SELECT
             AVG(CASE WHEN per <= ? THEN 1.0 ELSE 0.0 END) AS pct,
             AVG(dividend_yield) AS dy_mean
           FROM valuation_daily
           WHERE symbol = ? AND date >= ? AND per IS NOT NULL`,
        )
          .bind(latestVal.per, symbol, threeYearsAgo)
          .first<{ pct: number | null; dy_mean: number | null }>();
        perPercentile = perStats?.pct ?? null;
        dividendYieldMean = perStats?.dy_mean ?? null;
      } else {
        const dyStats = await env.DB.prepare(
          `SELECT AVG(dividend_yield) AS dy_mean
           FROM valuation_daily
           WHERE symbol = ? AND date >= ? AND dividend_yield IS NOT NULL`,
        )
          .bind(symbol, threeYearsAgo)
          .first<{ dy_mean: number | null }>();
        dividendYieldMean = dyStats?.dy_mean ?? null;
      }

      valuation = {
        per: latestVal.per,
        per_percentile_3y: perPercentile,
        pbr: latestVal.pbr,
        dividend_yield: latestVal.dividend_yield,
        dividend_yield_mean_3y: dividendYieldMean,
      };
    }

    return buildFundamentalsSnapshot(quarterly.results, monthly.results, valuation);
  } catch (err) {
    console.error(`Failed to load fundamentals snapshot for ${symbol}`, err);
    return buildFundamentalsSnapshot([], [], null);
  }
}

async function ensureSonnetAnalyzeV2PromptVersion(env: Env): Promise<void> {
  await env.DB
    .prepare(
      `INSERT OR IGNORE INTO prompt_versions (version_key, prompt_text, model, params, notes)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(
      SONNET_ANALYZE_VERSION,
      'See src/llm/sonnet-analyze.ts buildSonnetPrompt (investor persona v2). Outputs thesis, catalysts[], invalidation_conditions[]; take_profit always null; stop_loss clamped to -10% of entry midpoint.',
      'deepseek/deepseek-chat',
      JSON.stringify({ max_tokens: 2048, temperature: 0.3, response_format: 'json_object' }),
      'Lazy-seeded by LLM pipeline before first v2 Sonnet analysis (slice 6).',
    )
    .run();
}

export async function runLlmPipeline(
  env: Env,
  symbol: string,
  signals: SignalResult[],
  totalScore: number,
  session: 'pre_market' | 'post_market',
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
    `SELECT COUNT(*) as cnt FROM raw_posts WHERE mentioned_symbols LIKE ? AND datetime(scraped_at) > datetime(?)`,
  )
    .bind(`%"${symbol}"%`, twentyFourHoursAgo)
    .first<PostCountRow>();

  const mentions7d = await env.DB.prepare(
    `SELECT COUNT(*) as cnt FROM raw_posts WHERE mentioned_symbols LIKE ? AND datetime(scraped_at) > datetime(?)`,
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

  // 5b. Ensure v2 prompt version is registered + load 基本面快照
  await ensureSonnetAnalyzeV2PromptVersion(env);
  const fundamentalsSnapshot = await loadFundamentalsSnapshot(env, symbol);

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
    fundamentalsSnapshot,
  );

  // 7. Collect evidence_posts (search 7d window for better coverage)
  const evidenceWindow = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const evidencePosts = await env.DB.prepare(
    `SELECT source, url FROM raw_posts WHERE mentioned_symbols LIKE ? AND datetime(scraped_at) > datetime(?) ORDER BY scraped_at DESC LIMIT 5`,
  )
    .bind(`%"${symbol}"%`, evidenceWindow)
    .all<{ source: string; url: string }>();

  const evidenceNews = await env.DB.prepare(
    `SELECT source, url FROM raw_news WHERE related_tw_symbols LIKE ? AND datetime(scraped_at) > datetime(?) ORDER BY scraped_at DESC LIMIT 5`,
  )
    .bind(`%"${symbol}"%`, evidenceWindow)
    .all<{ source: string; url: string }>();

  const evidenceAll = [
    ...evidencePosts.results.map((p) => ({ source: p.source, url: p.url })),
    ...evidenceNews.results.map((n) => ({ source: n.source, url: n.url })),
  ];

  // 8. Write to recommendations table (session passed in by caller)
  await env.DB.prepare(
    `INSERT INTO recommendations (symbol, session, action, star_rating, entry_low, entry_high,
      take_profit, stop_loss, operation, reasoning, risks, evidence_posts, triggered_signals, total_score,
      thesis, catalysts, invalidation_conditions)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      symbol,
      session,
      analysisResult.action,
      analysisResult.star_rating,
      analysisResult.entry_low,
      analysisResult.entry_high,
      null,
      analysisResult.stop_loss,
      analysisResult.operation,
      analysisResult.reasoning,
      JSON.stringify(analysisResult.risks),
      JSON.stringify(evidenceAll),
      JSON.stringify(triggeredSignals),
      totalScore,
      analysisResult.thesis,
      JSON.stringify(analysisResult.catalysts),
      JSON.stringify(analysisResult.invalidation_conditions),
    )
    .run();
}
