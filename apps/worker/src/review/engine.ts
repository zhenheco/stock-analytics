import type { Env } from '../env';
import { generateProposals } from './proposer';
import { pushWeightProposals } from './discord-push';

/**
 * Main orchestrator for the weekly weight review.
 * Triggered by Sunday 20:00 TPE cron.
 *
 * 1. Analyze last 7 days of closed positions (via generateProposals -> analyzer)
 * 2. Generate Bayesian weight update proposals
 * 3. Push summary to Discord for user approval
 */
export async function runWeightReview(env: Env): Promise<void> {
  console.log('[weight-review] start');
  const proposals = await generateProposals(env.DB);
  await pushWeightProposals(env, proposals);
  console.log(`[weight-review] ${proposals.length} proposals generated`);
}
