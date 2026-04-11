import type { Env } from '../env';
import { approveWeightProposals, rejectWeightProposals } from '../review/approval';

function hexToBuffer(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes.buffer;
}

async function verifyDiscordSignature(
  request: Request,
  publicKey: string,
): Promise<{ valid: boolean; body: string }> {
  const signature = request.headers.get('x-signature-ed25519');
  const timestamp = request.headers.get('x-signature-timestamp');
  if (!signature || !timestamp) return { valid: false, body: '' };

  const body = await request.text();
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      hexToBuffer(publicKey),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const valid = await crypto.subtle.verify(
      'Ed25519',
      key,
      hexToBuffer(signature),
      new TextEncoder().encode(timestamp + body),
    );
    return { valid, body };
  } catch {
    return { valid: false, body };
  }
}

interface DiscordInteraction {
  type: number;
  data?: {
    custom_id?: string;
  };
}

async function processButtonClick(
  db: D1Database,
  customId: string,
): Promise<void> {
  // Parse custom_id: rate_{recId}_{rating} or sim_{recId} or reject_{recId}
  const rateParts = customId.match(/^rate_(\d+)_(\d+)$/);
  if (rateParts) {
    const recId = parseInt(rateParts[1]!, 10);
    const rating = parseInt(rateParts[2]!, 10);
    await db
      .prepare(
        'INSERT INTO feedback (recommendation_id, user_rating, action) VALUES (?, ?, ?)',
      )
      .bind(recId, rating, 'rate')
      .run();
    return;
  }

  const simParts = customId.match(/^sim_(\d+)$/);
  if (simParts) {
    const recId = parseInt(simParts[1]!, 10);
    await db
      .prepare(
        'INSERT INTO feedback (recommendation_id, user_rating, action) VALUES (?, ?, ?)',
      )
      .bind(recId, null, 'simulate')
      .run();
    return;
  }

  const rejectParts = customId.match(/^reject_(\d+)$/);
  if (rejectParts) {
    const recId = parseInt(rejectParts[1]!, 10);
    await db
      .prepare(
        'INSERT INTO feedback (recommendation_id, user_rating, action) VALUES (?, ?, ?)',
      )
      .bind(recId, null, 'reject')
      .run();
    return;
  }

  // Weight review approval/rejection
  if (customId === 'approve_weights_all') {
    const count = await approveWeightProposals(db);
    console.log(`[weight-review] approved ${count} proposals`);
    return;
  }

  if (customId === 'reject_weights_all') {
    const count = await rejectWeightProposals(db);
    console.log(`[weight-review] rejected ${count} proposals`);
    return;
  }
}

export async function handleInteraction(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const { valid, body } = await verifyDiscordSignature(request, env.DISCORD_PUBLIC_KEY);
  if (!valid) {
    return new Response('invalid request signature', { status: 401 });
  }

  let interaction: DiscordInteraction;
  try {
    interaction = JSON.parse(body) as DiscordInteraction;
  } catch {
    return new Response('malformed json', { status: 400 });
  }

  // PING (type 1) — Discord sends this to verify endpoint
  if (interaction.type === 1) {
    return Response.json({ type: 1 });
  }

  // MESSAGE_COMPONENT (type 3) — button clicks
  if (interaction.type === 3) {
    const customId = interaction.data?.custom_id;
    if (customId) {
      ctx.waitUntil(processButtonClick(env.DB, customId));
    }
    // Respond with DEFERRED_UPDATE_MESSAGE (type 6)
    return Response.json({ type: 6 });
  }

  return new Response('unknown interaction type', { status: 400 });
}

// Exported for testing
export { verifyDiscordSignature, processButtonClick };
