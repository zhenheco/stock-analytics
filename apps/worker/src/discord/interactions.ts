import type { Env } from '../env';
import { approveWeightProposals, rejectWeightProposals } from '../review/approval';
import { runOnboardingAnalysis } from '../onboarding';

interface CommandOption {
  name: string;
  value: string | number;
}

interface UniverseRow {
  symbol: string;
  name: string;
}

interface AliasRow {
  symbol: string;
}

async function resolveSymbol(
  db: D1Database,
  input: string,
): Promise<{ symbol: string; name: string } | null> {
  const trimmed = input.trim().toUpperCase();

  // Try direct universe lookup (by symbol number)
  const direct = await db
    .prepare('SELECT symbol, name FROM universe WHERE symbol = ? AND is_active = 1')
    .bind(trimmed)
    .first<UniverseRow>();
  if (direct) return direct;

  // Try alias lookup (by name, short name, etc.)
  const alias = await db
    .prepare(
      `SELECT u.symbol, u.name FROM stock_aliases sa
       JOIN universe u ON u.symbol = sa.symbol AND u.is_active = 1
       WHERE sa.alias = ? ORDER BY sa.confidence DESC LIMIT 1`,
    )
    .bind(input.trim())
    .first<UniverseRow>();
  if (alias) return alias;

  return null;
}

async function processTrackCommand(
  env: Env,
  ctx: ExecutionContext,
  input: string,
): Promise<string> {
  if (!input) {
    return '請輸入股票代號或名稱，例如：`/track 2330` 或 `/track 台積電`';
  }

  const resolved = await resolveSymbol(env.DB, input);
  if (!resolved) {
    return `找不到「${input}」對應的股票，請確認代號或名稱是否正確。`;
  }

  const existing = await env.DB
    .prepare('SELECT symbol FROM watchlist WHERE symbol = ?')
    .bind(resolved.symbol)
    .first<{ symbol: string }>();

  if (existing) {
    return `${resolved.symbol} ${resolved.name} 已在追蹤清單中。`;
  }

  await env.DB
    .prepare(
      `INSERT OR IGNORE INTO watchlist (symbol, name, is_pinned, confidence, added_reason_code, last_evidence_at)
       VALUES (?, ?, 0, 0.5, 'discord_track', CURRENT_TIMESTAMP)`,
    )
    .bind(resolved.symbol, resolved.name)
    .run();

  await env.DB
    .prepare(
      `INSERT INTO decision_log (symbol, action, reason_code, actor)
       VALUES (?, 'add', 'discord_track', 'discord')`,
    )
    .bind(resolved.symbol)
    .run();

  ctx.waitUntil(
    runOnboardingAnalysis(env, resolved.symbol).catch((err) => {
      console.error(`[onboarding] ${resolved.symbol} failed:`, err);
    }),
  );

  return `✅ 已將 **${resolved.symbol} ${resolved.name}** 加入追蹤清單！稍後會在頻道發布首份分析。`;
}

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
    name?: string;
    options?: CommandOption[];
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

  // APPLICATION_COMMAND (type 2) — slash commands
  if (interaction.type === 2) {
    const commandName = interaction.data?.name;
    if (commandName === 'track') {
      const stockInput =
        interaction.data?.options?.find((o) => o.name === 'stock')?.value ?? '';
      const message = await processTrackCommand(env, ctx, String(stockInput));
      return Response.json({
        type: 4,
        data: { content: message },
      });
    }
    return Response.json({
      type: 4,
      data: { content: '未知指令。' },
    });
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
export { verifyDiscordSignature, processButtonClick, processTrackCommand, resolveSymbol };
