import { describe, expect, it } from 'vitest';
import wranglerToml from '../../wrangler.toml?raw';
import indexTs from '../../src/index.ts?raw';

describe('slice 4 cron wiring', () => {
  it('registers the 50 5 * * 1-5 trigger in wrangler.toml', () => {
    expect(wranglerToml).toContain('"50 5 * * 1-5"');
  });

  it('dispatches the trigger to runFundamentalsRefresh in scheduled()', () => {
    expect(indexTs).toContain(
      "import { runFundamentalsRefresh } from './crons/fundamentals-refresh'",
    );
    expect(indexTs).toMatch(/event\.cron === '50 5 \* \* 1-5'/);
    expect(indexTs).toMatch(/ctx\.waitUntil\(runFundamentalsRefresh\(env\)\)/);
  });
});
