import type { Env } from '../env';
import type { WeightProposal } from './bayesian';

interface DiscordMessage {
  id: string;
}

/**
 * Push weight proposals to Discord for user approval.
 * If no proposals, sends a "no changes" message.
 * Saves discord_message_id to each pending proposal.
 */
export async function pushWeightProposals(
  env: Env,
  proposals: WeightProposal[],
): Promise<void> {
  if (proposals.length === 0) {
    await fetch(env.DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        embeds: [
          {
            title: 'Weekly Weight Review',
            description: 'No weight changes this week — insufficient data or no significant drift.',
            color: 0x808080,
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    });
    return;
  }

  const rows = proposals.map(
    (p) =>
      `| ${p.signal_key} | ${p.current_weight} | ${p.proposed_weight} | ${p.hits} | ${p.misses} | ${p.reason} |`,
  );

  const table = [
    '| Signal | Current | Proposed | Hits | Misses | Reason |',
    '|--------|---------|----------|------|--------|--------|',
    ...rows,
  ].join('\n');

  const payload = {
    embeds: [
      {
        title: 'Weekly Weight Review',
        description: table,
        color: 0x00aaff,
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: 'Approve All',
            custom_id: 'approve_weights_all',
          },
          {
            type: 2,
            style: 4,
            label: 'Reject All',
            custom_id: 'reject_weights_all',
          },
        ],
      },
    ],
  };

  const res = await fetch(env.DISCORD_WEBHOOK_URL + '?wait=true', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    console.error(`[weight-review] Discord webhook failed: ${res.status}`);
    return;
  }

  const msg = (await res.json()) as DiscordMessage;

  // Save discord_message_id to all pending proposals
  const stmts = proposals.map((p) =>
    env.DB.prepare(
      `UPDATE weight_proposals SET discord_message_id = ?
       WHERE signal_key = ? AND status = 'pending' AND discord_message_id IS NULL`,
    ).bind(msg.id, p.signal_key),
  );

  if (stmts.length > 0) {
    await env.DB.batch(stmts);
  }
}
