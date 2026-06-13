import { describe, expect, it } from 'vitest';
import indexTs from '../src/index.ts?raw';

describe('scheduled dispatch - 06:45 UTC position review', () => {
  it('dispatches cron 45 6 * * 1-5 to runPositionReview', () => {
    expect(indexTs).toContain(
      "import { runPositionReview } from './crons/stop-loss-take-profit'",
    );
    expect(indexTs).toMatch(/event\.cron === '45 6 \* \* 1-5'/);
    expect(indexTs).toMatch(/ctx\.waitUntil\(runPositionReview\(env\)\)/);
    expect(indexTs).not.toMatch(/ctx\.waitUntil\(runStopLossTakeProfit\(env\)\)/);
  });
});
