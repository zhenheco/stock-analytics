import type { Env } from '../env';
import { verifyAdminAuth } from './admin';
import { runOnboardingAnalysis } from '../onboarding';

const JSON_HEADERS = { 'content-type': 'application/json' };

const ALLOWED_REMOVE_REASON_CODES = new Set([
  'too_early',
  'not_relevant',
  'already_priced_in',
  'low_liquidity',
  'theme_duplicate',
  'no_confidence',
  'manual_remove',
]);

interface UniverseRow {
  symbol: string;
  name: string;
}

interface WatchlistListRow {
  symbol: string;
  name: string;
  is_pinned: number;
  confidence: number;
  added_reason_code: string | null;
  last_evidence_at: string | null;
  latest_candidate_score: number | null;
  latest_candidate_run_date: string | null;
}

function unauthorized(): Response {
  return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
    status: 401,
    headers: JSON_HEADERS,
  });
}

function badRequest(error: string): Response {
  return new Response(JSON.stringify({ ok: false, error }), {
    status: 400,
    headers: JSON_HEADERS,
  });
}

function symbolFrom(request: Request): string {
  return new URL(request.url).searchParams.get('symbol')?.trim().toUpperCase() ?? '';
}

export async function handleAdminWatchlistAdd(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return unauthorized();
  }

  const url = new URL(request.url);
  const symbol = symbolFrom(request);
  const reason = url.searchParams.get('reason')?.trim() || 'manual_add';

  if (!symbol) {
    return badRequest('symbol is required');
  }

  const universeRow = await env.DB.prepare(
    'SELECT symbol, name FROM universe WHERE symbol = ?',
  )
    .bind(symbol)
    .first<UniverseRow>();

  if (!universeRow) {
    return badRequest(`symbol not found in universe: ${symbol}`);
  }

  const existing = await env.DB.prepare(
    'SELECT symbol FROM watchlist WHERE symbol = ?',
  )
    .bind(symbol)
    .first<{ symbol: string }>();

  await env.DB.prepare(
    `INSERT OR IGNORE INTO watchlist (
       symbol,
       name,
       is_pinned,
       confidence,
       added_reason_code,
       last_evidence_at
     ) VALUES (?, ?, 0, 0.5, ?, CURRENT_TIMESTAMP)`,
  )
    .bind(universeRow.symbol, universeRow.name, reason)
    .run();

  await env.DB.prepare(
    `INSERT INTO decision_log (symbol, action, reason_code, actor)
     VALUES (?, 'add', ?, 'admin')`,
  )
    .bind(symbol, reason)
    .run();

  if (ctx && !existing) {
    ctx.waitUntil(
      runOnboardingAnalysis(env, symbol).catch((err) => {
        console.error(`[onboarding] ${symbol} failed:`, err);
      }),
    );
  }

  return new Response(
    JSON.stringify({
      ok: true,
      result: {
        symbol,
        action: existing ? 'already_exists' : 'added',
      },
    }),
    { status: 200, headers: JSON_HEADERS },
  );
}

export async function handleAdminWatchlistRemove(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return unauthorized();
  }

  const url = new URL(request.url);
  const symbol = symbolFrom(request);
  const reasonCode = url.searchParams.get('reason_code')?.trim() ?? '';

  if (!symbol) {
    return badRequest('symbol is required');
  }
  if (!reasonCode) {
    return badRequest('reason_code is required');
  }
  if (!ALLOWED_REMOVE_REASON_CODES.has(reasonCode)) {
    return badRequest(`invalid reason_code: ${reasonCode}`);
  }

  await env.DB.prepare('DELETE FROM watchlist WHERE symbol = ?')
    .bind(symbol)
    .run();

  await env.DB.prepare(
    `INSERT INTO decision_log (symbol, action, reason_code, actor)
     VALUES (?, 'remove', ?, 'admin')`,
  )
    .bind(symbol, reasonCode)
    .run();

  return new Response(
    JSON.stringify({
      ok: true,
      result: { symbol, action: 'removed' },
    }),
    { status: 200, headers: JSON_HEADERS },
  );
}

export async function handleAdminWatchlistList(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return unauthorized();
  }

  const rows = await env.DB.prepare(
    `SELECT
       w.symbol,
       w.name,
       w.is_pinned,
       w.confidence,
       w.added_reason_code,
       w.last_evidence_at,
       c.total_score AS latest_candidate_score,
       c.run_date AS latest_candidate_run_date
     FROM watchlist w
     LEFT JOIN candidates c
       ON c.symbol = w.symbol
      AND c.run_date = (
        SELECT MAX(c2.run_date)
        FROM candidates c2
        WHERE c2.symbol = w.symbol
      )
     ORDER BY w.symbol`,
  ).all<WatchlistListRow>();

  return new Response(
    JSON.stringify({ ok: true, result: rows.results }),
    { status: 200, headers: JSON_HEADERS },
  );
}

export { ALLOWED_REMOVE_REASON_CODES };
