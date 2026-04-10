import { describe, it, expect } from 'vitest';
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
} from '../../src/signals/technical';

// ── Helper: generate price array ────────────────────────────

function makePrices(closes: number[]): { close: number }[] {
  return closes.map((c) => ({ close: c }));
}

function makeHLC(
  data: [high: number, low: number, close: number][],
): { high: number; low: number; close: number }[] {
  return data.map(([h, l, c]) => ({ high: h, low: l, close: c }));
}

// ── calcRSI ─────────────────────────────────────────────────

describe('calcRSI', () => {
  it('returns 50 when insufficient data', () => {
    expect(calcRSI(makePrices([100, 101, 102]))).toBe(50);
  });

  it('returns 100 when all gains (no losses)', () => {
    // 16 ascending prices → 15 changes, all positive
    const prices = makePrices(Array.from({ length: 16 }, (_, i) => 100 + i));
    expect(calcRSI(prices)).toBe(100);
  });

  it('returns near 0 when all losses', () => {
    const prices = makePrices(Array.from({ length: 16 }, (_, i) => 200 - i));
    expect(calcRSI(prices)).toBeLessThan(1);
  });

  it('computes a reasonable RSI for mixed data', () => {
    // 20 bars of alternating up/down with net positive bias
    const closes = [100, 102, 101, 104, 103, 106, 105, 108, 107, 110, 109, 112, 111, 114, 113, 116];
    const rsi = calcRSI(makePrices(closes));
    expect(rsi).toBeGreaterThan(50);
    expect(rsi).toBeLessThan(100);
  });
});

// ── calcMACD ────────────────────────────────────────────────

describe('calcMACD', () => {
  it('returns zeros when insufficient data', () => {
    const result = calcMACD(makePrices([100, 101]));
    expect(result).toEqual({ dif: 0, macd: 0, histogram: 0 });
  });

  it('produces positive DIF for uptrend', () => {
    const prices = makePrices(Array.from({ length: 40 }, (_, i) => 100 + i * 2));
    const result = calcMACD(prices);
    expect(result.dif).toBeGreaterThan(0);
  });

  it('histogram = dif - macd', () => {
    const prices = makePrices(Array.from({ length: 40 }, (_, i) => 100 + i));
    const result = calcMACD(prices);
    expect(result.histogram).toBeCloseTo(result.dif - result.macd, 10);
  });
});

// ── calcMACDPrev ────────────────────────────────────────────

describe('calcMACDPrev', () => {
  it('returns MACD of slice excluding last element', () => {
    const prices = makePrices(Array.from({ length: 40 }, (_, i) => 100 + i));
    const prev = calcMACDPrev(prices);
    const direct = calcMACD(prices.slice(0, -1));
    expect(prev.dif).toBeCloseTo(direct.dif, 10);
    expect(prev.macd).toBeCloseTo(direct.macd, 10);
  });
});

// ── calcMA ──────────────────────────────────────────────────

describe('calcMA', () => {
  it('computes simple moving average', () => {
    const prices = makePrices([10, 20, 30, 40, 50]);
    expect(calcMA(prices, 5)).toBe(30);
  });

  it('only uses last N prices', () => {
    const prices = makePrices([1, 2, 3, 10, 20, 30]);
    expect(calcMA(prices, 3)).toBe(20);
  });

  it('falls back to last close when insufficient data', () => {
    expect(calcMA(makePrices([100]), 5)).toBe(100);
  });
});

// ── calcKD ──────────────────────────────────────────────────

describe('calcKD', () => {
  it('returns neutral when insufficient data', () => {
    const result = calcKD(makeHLC([[10, 5, 7]]), 9);
    expect(result).toEqual({ k: 50, d: 50 });
  });

  it('returns high K when close is at top of range', () => {
    // 9 bars where close = high consistently
    const data: [number, number, number][] = Array.from({ length: 9 }, () => [100, 50, 100]);
    const result = calcKD(makeHLC(data));
    expect(result.k).toBe(100);
  });

  it('returns low K when close is at bottom of range', () => {
    const data: [number, number, number][] = Array.from({ length: 9 }, () => [100, 50, 50]);
    const result = calcKD(makeHLC(data));
    expect(result.k).toBe(0);
  });
});

// ── calcBollingerBands ──────────────────────────────────────

describe('calcBollingerBands', () => {
  it('middle equals MA(20)', () => {
    const prices = makePrices(Array.from({ length: 20 }, (_, i) => 100 + i));
    const bb = calcBollingerBands(prices, 20);
    expect(bb.middle).toBeCloseTo(calcMA(prices, 20));
  });

  it('upper > middle > lower', () => {
    const prices = makePrices(Array.from({ length: 25 }, (_, i) => 100 + Math.sin(i) * 5));
    const bb = calcBollingerBands(prices, 20);
    expect(bb.upper).toBeGreaterThan(bb.middle);
    expect(bb.middle).toBeGreaterThan(bb.lower);
  });

  it('bands collapse when all prices are equal', () => {
    const prices = makePrices(Array.from({ length: 20 }, () => 100));
    const bb = calcBollingerBands(prices, 20);
    expect(bb.upper).toBe(100);
    expect(bb.lower).toBe(100);
  });
});

// ── Signal detectors ────────────────────────────────────────

describe('detectRsiOversold', () => {
  it('returns 1 when RSI < 30', () => expect(detectRsiOversold(25)).toBe(1));
  it('returns 0 when RSI >= 30', () => expect(detectRsiOversold(30)).toBe(0));
  it('returns 0 when RSI = 50', () => expect(detectRsiOversold(50)).toBe(0));
});

describe('detectRsiOverbought', () => {
  it('returns -1 when RSI > 70', () => expect(detectRsiOverbought(75)).toBe(-1));
  it('returns 0 when RSI <= 70', () => expect(detectRsiOverbought(70)).toBe(0));
});

describe('detectMacdGoldenCross', () => {
  it('detects golden cross', () => {
    expect(detectMacdGoldenCross({ dif: 1, macd: 0.5 }, { dif: 0.3, macd: 0.5 })).toBe(1);
  });
  it('returns 0 when no cross', () => {
    expect(detectMacdGoldenCross({ dif: 1, macd: 0.5 }, { dif: 0.8, macd: 0.5 })).toBe(0);
  });
});

describe('detectMacdDeathCross', () => {
  it('detects death cross', () => {
    expect(detectMacdDeathCross({ dif: 0.3, macd: 0.5 }, { dif: 0.7, macd: 0.5 })).toBe(-1);
  });
  it('returns 0 when no cross', () => {
    expect(detectMacdDeathCross({ dif: 0.3, macd: 0.5 }, { dif: 0.2, macd: 0.5 })).toBe(0);
  });
});

describe('detectMaBreakout60', () => {
  it('returns 1 when close > MA60 and volume surge', () => {
    // 60 prices with last one above MA60
    const prices = makePrices([
      ...Array.from({ length: 59 }, () => 100),
      120, // last close well above MA60 (~100.34)
    ]);
    const volumes = [
      ...Array.from({ length: 19 }, () => 1000),
      2000, // 2x average → > 1.5x
    ];
    expect(detectMaBreakout60(prices, volumes)).toBe(1);
  });

  it('returns 0 when insufficient data', () => {
    expect(detectMaBreakout60(makePrices([100]), [1000])).toBe(0);
  });

  it('returns 0 when close below MA60', () => {
    const prices = makePrices(Array.from({ length: 60 }, () => 100));
    const volumes = Array.from({ length: 20 }, () => 1000);
    expect(detectMaBreakout60(prices, volumes)).toBe(0);
  });
});

describe('detectMaBreakdown60', () => {
  it('returns -1 when close < MA60 and volume surge', () => {
    const prices = makePrices([
      ...Array.from({ length: 59 }, () => 100),
      80,
    ]);
    const volumes = [
      ...Array.from({ length: 19 }, () => 1000),
      2000,
    ];
    expect(detectMaBreakdown60(prices, volumes)).toBe(-1);
  });

  it('returns 0 when volume not elevated', () => {
    const prices = makePrices([
      ...Array.from({ length: 59 }, () => 100),
      80,
    ]);
    const volumes = Array.from({ length: 20 }, () => 1000);
    expect(detectMaBreakdown60(prices, volumes)).toBe(0);
  });
});

describe('detectKdLowCross', () => {
  it('detects bullish KD cross in oversold zone', () => {
    expect(
      detectKdLowCross({ k: 15, d: 12 }, { k: 10, d: 12 }),
    ).toBe(1);
  });

  it('returns 0 when K > 20 even if cross', () => {
    expect(
      detectKdLowCross({ k: 25, d: 22 }, { k: 18, d: 22 }),
    ).toBe(0);
  });

  it('returns 0 when no cross', () => {
    expect(
      detectKdLowCross({ k: 15, d: 18 }, { k: 12, d: 18 }),
    ).toBe(0);
  });
});

describe('detectBbLowerTouch', () => {
  it('returns 1 when close touches lower band', () => {
    expect(detectBbLowerTouch(95, { lower: 95 })).toBe(1);
  });
  it('returns 1 when close below lower band', () => {
    expect(detectBbLowerTouch(90, { lower: 95 })).toBe(1);
  });
  it('returns 0 when close above lower band', () => {
    expect(detectBbLowerTouch(96, { lower: 95 })).toBe(0);
  });
});
