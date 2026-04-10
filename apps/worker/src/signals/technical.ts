// ============================================================
// Technical indicator calculations + signal detectors
// ============================================================

/** Exponential Moving Average helper */
function ema(values: number[], period: number): number[] {
  const result: number[] = [];
  if (values.length === 0) return result;

  const k = 2 / (period + 1);
  // Seed with SMA of first `period` values
  let sum = 0;
  for (let i = 0; i < Math.min(period, values.length); i++) {
    sum += values[i]!;
  }
  let prev = sum / Math.min(period, values.length);
  result.push(prev);

  for (let i = 1; i < values.length; i++) {
    prev = values[i]! * k + prev * (1 - k);
    result.push(prev);
  }
  return result;
}

// ── Indicator calculations ──────────────────────────────────

export function calcRSI(prices: { close: number }[], period = 14): number {
  if (prices.length < period + 1) return 50; // neutral fallback

  let avgGain = 0;
  let avgLoss = 0;

  // Initial average over first `period` changes
  for (let i = 1; i <= period; i++) {
    const change = prices[i]!.close - prices[i - 1]!.close;
    if (change > 0) avgGain += change;
    else avgLoss += Math.abs(change);
  }
  avgGain /= period;
  avgLoss /= period;

  // Smoothed for remaining bars
  for (let i = period + 1; i < prices.length; i++) {
    const change = prices[i]!.close - prices[i - 1]!.close;
    if (change > 0) {
      avgGain = (avgGain * (period - 1) + change) / period;
      avgLoss = (avgLoss * (period - 1)) / period;
    } else {
      avgGain = (avgGain * (period - 1)) / period;
      avgLoss = (avgLoss * (period - 1) + Math.abs(change)) / period;
    }
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

export interface MACDResult {
  dif: number;
  macd: number;
  histogram: number;
}

export function calcMACD(prices: { close: number }[]): MACDResult {
  const closes = prices.map((p) => p.close);
  if (closes.length < 26) {
    return { dif: 0, macd: 0, histogram: 0 };
  }

  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const difLine: number[] = [];
  for (let i = 0; i < ema12.length; i++) {
    difLine.push(ema12[i]! - ema26[i]!);
  }
  const signalLine = ema(difLine, 9);

  const dif = difLine[difLine.length - 1]!;
  const macdVal = signalLine[signalLine.length - 1]!;
  return { dif, macd: macdVal, histogram: dif - macdVal };
}

/** Get the MACD for the array excluding the last element (previous bar) */
export function calcMACDPrev(prices: { close: number }[]): MACDResult {
  if (prices.length < 27) return { dif: 0, macd: 0, histogram: 0 };
  return calcMACD(prices.slice(0, -1));
}

export function calcMA(prices: { close: number }[], period: number): number {
  if (prices.length < period) return prices.length > 0 ? prices[prices.length - 1]!.close : 0;
  let sum = 0;
  for (let i = prices.length - period; i < prices.length; i++) {
    sum += prices[i]!.close;
  }
  return sum / period;
}

export interface KDResult {
  k: number;
  d: number;
}

export function calcKD(
  prices: { high: number; low: number; close: number }[],
  period = 9,
): KDResult {
  if (prices.length < period) return { k: 50, d: 50 };

  // Raw Stochastic values
  const rawK: number[] = [];
  for (let i = period - 1; i < prices.length; i++) {
    let highest = -Infinity;
    let lowest = Infinity;
    for (let j = i - period + 1; j <= i; j++) {
      if (prices[j]!.high > highest) highest = prices[j]!.high;
      if (prices[j]!.low < lowest) lowest = prices[j]!.low;
    }
    const range = highest - lowest;
    rawK.push(range === 0 ? 50 : ((prices[i]!.close - lowest) / range) * 100);
  }

  // Smooth K with SMA(3), then D with SMA(3) of K
  const smoothK: number[] = [];
  for (let i = 0; i < rawK.length; i++) {
    if (i < 2) {
      smoothK.push(rawK[i]!);
    } else {
      smoothK.push((rawK[i]! + rawK[i - 1]! + rawK[i - 2]!) / 3);
    }
  }

  const smoothD: number[] = [];
  for (let i = 0; i < smoothK.length; i++) {
    if (i < 2) {
      smoothD.push(smoothK[i]!);
    } else {
      smoothD.push((smoothK[i]! + smoothK[i - 1]! + smoothK[i - 2]!) / 3);
    }
  }

  return {
    k: smoothK[smoothK.length - 1]!,
    d: smoothD[smoothD.length - 1]!,
  };
}

export function calcKDPrev(
  prices: { high: number; low: number; close: number }[],
  period = 9,
): KDResult {
  if (prices.length < period + 1) return { k: 50, d: 50 };
  return calcKD(prices.slice(0, -1), period);
}

export interface BollingerBands {
  upper: number;
  middle: number;
  lower: number;
}

export function calcBollingerBands(
  prices: { close: number }[],
  period = 20,
): BollingerBands {
  const ma = calcMA(prices, period);
  if (prices.length < period) return { upper: ma, middle: ma, lower: ma };

  let sumSq = 0;
  for (let i = prices.length - period; i < prices.length; i++) {
    sumSq += (prices[i]!.close - ma) ** 2;
  }
  const std = Math.sqrt(sumSq / period);

  return {
    upper: ma + 2 * std,
    middle: ma,
    lower: ma - 2 * std,
  };
}

// ── Signal detectors (return raw_value: 0, 1, or -1) ───────

export function detectRsiOversold(rsi: number): number {
  return rsi < 30 ? 1 : 0;
}

export function detectRsiOverbought(rsi: number): number {
  return rsi > 70 ? -1 : 0;
}

export function detectMacdGoldenCross(
  current: { dif: number; macd: number },
  prev: { dif: number; macd: number },
): number {
  // DIF crosses above MACD line
  return prev.dif <= prev.macd && current.dif > current.macd ? 1 : 0;
}

export function detectMacdDeathCross(
  current: { dif: number; macd: number },
  prev: { dif: number; macd: number },
): number {
  // DIF crosses below MACD line
  return prev.dif >= prev.macd && current.dif < current.macd ? -1 : 0;
}

export function detectMaBreakout60(
  prices: { close: number }[],
  volumes: number[],
): number {
  if (prices.length < 60 || volumes.length < 20) return 0;

  const close = prices[prices.length - 1]!.close;
  const ma60 = calcMA(prices, 60);

  // Current volume vs 20-day average
  const latestVolume = volumes[volumes.length - 1]!;
  let avgVolume = 0;
  for (let i = volumes.length - 20; i < volumes.length; i++) {
    avgVolume += volumes[i]!;
  }
  avgVolume /= 20;

  return close > ma60 && latestVolume > avgVolume * 1.5 ? 1 : 0;
}

export function detectMaBreakdown60(
  prices: { close: number }[],
  volumes: number[],
): number {
  if (prices.length < 60 || volumes.length < 20) return 0;

  const close = prices[prices.length - 1]!.close;
  const ma60 = calcMA(prices, 60);

  const latestVolume = volumes[volumes.length - 1]!;
  let avgVolume = 0;
  for (let i = volumes.length - 20; i < volumes.length; i++) {
    avgVolume += volumes[i]!;
  }
  avgVolume /= 20;

  return close < ma60 && latestVolume > avgVolume * 1.5 ? -1 : 0;
}

export function detectKdLowCross(
  current: KDResult,
  prev: KDResult,
): number {
  // K < 20 AND K crosses above D
  return current.k < 20 && prev.k <= prev.d && current.k > current.d ? 1 : 0;
}

export function detectBbLowerTouch(
  close: number,
  bb: { lower: number },
): number {
  return close <= bb.lower ? 1 : 0;
}
