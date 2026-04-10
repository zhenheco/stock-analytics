import { describe, it, expect } from 'vitest';
import {
  detectForeignBuy3d,
  detectForeignSell3d,
  detectTrustBuy5d,
  detectDealerSelfBuy,
  detectChipConcentration,
  detectMarginIncreaseWarn,
  type PriceRow,
} from '../../src/signals/chips';

function makeRow(overrides: Partial<PriceRow> = {}): PriceRow {
  return {
    close: 100,
    volume: 10000,
    foreign_buy: 0,
    trust_buy: 0,
    dealer_buy: 0,
    margin_balance: 10000,
    ...overrides,
  };
}

describe('detectForeignBuy3d', () => {
  it('returns 1 when foreign_buy > 0 for 3 consecutive days', () => {
    const rows = [
      makeRow({ foreign_buy: 100 }),
      makeRow({ foreign_buy: 200 }),
      makeRow({ foreign_buy: 50 }),
    ];
    expect(detectForeignBuy3d(rows)).toBe(1);
  });

  it('returns 0 when one day is negative', () => {
    const rows = [
      makeRow({ foreign_buy: 100 }),
      makeRow({ foreign_buy: -50 }),
      makeRow({ foreign_buy: 200 }),
    ];
    expect(detectForeignBuy3d(rows)).toBe(0);
  });

  it('returns 0 when null values present', () => {
    const rows = [
      makeRow({ foreign_buy: 100 }),
      makeRow({ foreign_buy: null }),
      makeRow({ foreign_buy: 200 }),
    ];
    expect(detectForeignBuy3d(rows)).toBe(0);
  });

  it('returns 0 when insufficient data', () => {
    expect(detectForeignBuy3d([makeRow({ foreign_buy: 100 })])).toBe(0);
  });

  it('only considers last 3 rows from longer array', () => {
    const rows = [
      makeRow({ foreign_buy: -100 }),
      makeRow({ foreign_buy: 50 }),
      makeRow({ foreign_buy: 100 }),
      makeRow({ foreign_buy: 200 }),
    ];
    expect(detectForeignBuy3d(rows)).toBe(1);
  });
});

describe('detectForeignSell3d', () => {
  it('returns -1 when foreign_buy < 0 for 3 days', () => {
    const rows = [
      makeRow({ foreign_buy: -100 }),
      makeRow({ foreign_buy: -200 }),
      makeRow({ foreign_buy: -50 }),
    ];
    expect(detectForeignSell3d(rows)).toBe(-1);
  });

  it('returns 0 when one day positive', () => {
    const rows = [
      makeRow({ foreign_buy: -100 }),
      makeRow({ foreign_buy: 50 }),
      makeRow({ foreign_buy: -200 }),
    ];
    expect(detectForeignSell3d(rows)).toBe(0);
  });
});

describe('detectTrustBuy5d', () => {
  it('returns 1 when trust_buy > 0 for 5 consecutive days', () => {
    const rows = Array.from({ length: 5 }, () => makeRow({ trust_buy: 100 }));
    expect(detectTrustBuy5d(rows)).toBe(1);
  });

  it('returns 0 when one day is zero', () => {
    const rows = Array.from({ length: 5 }, (_, i) =>
      makeRow({ trust_buy: i === 2 ? 0 : 100 }),
    );
    expect(detectTrustBuy5d(rows)).toBe(0);
  });

  it('returns 0 when insufficient data', () => {
    const rows = Array.from({ length: 3 }, () => makeRow({ trust_buy: 100 }));
    expect(detectTrustBuy5d(rows)).toBe(0);
  });
});

describe('detectDealerSelfBuy', () => {
  it('returns 1 when dealer_buy >= threshold', () => {
    expect(detectDealerSelfBuy([makeRow({ dealer_buy: 500 })])).toBe(1);
    expect(detectDealerSelfBuy([makeRow({ dealer_buy: 1000 })])).toBe(1);
  });

  it('returns 0 when dealer_buy < threshold', () => {
    expect(detectDealerSelfBuy([makeRow({ dealer_buy: 499 })])).toBe(0);
  });

  it('returns 0 for null', () => {
    expect(detectDealerSelfBuy([makeRow({ dealer_buy: null })])).toBe(0);
  });

  it('returns 0 for empty array', () => {
    expect(detectDealerSelfBuy([])).toBe(0);
  });

  it('supports custom threshold', () => {
    expect(detectDealerSelfBuy([makeRow({ dealer_buy: 200 })], 200)).toBe(1);
  });
});

describe('detectChipConcentration', () => {
  it('returns 1 when cumulative foreign+trust is positive over 5 days', () => {
    const rows = Array.from({ length: 5 }, () =>
      makeRow({ foreign_buy: 100, trust_buy: 50 }),
    );
    expect(detectChipConcentration(rows)).toBe(1);
  });

  it('returns 0 when cumulative is negative', () => {
    const rows = Array.from({ length: 5 }, () =>
      makeRow({ foreign_buy: -200, trust_buy: 50 }),
    );
    expect(detectChipConcentration(rows)).toBe(0);
  });

  it('treats null as 0', () => {
    const rows = Array.from({ length: 5 }, () =>
      makeRow({ foreign_buy: null, trust_buy: 100 }),
    );
    expect(detectChipConcentration(rows)).toBe(1);
  });

  it('returns 0 when insufficient data', () => {
    expect(detectChipConcentration([makeRow()])).toBe(0);
  });
});

describe('detectMarginIncreaseWarn', () => {
  it('returns -1 when margin up >10% and price flat', () => {
    const rows = [
      makeRow({ margin_balance: 10000, close: 100 }),
      makeRow({ margin_balance: 10500, close: 100.5 }),
      makeRow({ margin_balance: 10800, close: 100.3 }),
      makeRow({ margin_balance: 10900, close: 99.8 }),
      makeRow({ margin_balance: 11100, close: 100.1 }),
    ];
    expect(detectMarginIncreaseWarn(rows)).toBe(-1);
  });

  it('returns 0 when margin up but price also moved', () => {
    const rows = [
      makeRow({ margin_balance: 10000, close: 100 }),
      makeRow({ margin_balance: 10500, close: 102 }),
      makeRow({ margin_balance: 10800, close: 104 }),
      makeRow({ margin_balance: 10900, close: 106 }),
      makeRow({ margin_balance: 11100, close: 108 }),
    ];
    expect(detectMarginIncreaseWarn(rows)).toBe(0);
  });

  it('returns 0 when margin did not increase enough', () => {
    const rows = [
      makeRow({ margin_balance: 10000, close: 100 }),
      makeRow({ margin_balance: 10100, close: 100 }),
      makeRow({ margin_balance: 10200, close: 100 }),
      makeRow({ margin_balance: 10300, close: 100 }),
      makeRow({ margin_balance: 10500, close: 100 }),
    ];
    expect(detectMarginIncreaseWarn(rows)).toBe(0);
  });

  it('returns 0 when null margin', () => {
    const rows = Array.from({ length: 5 }, () =>
      makeRow({ margin_balance: null }),
    );
    expect(detectMarginIncreaseWarn(rows)).toBe(0);
  });

  it('returns 0 when insufficient data', () => {
    expect(detectMarginIncreaseWarn([makeRow()])).toBe(0);
  });
});
