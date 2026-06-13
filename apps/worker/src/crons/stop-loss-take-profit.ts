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

export interface PositionReviewResult {
  triggered: number;
  alerted: number;
}

interface EligibleSymbolRow {
  symbol: string;
  name: string | null;
}

type InvalidationRule = 'revenue' | 'gross_margin' | 'valuation';

interface RuleHit {
  rule: InvalidationRule;
  detail: string;
}

const VALUATION_WINDOW_DAYS = 1095;
const VALUATION_MIN_ROWS = 252;

async function loadEligibleSymbols(db: D1Database): Promise<EligibleSymbolRow[]> {
  const rows = await db
    .prepare(
      `SELECT s.symbol AS symbol, u.name AS name
         FROM (
           SELECT DISTINCT symbol FROM paper_positions WHERE qty > 0
           UNION
           SELECT w.symbol
             FROM watchlist w
            WHERE (
              SELECT r.action FROM recommendations r
               WHERE r.symbol = w.symbol
               ORDER BY r.id DESC LIMIT 1
            ) = 'buy'
         ) s
         LEFT JOIN universe u ON u.symbol = s.symbol
        ORDER BY s.symbol`,
    )
    .all<EligibleSymbolRow>();
  return rows.results;
}

async function checkRevenueRule(db: D1Database, symbol: string): Promise<RuleHit | null> {
  const rows = await db
    .prepare(
      `SELECT month, revenue_yoy FROM fundamentals_monthly
        WHERE symbol = ? AND revenue_yoy IS NOT NULL
        ORDER BY month DESC LIMIT 2`,
    )
    .bind(symbol)
    .all<{ month: string; revenue_yoy: number }>();
  if (rows.results.length < 2) return null;

  const [m0, m1] = rows.results;
  if (m0!.revenue_yoy < 0 && m1!.revenue_yoy < 0) {
    return {
      rule: 'revenue',
      detail: `月營收 YoY 連 2 月轉負（${m1!.month}: ${(m1!.revenue_yoy * 100).toFixed(1)}%, ${m0!.month}: ${(m0!.revenue_yoy * 100).toFixed(1)}%）`,
    };
  }

  return null;
}

async function checkGrossMarginRule(db: D1Database, symbol: string): Promise<RuleHit | null> {
  const rows = await db
    .prepare(
      `SELECT quarter, gross_margin FROM fundamentals_quarterly
        WHERE symbol = ? AND gross_margin IS NOT NULL
        ORDER BY quarter DESC LIMIT 3`,
    )
    .bind(symbol)
    .all<{ quarter: string; gross_margin: number }>();
  if (rows.results.length < 3) return null;

  const [q0, q1, q2] = rows.results;
  if (q0!.gross_margin < q1!.gross_margin && q1!.gross_margin < q2!.gross_margin) {
    return {
      rule: 'gross_margin',
      detail: `毛利率連 2 季下滑（${q2!.quarter}: ${(q2!.gross_margin * 100).toFixed(1)}% → ${q1!.quarter}: ${(q1!.gross_margin * 100).toFixed(1)}% → ${q0!.quarter}: ${(q0!.gross_margin * 100).toFixed(1)}%）`,
    };
  }

  return null;
}

async function checkValuationRule(db: D1Database, symbol: string): Promise<RuleHit | null> {
  const rows = await db
    .prepare(
      `SELECT per, date FROM valuation_daily
        WHERE symbol = ?
          AND per IS NOT NULL
          AND date >= date((SELECT MAX(date) FROM valuation_daily WHERE symbol = ?), ?)
        ORDER BY date DESC`,
    )
    .bind(symbol, symbol, `-${VALUATION_WINDOW_DAYS} days`)
    .all<{ per: number; date: string }>();
  const pers = rows.results.map((row) => row.per);
  if (pers.length < VALUATION_MIN_ROWS) return null;

  const currentPer = pers[0]!;
  const sorted = [...pers].sort((a, b) => a - b);
  const rank = Math.ceil(0.9 * sorted.length);
  const p90 = sorted[Math.min(Math.max(rank, 1), sorted.length) - 1]!;
  if (currentPer > p90) {
    return {
      rule: 'valuation',
      detail: `PER ${currentPer.toFixed(2)} 高於自身 3 年 90 百分位 ${p90.toFixed(2)}`,
    };
  }

  return null;
}

async function evaluateInvalidationRules(db: D1Database, symbol: string): Promise<RuleHit[]> {
  const hits: RuleHit[] = [];
  const revenue = await checkRevenueRule(db, symbol);
  if (revenue) hits.push(revenue);
  const grossMargin = await checkGrossMarginRule(db, symbol);
  if (grossMargin) hits.push(grossMargin);
  const valuation = await checkValuationRule(db, symbol);
  if (valuation) hits.push(valuation);
  return hits;
}

async function filterUndedupedHits(
  db: D1Database,
  symbol: string,
  hits: RuleHit[],
): Promise<RuleHit[]> {
  const fresh: RuleHit[] = [];
  for (const hit of hits) {
    const recent = await db
      .prepare(
        `SELECT 1 FROM decision_log
          WHERE symbol = ?
            AND action = 'invalidation_alert'
            AND reason_code = ?
            AND created_at > datetime('now', '-7 days')
          LIMIT 1`,
      )
      .bind(symbol, `invalidation:${hit.rule}`)
      .first<{ '1': number }>();
    if (!recent) fresh.push(hit);
  }
  return fresh;
}

async function sendInvalidationAlert(
  env: Env,
  row: EligibleSymbolRow,
  hits: RuleHit[],
): Promise<void> {
  const thesisRow = await env.DB
    .prepare(
      `SELECT thesis FROM recommendations
        WHERE symbol = ? ORDER BY id DESC LIMIT 1`,
    )
    .bind(row.symbol)
    .first<{ thesis: string | null }>();
  const ruleLabel: Record<InvalidationRule, string> = {
    revenue: '月營收',
    gross_margin: '毛利率',
    valuation: '估值',
  };
  const fields = hits.map((hit) => ({
    name: `失效規則 · ${ruleLabel[hit.rule]}`,
    value: hit.detail,
    inline: false,
  }));
  fields.push({
    name: '原投資論點',
    value: thesisRow?.thesis ?? '（無紀錄）',
    inline: false,
  });

  const response = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      embeds: [
        {
          title: '⚠️ 持倉論點失效警示',
          description: `${row.symbol} ${row.name ?? ''}`.trim(),
          color: 0xf1c40f,
          fields,
          footer: { text: DISCORD_REPLY_DISCLAIMER },
          timestamp: new Date().toISOString(),
        },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`position-review webhook failed: ${response.status}`);
  }
}

async function recordInvalidationDecisions(
  db: D1Database,
  symbol: string,
  hits: RuleHit[],
): Promise<void> {
  const statements = hits.map((hit) =>
    db
      .prepare(
        `INSERT INTO decision_log (symbol, action, reason_code, reason_text, actor)
         VALUES (?, 'invalidation_alert', ?, ?, 'cron')`,
      )
      .bind(symbol, `invalidation:${hit.rule}`, hit.detail),
  );
  await db.batch(statements);
}

export async function runPositionReview(env: Env): Promise<PositionReviewResult> {
  const slTp = await runStopLossTakeProfit(env);

  let alerted = 0;
  const symbols = await loadEligibleSymbols(env.DB);
  for (const row of symbols) {
    const hits = await evaluateInvalidationRules(env.DB, row.symbol);
    if (hits.length === 0) continue;

    const fresh = await filterUndedupedHits(env.DB, row.symbol, hits);
    if (fresh.length === 0) continue;

    try {
      await sendInvalidationAlert(env, row, fresh);
      await recordInvalidationDecisions(env.DB, row.symbol, fresh);
      alerted += 1;
    } catch (err) {
      console.error(`[position-review] alert failed for ${row.symbol}`, err);
    }
  }

  return { triggered: slTp.triggered, alerted };
}
