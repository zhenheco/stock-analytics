// ============================================================
// Signal Engine — orchestrate signal computation for all
// watchlist stocks, write to DB, and return candidate symbols.
// ============================================================

import type { Env } from '../env';
import type { SignalResult } from './filter';
import { filterCandidates } from './filter';
import {
  calcRSI,
  calcMACD,
  calcMACDPrev,
  calcMA,
  calcKD,
  calcKDPrev,
  calcBollingerBands,
  detectRsiOversold,
  detectRsiOverbought,
  detectMacdGoldenCross,
  detectMacdDeathCross,
  detectMaBreakout60,
  detectMaBreakdown60,
  detectKdLowCross,
  detectBbLowerTouch,
} from './technical';
import {
  detectForeignBuy3d,
  detectForeignSell3d,
  detectTrustBuy5d,
  detectDealerSelfBuy,
  detectChipConcentration,
  detectMarginIncreaseWarn,
  type PriceRow,
} from './chips';
import {
  detectSocialHeatSpike,
  detectSocialSentimentPositive,
  detectSocialSentimentNegative,
  detectPttExplicitBuy,
  detectSocialContrarianWarn,
} from './social';
import {
  detectUsSupplychainPositive,
  detectUsSupplychainNegative,
  detectIndustryNewsPositive,
  detectCompanySpecificNews,
  detectFedHawkish,
} from './news';

// TW → US supply-chain ticker mapping
const US_TICKER_MAP: Record<string, string[]> = {
  '2330': ['TSM', 'NVDA', 'AMD'],
  '2317': ['AAPL', 'NVDA'],
  '2454': ['QCOM', 'AVGO'],
  '2308': ['TSLA'],
  '3037': ['NVDA', 'INTC'],
};

interface WeightRow {
  signal_key: string;
  weight: number;
}

interface PriceDailyRow {
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  foreign_buy: number | null;
  trust_buy: number | null;
  dealer_buy: number | null;
  margin_balance: number | null;
}

/**
 * Run the full signal engine pipeline.
 * Returns candidate symbols that pass the filter.
 */
export async function runSignalEngine(
  env: Env,
  session: 'pre_market' | 'post_market',
): Promise<string[]> {
  const db = env.DB;
  const runAt = new Date().toISOString();

  // 1. Get watchlist symbols
  const watchlistRows = await db
    .prepare('SELECT symbol FROM watchlist')
    .all<{ symbol: string }>();
  const symbols = watchlistRows.results.map((r) => r.symbol);
  if (symbols.length === 0) return [];

  // 2. Get signal weights
  const weightRows = await db
    .prepare('SELECT signal_key, weight FROM signal_weights')
    .all<WeightRow>();
  const weights = new Map<string, number>();
  for (const w of weightRows.results) {
    weights.set(w.signal_key, w.weight);
  }

  // 3. Compute Fed signal once (global, not per-symbol)
  const fedRaw = await detectFedHawkish(db);

  // 4. For each symbol, compute all signals
  const allSignals = new Map<string, SignalResult[]>();

  for (const symbol of symbols) {
    const signals: SignalResult[] = [];

    // Fetch last 60 days of price data
    const priceRows = await db
      .prepare(
        `SELECT date, open, high, low, close, volume, foreign_buy, trust_buy, dealer_buy, margin_balance
         FROM price_daily WHERE symbol = ? ORDER BY date ASC LIMIT 60`,
      )
      .bind(symbol)
      .all<PriceDailyRow>();

    const rows = priceRows.results;

    // Build typed arrays for indicator calculations
    const closePrices: { close: number }[] = [];
    const hlcPrices: { high: number; low: number; close: number }[] = [];
    const volumes: number[] = [];
    const chipRows: PriceRow[] = [];

    for (const r of rows) {
      if (r.close !== null) {
        closePrices.push({ close: r.close });
        hlcPrices.push({
          high: r.high ?? r.close,
          low: r.low ?? r.close,
          close: r.close,
        });
        volumes.push(r.volume ?? 0);
        chipRows.push({
          close: r.close,
          volume: r.volume ?? 0,
          foreign_buy: r.foreign_buy,
          trust_buy: r.trust_buy,
          dealer_buy: r.dealer_buy,
          margin_balance: r.margin_balance,
        });
      }
    }

    // ── Technical signals ──
    const rsi = calcRSI(closePrices);
    const macdCurrent = calcMACD(closePrices);
    const macdPrev = calcMACDPrev(closePrices);
    const kdCurrent = calcKD(hlcPrices);
    const kdPrev = calcKDPrev(hlcPrices);
    const bb = calcBollingerBands(closePrices);
    const lastClose = closePrices.length > 0 ? closePrices[closePrices.length - 1]!.close : 0;

    const techSignals: [string, number][] = [
      ['rsi_oversold', detectRsiOversold(rsi)],
      ['rsi_overbought', detectRsiOverbought(rsi)],
      ['macd_golden_cross', detectMacdGoldenCross(macdCurrent, macdPrev)],
      ['macd_death_cross', detectMacdDeathCross(macdCurrent, macdPrev)],
      ['ma_breakout_60', detectMaBreakout60(closePrices, volumes)],
      ['ma_breakdown_60', detectMaBreakdown60(closePrices, volumes)],
      ['kd_low_cross', detectKdLowCross(kdCurrent, kdPrev)],
      ['bb_lower_touch', detectBbLowerTouch(lastClose, bb)],
    ];

    for (const [key, raw] of techSignals) {
      const w = weights.get(key) ?? 0;
      signals.push({
        symbol,
        signal_key: key,
        raw_value: raw,
        weighted_value: raw * w,
        evidence: JSON.stringify({ rsi, macd: macdCurrent, kd: kdCurrent, bb, close: lastClose }),
      });
    }

    // ── Chips signals ──
    const chipSignals: [string, number][] = [
      ['foreign_buy_3d', detectForeignBuy3d(chipRows)],
      ['foreign_sell_3d', detectForeignSell3d(chipRows)],
      ['trust_buy_5d', detectTrustBuy5d(chipRows)],
      ['dealer_self_buy', detectDealerSelfBuy(chipRows)],
      ['chip_concentration', detectChipConcentration(chipRows)],
      ['margin_increase_warn', detectMarginIncreaseWarn(chipRows)],
    ];

    for (const [key, raw] of chipSignals) {
      const w = weights.get(key) ?? 0;
      signals.push({
        symbol,
        signal_key: key,
        raw_value: raw,
        weighted_value: raw * w,
        evidence: null,
      });
    }

    // ── Social signals (async DB queries) ──
    const [heatSpike, sentPos, sentNeg, pttBuy, contrarian] = await Promise.all([
      detectSocialHeatSpike(db, symbol),
      detectSocialSentimentPositive(db, symbol),
      detectSocialSentimentNegative(db, symbol),
      detectPttExplicitBuy(db, symbol),
      detectSocialContrarianWarn(db, symbol),
    ]);

    const socialSignals: [string, number][] = [
      ['social_heat_spike', heatSpike],
      ['social_sentiment_positive', sentPos],
      ['social_sentiment_negative', sentNeg],
      ['ptt_titles_explicit_buy', pttBuy],
      ['social_contrarian_warn', contrarian],
    ];

    for (const [key, raw] of socialSignals) {
      const w = weights.get(key) ?? 0;
      signals.push({
        symbol,
        signal_key: key,
        raw_value: raw,
        weighted_value: raw * w,
        evidence: null,
      });
    }

    // ── News signals (async DB queries) ──
    const [usPos, usNeg, industryPos, companyNews] = await Promise.all([
      detectUsSupplychainPositive(db, symbol, US_TICKER_MAP),
      detectUsSupplychainNegative(db, symbol, US_TICKER_MAP),
      detectIndustryNewsPositive(db, symbol),
      detectCompanySpecificNews(db, symbol),
    ]);

    const newsSignals: [string, number][] = [
      ['us_supplychain_positive', usPos],
      ['us_supplychain_negative', usNeg],
      ['industry_news_positive', industryPos],
      ['company_specific_news', companyNews],
      ['fed_hawkish', fedRaw],
    ];

    for (const [key, raw] of newsSignals) {
      const w = weights.get(key) ?? 0;
      signals.push({
        symbol,
        signal_key: key,
        raw_value: raw,
        weighted_value: raw * w,
        evidence: null,
      });
    }

    allSignals.set(symbol, signals);
  }

  // 5. Write all signals to DB
  const insertStmts: D1PreparedStatement[] = [];
  for (const [, signals] of allSignals) {
    for (const s of signals) {
      insertStmts.push(
        db
          .prepare(
            `INSERT INTO signals (symbol, run_at, session, signal_key, raw_value, weighted_value, evidence)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(s.symbol, runAt, session, s.signal_key, s.raw_value, s.weighted_value, s.evidence),
      );
    }
  }

  // D1 batch limit is 100 statements; chunk if needed
  for (let i = 0; i < insertStmts.length; i += 100) {
    await db.batch(insertStmts.slice(i, i + 100));
  }

  // 6. Filter candidates
  const candidates = filterCandidates(allSignals);
  return candidates.map((c) => c.symbol);
}
