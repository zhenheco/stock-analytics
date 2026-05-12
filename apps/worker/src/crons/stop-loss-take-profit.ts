import type { Env } from '../env';
import { DISCORD_REPLY_DISCLAIMER } from '../discord/candidate-actions';
import { executePaperSell } from '../lib/paper-account';

interface TriggerablePositionRow {
  symbol: string;
  user_id: string;
  qty: number;
  avg_cost: number;
  stop_loss_pct: number | null;
  take_profit_pct: number | null;
  name: string | null;
}

interface LatestPriceRow {
  close: number | null;
  date: string;
}

export interface StopLossTakeProfitResult {
  triggered: number;
}

function roundTo2(value: number): number {
  return Math.round(value * 100) / 100;
}

async function loadLatestPrice(
  db: D1Database,
  symbol: string,
): Promise<LatestPriceRow | null> {
  return db
    .prepare(
      `SELECT close, date
       FROM price_daily
       WHERE symbol = ?
       ORDER BY date DESC
       LIMIT 1`,
    )
    .bind(symbol)
    .first<LatestPriceRow>();
}

async function notifyTriggeredSell(
  env: Env,
  position: TriggerablePositionRow,
  triggerType: 'stop_loss' | 'take_profit',
  price: number,
  pnlPct: number,
  quoteDate: string,
  realizedPnl: number,
): Promise<void> {
  const title = triggerType === 'stop_loss' ? '🛑 收盤價模擬停損觸發' : '🎯 收盤價模擬停利觸發';
  const response = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      embeds: [
        {
          title,
          description: `${position.symbol} ${position.name ?? ''}`.trim(),
          color: triggerType === 'stop_loss' ? 0xe74c3c : 0x2ecc71,
          fields: [
            { name: '股數', value: `${position.qty}`, inline: true },
            { name: '成交價', value: `${roundTo2(price)}`, inline: true },
            { name: '價格來源', value: `收盤價 ${quoteDate}`, inline: true },
            { name: '未實現損益率', value: `${roundTo2(pnlPct * 100)}%`, inline: true },
            { name: '已實現損益', value: `${roundTo2(realizedPnl)}`, inline: true },
            { name: '觸發來源', value: triggerType, inline: true },
          ],
          footer: { text: DISCORD_REPLY_DISCLAIMER },
          timestamp: new Date().toISOString(),
        },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`stop-loss/take-profit webhook failed: ${response.status}`);
  }
}

export async function runStopLossTakeProfit(
  env: Env,
): Promise<StopLossTakeProfitResult> {
  const result = await env.DB
    .prepare(
      `SELECT
         p.symbol,
         p.user_id,
         p.qty,
         p.avg_cost,
         p.stop_loss_pct,
         p.take_profit_pct,
         u.name
       FROM paper_positions p
       LEFT JOIN universe u ON u.symbol = p.symbol
       WHERE p.stop_loss_pct IS NOT NULL
          OR p.take_profit_pct IS NOT NULL`,
    )
    .all<TriggerablePositionRow>();

  let triggered = 0;

  for (const position of result.results) {
    const latest = await loadLatestPrice(env.DB, position.symbol);
    if (!latest?.close || position.avg_cost <= 0) {
      continue;
    }

    const unrealizedPnlPct = (latest.close - position.avg_cost) / position.avg_cost;
    let triggerType: 'stop_loss' | 'take_profit' | null = null;

    if (
      position.stop_loss_pct != null &&
      unrealizedPnlPct <= position.stop_loss_pct
    ) {
      triggerType = 'stop_loss';
    } else if (
      position.take_profit_pct != null &&
      unrealizedPnlPct >= position.take_profit_pct
    ) {
      triggerType = 'take_profit';
    }

    if (!triggerType) {
      continue;
    }

    const sellResult = await executePaperSell(env, {
      userId: position.user_id,
      symbol: position.symbol,
      qty: position.qty,
      price: latest.close,
      source: triggerType,
      note: `${triggerType}:daily_close:${latest.date}`,
    });

    if (!sellResult.ok) {
      console.error(
        `[paper-cron] ${triggerType} sell failed for ${position.user_id}/${position.symbol}: ${sellResult.error}`,
      );
      continue;
    }

    triggered += 1;
    await notifyTriggeredSell(
      env,
      position,
      triggerType,
      latest.close,
      unrealizedPnlPct,
      latest.date,
      sellResult.realizedPnl,
    );
  }

  return { triggered };
}
