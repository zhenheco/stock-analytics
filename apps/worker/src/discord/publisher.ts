import type { Env } from '../env';

interface RecommendationRow {
  id: number;
  symbol: string;
  action: string;
  star_rating: number;
  entry_low: number | null;
  entry_high: number | null;
  take_profit: number | null;
  stop_loss: number | null;
  operation: string | null;
  reasoning: string | null;
  risks: string | null;
  evidence_posts: string | null;
  triggered_signals: string | null;
  thesis: string | null;
  catalysts: string | null;
  invalidation_conditions: string | null;
}

interface WatchlistRow {
  name: string;
}

interface EvidencePost {
  source: string;
  url: string;
}

interface DiscordMessage {
  id: string;
}

const DISCORD_FIELD_VALUE_LIMIT = 1024;
const BIDI_CONTROL_CHARS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

function actionLabel(action: string): string {
  switch (action) {
    case 'buy':
      return '買進';
    case 'sell':
      return '賣出';
    case 'hold':
      return '持有';
    case 'watch':
      return '觀望';
    case 'reduce':
      return '減碼';
    default:
      return action;
  }
}

function actionColor(action: string): number {
  switch (action) {
    case 'buy':
      return 0x00ff00;
    case 'sell':
    case 'reduce':
      return 0xff0000;
    default:
      return 0xffaa00;
  }
}

function parseJsonArray<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function truncateFieldValue(value: string): string {
  if (value.length <= DISCORD_FIELD_VALUE_LIMIT) return value;
  const ellipsis = '…';
  const chars = Array.from(value).slice(0, DISCORD_FIELD_VALUE_LIMIT - ellipsis.length);
  while (`${chars.join('')}${ellipsis}`.length > DISCORD_FIELD_VALUE_LIMIT) {
    chars.pop();
  }
  return `${chars.join('')}${ellipsis}`;
}

function sanitizeLlmFieldValue(value: string): string {
  return value
    .replace(BIDI_CONTROL_CHARS, '')
    .replace(/[`[\]]/g, (char) => `\\${char}`);
}

function buildEmbed(
  rec: RecommendationRow,
  name: string,
): Record<string, unknown> {
  const stars = rec.star_rating;
  const filledStars = '\u2605'.repeat(Math.min(stars, 5));
  const emptyStars = '\u2606'.repeat(Math.max(5 - stars, 0));

  const risks = parseJsonArray<string>(rec.risks);
  const evidencePosts = parseJsonArray<EvidencePost>(rec.evidence_posts);

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [];
  const isV2 = rec.thesis !== null && rec.thesis !== undefined && rec.thesis.trim().length > 0;

  if (isV2) {
    const catalysts = parseJsonArray<string>(rec.catalysts);
    const invalidations = parseJsonArray<string>(rec.invalidation_conditions);

    fields.push({
      name: '投資論點',
      value: truncateFieldValue(sanitizeLlmFieldValue(rec.thesis!)),
    });
    fields.push({
      name: '催化劑',
      value: truncateFieldValue(
        catalysts.length > 0
          ? catalysts.map((c) => `• ${sanitizeLlmFieldValue(c)}`).join('\n')
          : '—',
      ),
    });
    fields.push({
      name: '買進區間',
      value: `${rec.entry_low ?? '—'} ~ ${rec.entry_high ?? '—'}`,
      inline: true,
    });
    fields.push({ name: '停損', value: `${rec.stop_loss ?? '—'}`, inline: true });
    fields.push({
      name: '失效條件',
      value: truncateFieldValue(
        invalidations.length > 0
          ? invalidations.map((c) => `• ${sanitizeLlmFieldValue(c)}`).join('\n')
          : '—',
      ),
    });
    if (rec.operation) {
      fields.push({ name: '操作方式', value: rec.operation });
    }
    if (risks.length > 0) {
      fields.push({ name: '風險', value: risks.join('\n') });
    }
  } else {
    const hasPriceTarget = rec.action === 'buy' || rec.action === 'sell';

    if (hasPriceTarget) {
      fields.push(
        {
          name: '建議區間',
          value: `${rec.entry_low ?? '—'} ~ ${rec.entry_high ?? '—'}`,
          inline: true,
        },
        { name: '停利', value: `${rec.take_profit ?? '—'}`, inline: true },
        { name: '停損', value: `${rec.stop_loss ?? '—'}`, inline: true },
      );
    }

    if (rec.operation) {
      fields.push({ name: '操作方式', value: rec.operation });
    }

    fields.push({
      name: '專家分析',
      value: rec.reasoning ? rec.reasoning.slice(0, 300) : '分析資料不足',
    });

    if (risks.length > 0) {
      fields.push({ name: '風險', value: risks.join('\n') });
    }
  }

  fields.push({
    name: '參考來源',
    value:
      evidencePosts.length > 0
        ? evidencePosts
            .slice(0, 5)
            .map((p) => `[${p.source}](${p.url})`)
            .join('\n')
        : '暫無相關資料',
  });

  return {
    embeds: [
      {
        title: `${rec.symbol} ${name} [${actionLabel(rec.action)}訊號 ${filledStars}${emptyStars}]`,
        color: actionColor(rec.action),
        fields,
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 1, label: '1', custom_id: `rate_${rec.id}_1` },
          { type: 2, style: 1, label: '2', custom_id: `rate_${rec.id}_2` },
          { type: 2, style: 1, label: '3', custom_id: `rate_${rec.id}_3` },
          { type: 2, style: 1, label: '4', custom_id: `rate_${rec.id}_4` },
          { type: 2, style: 1, label: '5', custom_id: `rate_${rec.id}_5` },
        ],
      },
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: '加入模擬倉', custom_id: `sim_${rec.id}` },
          { type: 2, style: 4, label: '爛推薦', custom_id: `reject_${rec.id}` },
        ],
      },
    ],
  };
}

export async function publishRecommendations(
  env: Env,
  session: 'pre_market' | 'post_market',
): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);

  const recs = await env.DB.prepare(
    `SELECT id, symbol, action, star_rating, entry_low, entry_high,
            take_profit, stop_loss, operation, reasoning, risks,
            evidence_posts, triggered_signals,
            thesis, catalysts, invalidation_conditions
     FROM recommendations
     WHERE session = ? AND datetime(created_at) > datetime(?) AND discord_message_id IS NULL
     ORDER BY star_rating DESC`,
  )
    .bind(session, today)
    .all<RecommendationRow>();

  for (const rec of recs.results) {
    const watchlistRow = await env.DB.prepare(
      'SELECT name FROM watchlist WHERE symbol = ?',
    )
      .bind(rec.symbol)
      .first<WatchlistRow>();

    const name = watchlistRow?.name ?? rec.symbol;
    const payload = buildEmbed(rec, name);

    const res = await fetch(env.DISCORD_WEBHOOK_URL + '?wait=true', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      console.error(`Discord webhook failed for rec ${rec.id}: ${res.status}`);
      continue;
    }

    const msg = (await res.json()) as DiscordMessage;

    await env.DB.prepare(
      'UPDATE recommendations SET discord_message_id = ? WHERE id = ?',
    )
      .bind(msg.id, rec.id)
      .run();
  }
}

// Exported for testing
export { buildEmbed };
export type { RecommendationRow };
