import type { Env } from '../env';
import { runOnboardingAnalysis } from '../onboarding';

interface UniverseRow {
  symbol: string;
  name: string;
}

interface WatchlistNameRow {
  name: string;
}

export async function resolveSymbol(
  db: D1Database,
  input: string,
): Promise<{ symbol: string; name: string } | null> {
  const trimmed = input.trim();
  const uppercased = trimmed.toUpperCase();

  const direct = await db
    .prepare('SELECT symbol, name FROM universe WHERE symbol = ? AND is_active = 1')
    .bind(uppercased)
    .first<UniverseRow>();
  if (direct) {
    return direct;
  }

  const exactName = await db
    .prepare('SELECT symbol, name FROM universe WHERE name = ? AND is_active = 1 LIMIT 1')
    .bind(trimmed)
    .first<UniverseRow>();
  if (exactName) {
    return exactName;
  }

  const alias = await db
    .prepare(
      `SELECT u.symbol, u.name
       FROM stock_aliases sa
       JOIN universe u ON u.symbol = sa.symbol AND u.is_active = 1
       WHERE sa.alias = ?
       ORDER BY sa.confidence DESC
       LIMIT 1`,
    )
    .bind(trimmed)
    .first<UniverseRow>();
  if (alias) {
    return alias;
  }

  return null;
}

export async function addToWatchlist(
  env: Env,
  ctx: ExecutionContext,
  input: string,
  reasonCode = 'discord_track',
): Promise<string> {
  if (!input.trim()) {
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
      `INSERT OR IGNORE INTO watchlist (
         symbol,
         name,
         is_pinned,
         confidence,
         added_reason_code,
         last_evidence_at
       ) VALUES (?, ?, 0, 0.5, ?, CURRENT_TIMESTAMP)`,
    )
    .bind(resolved.symbol, resolved.name, reasonCode)
    .run();

  await env.DB
    .prepare(
      `INSERT INTO decision_log (symbol, action, reason_code, actor)
       VALUES (?, 'add', ?, 'discord')`,
    )
    .bind(resolved.symbol, reasonCode)
    .run();

  ctx.waitUntil(
    runOnboardingAnalysis(env, resolved.symbol).catch((err) => {
      console.error(`[onboarding] ${resolved.symbol} failed:`, err);
    }),
  );

  return `✅ 已將 **${resolved.symbol} ${resolved.name}** 加入追蹤清單。稍後會在頻道發布首份分析。`;
}

export async function removeFromWatchlist(
  env: Env,
  input: string,
  reasonCode = 'discord_untrack',
): Promise<string> {
  if (!input.trim()) {
    return '請輸入股票代號或名稱，例如：`/untrack 2330`';
  }

  const resolved = await resolveSymbol(env.DB, input);
  if (!resolved) {
    return `找不到「${input}」對應的股票，請確認代號或名稱是否正確。`;
  }

  const existing = await env.DB
    .prepare('SELECT name FROM watchlist WHERE symbol = ?')
    .bind(resolved.symbol)
    .first<WatchlistNameRow>();

  if (!existing) {
    return `${resolved.symbol} ${resolved.name} 目前不在追蹤清單中。`;
  }

  await env.DB
    .prepare('DELETE FROM watchlist WHERE symbol = ?')
    .bind(resolved.symbol)
    .run();

  await env.DB
    .prepare(
      `INSERT INTO decision_log (symbol, action, reason_code, actor)
       VALUES (?, 'remove', ?, 'discord')`,
    )
    .bind(resolved.symbol, reasonCode)
    .run();

  return `➖ 已將 ${resolved.symbol} ${resolved.name} 自追蹤清單移除。`;
}
