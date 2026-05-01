export interface FeeContext {
  feeRate: number;
  feeDiscount: number;
  feeMin: number;
  taxRateStock: number;
  taxRateEtf: number;
  dayTradeTaxDiscount: number;
  slippageBps: number;
}

export interface FeeCalcInput {
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  securityType: 'stock' | 'etf' | 'etn' | 'index';
  isDayTrade?: boolean;
}

interface PolicyRow {
  key: string;
  value: string;
}

const DEFAULT_FEE_CONTEXT: FeeContext = {
  feeRate: 0.001425,
  feeDiscount: 0.5,
  feeMin: 20,
  taxRateStock: 0.003,
  taxRateEtf: 0.001,
  dayTradeTaxDiscount: 0.5,
  slippageBps: 5,
};

function roundTo2(value: number): number {
  return Math.round(value * 100) / 100;
}

function parsePolicyNumber(
  rows: Map<string, string>,
  policyKey: string,
  fallback: number,
): number {
  const raw = rows.get(policyKey);
  if (raw == null) {
    return fallback;
  }

  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function resolveTaxRate(
  securityType: FeeCalcInput['securityType'],
  ctx: FeeContext,
): number {
  if (securityType === 'stock') {
    return ctx.taxRateStock;
  }
  return ctx.taxRateEtf;
}

export async function loadFeeContext(db: D1Database): Promise<FeeContext> {
  const result = await db
    .prepare(
      `SELECT key, value
       FROM replacement_policy
       WHERE key IN (
         'fee_rate',
         'fee_discount',
         'fee_min',
         'tax_rate_stock',
         'tax_rate_etf',
         'day_trade_tax_discount',
         'slippage_bps'
       )`,
    )
    .all<PolicyRow>();

  const rows = new Map(result.results.map((row) => [row.key, row.value]));

  return {
    feeRate: parsePolicyNumber(rows, 'fee_rate', DEFAULT_FEE_CONTEXT.feeRate),
    feeDiscount: parsePolicyNumber(rows, 'fee_discount', DEFAULT_FEE_CONTEXT.feeDiscount),
    feeMin: parsePolicyNumber(rows, 'fee_min', DEFAULT_FEE_CONTEXT.feeMin),
    taxRateStock: parsePolicyNumber(rows, 'tax_rate_stock', DEFAULT_FEE_CONTEXT.taxRateStock),
    taxRateEtf: parsePolicyNumber(rows, 'tax_rate_etf', DEFAULT_FEE_CONTEXT.taxRateEtf),
    dayTradeTaxDiscount: parsePolicyNumber(
      rows,
      'day_trade_tax_discount',
      DEFAULT_FEE_CONTEXT.dayTradeTaxDiscount,
    ),
    slippageBps: parsePolicyNumber(rows, 'slippage_bps', DEFAULT_FEE_CONTEXT.slippageBps),
  };
}

export function calcFee(
  input: FeeCalcInput,
  ctx: FeeContext,
): { fee: number; tax: number; total: number } {
  const turnover = input.qty * input.price;
  const rawFee = turnover * ctx.feeRate * ctx.feeDiscount;
  const fee = roundTo2(Math.max(rawFee, ctx.feeMin));

  let tax = 0;
  if (input.side === 'sell') {
    const baseTaxRate = resolveTaxRate(input.securityType, ctx);
    const effectiveTaxRate = input.isDayTrade
      ? baseTaxRate * ctx.dayTradeTaxDiscount
      : baseTaxRate;
    tax = roundTo2(turnover * effectiveTaxRate);
  }

  const total = input.side === 'buy'
    ? roundTo2(turnover + fee)
    : roundTo2(turnover - fee - tax);

  return {
    fee,
    tax,
    total,
  };
}
