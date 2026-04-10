// ============================================================
// Chips (institutional flow) signal detectors
// ============================================================

export interface PriceRow {
  close: number;
  volume: number;
  foreign_buy: number | null;
  trust_buy: number | null;
  dealer_buy: number | null;
  margin_balance: number | null;
}

/**
 * Foreign investors net buy for 3 consecutive days.
 * Rows must be ordered oldest → newest.
 */
export function detectForeignBuy3d(rows: PriceRow[]): number {
  if (rows.length < 3) return 0;
  const last3 = rows.slice(-3);
  return last3.every((r) => r.foreign_buy !== null && r.foreign_buy > 0) ? 1 : 0;
}

/**
 * Foreign investors net sell for 3 consecutive days.
 */
export function detectForeignSell3d(rows: PriceRow[]): number {
  if (rows.length < 3) return 0;
  const last3 = rows.slice(-3);
  return last3.every((r) => r.foreign_buy !== null && r.foreign_buy < 0) ? -1 : 0;
}

/**
 * Investment trust net buy for 5 consecutive days.
 */
export function detectTrustBuy5d(rows: PriceRow[]): number {
  if (rows.length < 5) return 0;
  const last5 = rows.slice(-5);
  return last5.every((r) => r.trust_buy !== null && r.trust_buy > 0) ? 1 : 0;
}

/**
 * Dealer self-buy exceeds threshold (>= 500 lots).
 * Uses the latest row only.
 */
export function detectDealerSelfBuy(rows: PriceRow[], threshold = 500): number {
  if (rows.length === 0) return 0;
  const latest = rows[rows.length - 1]!;
  return latest.dealer_buy !== null && latest.dealer_buy >= threshold ? 1 : 0;
}

/**
 * Chip concentration: cumulative foreign_buy + trust_buy over last 5 days is positive.
 */
export function detectChipConcentration(rows: PriceRow[]): number {
  if (rows.length < 5) return 0;
  const last5 = rows.slice(-5);
  let cumulative = 0;
  for (const r of last5) {
    cumulative += (r.foreign_buy ?? 0) + (r.trust_buy ?? 0);
  }
  return cumulative > 0 ? 1 : 0;
}

/**
 * Margin increase warning: margin balance up >10% over 5 days while price is flat.
 * "Flat" = |price change| < 2%.
 */
export function detectMarginIncreaseWarn(rows: PriceRow[]): number {
  if (rows.length < 5) return 0;
  const oldest = rows[rows.length - 5]!;
  const latest = rows[rows.length - 1]!;

  if (
    oldest.margin_balance === null ||
    latest.margin_balance === null ||
    oldest.margin_balance === 0
  ) {
    return 0;
  }

  const marginChange = (latest.margin_balance - oldest.margin_balance) / oldest.margin_balance;
  const priceChange = Math.abs(latest.close - oldest.close) / oldest.close;

  return marginChange > 0.1 && priceChange < 0.02 ? -1 : 0;
}
