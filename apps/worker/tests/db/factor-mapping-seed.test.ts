import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { seedFactorMappingFromProfiles } from '../../src/db/factor-mapping';

describe('seedFactorMappingFromProfiles', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec('DELETE FROM sensitive_factor_mapping');
    await env.DB.exec('DELETE FROM stock_profile; DELETE FROM universe;');
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`,
      ),
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market) VALUES ('2317','鴻海','TWSE')`,
      ),
      env.DB.prepare(
        `INSERT INTO stock_profile (symbol, sensitive_factors, profile_source) VALUES ('2330','["ai_server_capex","us_chip_sanction"]','llm_structured')`,
      ),
      env.DB.prepare(
        `INSERT INTO stock_profile (symbol, sensitive_factors, profile_source) VALUES ('2317','["usd_twd","ai_server_capex"]','llm_structured')`,
      ),
    ]);
  });

  it('inserts mapping rows from stock_profile.sensitive_factors', async () => {
    const res = await seedFactorMappingFromProfiles(env.DB);
    expect(res.inserted).toBe(4);

    const rows = await env.DB
      .prepare(
        'SELECT factor_key, symbol FROM sensitive_factor_mapping ORDER BY factor_key, symbol',
      )
      .all<{ factor_key: string; symbol: string }>();

    expect(rows.results).toEqual([
      { factor_key: 'ai_server_capex', symbol: '2317' },
      { factor_key: 'ai_server_capex', symbol: '2330' },
      { factor_key: 'us_chip_sanction', symbol: '2330' },
      { factor_key: 'usd_twd', symbol: '2317' },
    ]);
  });

  it('is idempotent - second run inserts 0', async () => {
    await seedFactorMappingFromProfiles(env.DB);
    const res = await seedFactorMappingFromProfiles(env.DB);
    expect(res.inserted).toBe(0);
  });

  it('skips stocks with empty or null sensitive_factors', async () => {
    await env.DB
      .prepare(
        `INSERT INTO universe (symbol, name, market) VALUES ('9999','空','TWSE')`,
      )
      .run();
    await env.DB
      .prepare(
        `INSERT INTO stock_profile (symbol, sensitive_factors, profile_source) VALUES ('9999','[]','llm_structured')`,
      )
      .run();

    const res = await seedFactorMappingFromProfiles(env.DB);
    expect(res.inserted).toBe(4);
  });
});
