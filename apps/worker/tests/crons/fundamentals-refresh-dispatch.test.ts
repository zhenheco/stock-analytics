import { describe, expect, it } from 'vitest';
import indexTs from '../../src/index.ts?raw';

describe('slice 4 cron wiring', () => {
  it('keeps the archived scheduled() guard wired to runFundamentalsRefresh', () => {
    expect(indexTs).toContain(
      "import { runFundamentalsRefresh } from './crons/fundamentals-refresh'",
    );
    expect(indexTs).toMatch(/event\.cron === '50 5 \* \* 1-5'/);
    expect(indexTs).toMatch(/ctx\.waitUntil\(runFundamentalsRefresh\(env\)\)/);
  });
});
