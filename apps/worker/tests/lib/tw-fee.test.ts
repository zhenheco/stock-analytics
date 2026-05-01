import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { calcFee, loadFeeContext } from '../../src/lib/tw-fee';

describe('tw-fee', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM replacement_policy;`);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_rate', '0.001425')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_discount', '0.5')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_min', '20')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('tax_rate_stock', '0.003')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('tax_rate_etf', '0.001')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('day_trade_tax_discount', '0.5')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('slippage_bps', '5')`),
    ]);
  });

  it('loads fee context from replacement_policy', async () => {
    const ctx = await loadFeeContext(env.DB);

    expect(ctx).toEqual({
      feeRate: 0.001425,
      feeDiscount: 0.5,
      feeMin: 20,
      taxRateStock: 0.003,
      taxRateEtf: 0.001,
      dayTradeTaxDiscount: 0.5,
      slippageBps: 5,
    });
  });

  it('applies fee minimum 20 on small buy orders', async () => {
    const ctx = await loadFeeContext(env.DB);

    expect(
      calcFee(
        { side: 'buy', qty: 100, price: 10, securityType: 'stock' },
        ctx,
      ),
    ).toEqual({
      fee: 20,
      tax: 0,
      total: 1020,
    });
  });

  it('uses stock tax rate on regular sell orders', async () => {
    const ctx = await loadFeeContext(env.DB);

    expect(
      calcFee(
        { side: 'sell', qty: 1000, price: 100, securityType: 'stock' },
        ctx,
      ),
    ).toEqual({
      fee: 71.25,
      tax: 300,
      total: 99628.75,
    });
  });

  it('uses ETF 0.1% tax rate for ETF and ETN/index-like instruments', async () => {
    const ctx = await loadFeeContext(env.DB);

    expect(
      calcFee(
        { side: 'sell', qty: 100, price: 123, securityType: 'etf' },
        ctx,
      ),
    ).toEqual({
      fee: 20,
      tax: 12.3,
      total: 12267.7,
    });

    expect(
      calcFee(
        { side: 'sell', qty: 100, price: 123, securityType: 'etn' },
        ctx,
      ).tax,
    ).toBe(12.3);
    expect(
      calcFee(
        { side: 'sell', qty: 100, price: 123, securityType: 'index' },
        ctx,
      ).tax,
    ).toBe(12.3);
  });

  it('halves sell-side stock tax on day trade orders', async () => {
    const ctx = await loadFeeContext(env.DB);

    expect(
      calcFee(
        { side: 'sell', qty: 1000, price: 100, securityType: 'stock', isDayTrade: true },
        ctx,
      ),
    ).toEqual({
      fee: 71.25,
      tax: 150,
      total: 99778.75,
    });
  });

  it('scales fee above minimum for larger quantities', async () => {
    const ctx = await loadFeeContext(env.DB);

    expect(
      calcFee(
        { side: 'buy', qty: 2000, price: 80, securityType: 'stock' },
        ctx,
      ),
    ).toEqual({
      fee: 114,
      tax: 0,
      total: 160114,
    });
  });
});
