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

function actionLabel(action: string): string {
  switch (action) {
    case 'buy':
      return 'buy';
    case 'sell':
      return 'sell';
    case 'hold':
      return 'hold';
    case 'watch':
      return 'watch';
    default:
      return action;
  }
}

function actionColor(action: string): number {
  switch (action) {
    case 'buy':
      return 0x00ff00;
    case 'sell':
      return 0xff0000;
    default:
      return 0xffaa00;
  }
}

function buildEmbed(
  rec: RecommendationRow,
  name: string,
): Record<string, unknown> {
  const stars = rec.star_rating;
  const filledStars = '\u2605'.repeat(Math.min(stars, 5));
  const emptyStars = '\u2606'.repeat(Math.max(5 - stars, 0));

  const risks: string[] = rec.risks ? (JSON.parse(rec.risks) as string[]) : [];
  const evidencePosts: EvidencePost[] = rec.evidence_posts
    ? (JSON.parse(rec.evidence_posts) as EvidencePost[])
    : [];
  const triggeredSignals: string[] = rec.triggered_signals
    ? (JSON.parse(rec.triggered_signals) as string[])
    : [];

  return {
    embeds: [
      {
        title: `${rec.symbol} ${name} [${actionLabel(rec.action)}訊號 ${filledStars}${emptyStars}]`,
        color: actionColor(rec.action),
        fields: [
          {
            name: '建議區間',
            value: `${rec.entry_low ?? 'N/A'} ~ ${rec.entry_high ?? 'N/A'}`,
            inline: true,
          },
          { name: '停利', value: `${rec.take_profit ?? 'N/A'}`, inline: true },
          { name: '停損', value: `${rec.stop_loss ?? 'N/A'}`, inline: true },
          { name: '操作方式', value: rec.operation ?? 'N/A' },
          {
            name: '觸發訊號',
            value: triggeredSignals.length > 0 ? triggeredSignals.join(', ') : 'N/A',
          },
          {
            name: 'LLM 分析',
            value: rec.reasoning ? rec.reasoning.slice(0, 150) : 'N/A',
          },
          {
            name: '風險',
            value: risks.length > 0 ? risks.join('\n') : 'N/A',
          },
          {
            name: '參考來源',
            value:
              evidencePosts.length > 0
                ? evidencePosts
                    .slice(0, 5)
                    .map((p) => `[${p.source}](${p.url})`)
                    .join('\n')
                : 'N/A',
          },
        ],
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
            evidence_posts, triggered_signals
     FROM recommendations
     WHERE session = ? AND created_at > ? AND discord_message_id IS NULL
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
