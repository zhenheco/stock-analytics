import type { Env } from '../env';
import { openAutoPositions } from './positions';
import { runMarkToMarket } from './mark-to-market';

/**
 * Main simulation engine orchestrator.
 * Called by 14:40 TPE daily cron.
 */
export async function runSimulationEngine(env: Env): Promise<void> {
  console.log('[simulation] start');

  // 1. Open auto positions for today's recommendations
  const opened = await openAutoPositions(env.DB);
  console.log(`[simulation] opened ${opened} auto positions`);

  // 2. Run mark-to-market (checks TP/SL/timeout, takes snapshots)
  await runMarkToMarket(env.DB);

  console.log('[simulation] done');
}
