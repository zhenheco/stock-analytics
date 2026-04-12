import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import {
  handleAdminWatchlistAdd,
  handleAdminWatchlistList,
  handleAdminWatchlistRemove,
} from '../../src/http/admin-watchlist';

describe('admin watchlist endpoints', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`
      DELETE FROM decision_log;
      DELETE FROM candidates;
      DELETE FROM universe;
      DELETE FROM watchlist;
    `);

    const current = (env as unknown as { ADMIN_BEARER_TOKEN?: string }).ADMIN_BEARER_TOKEN;
    if (!current) {
      (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN =
        'test-admin-token';
    }

    await env.DB.prepare(
      `INSERT INTO universe (symbol, name, market, is_active)
       VALUES (?, ?, ?, 1), (?, ?, ?, 1)`,
    )
      .bind('2330', '台積電', 'TWSE', '2317', '鴻海', 'TWSE')
      .run();
  });

  function authHeaders(): HeadersInit {
    const token = (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN;
    return { authorization: `Bearer ${token}` };
  }

  it('adds symbol into watchlist and writes decision_log', async () => {
    const req = new Request(
      'https://x/admin/watchlist/add?symbol=2330&reason=manual_add',
      { method: 'POST', headers: authHeaders() },
    );

    const res = await handleAdminWatchlistAdd(req, env);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      result: { symbol: string; action: string };
    };
    expect(body).toEqual({
      ok: true,
      result: { symbol: '2330', action: 'added' },
    });

    const watchlistRow = await env.DB.prepare(
      `SELECT symbol, name, is_pinned, confidence, added_reason_code
       FROM watchlist
       WHERE symbol = ?`,
    )
      .bind('2330')
      .first<{
        symbol: string;
        name: string;
        is_pinned: number;
        confidence: number;
        added_reason_code: string;
      }>();
    expect(watchlistRow).toEqual({
      symbol: '2330',
      name: '台積電',
      is_pinned: 0,
      confidence: 0.5,
      added_reason_code: 'manual_add',
    });

    const logRow = await env.DB.prepare(
      `SELECT symbol, action, reason_code, actor
       FROM decision_log
       WHERE symbol = ?
       ORDER BY id DESC
       LIMIT 1`,
    )
      .bind('2330')
      .first<{
        symbol: string;
        action: string;
        reason_code: string;
        actor: string;
      }>();
    expect(logRow).toEqual({
      symbol: '2330',
      action: 'add',
      reason_code: 'manual_add',
      actor: 'admin',
    });
  });

  it('returns already_exists when add target already exists', async () => {
    await env.DB.prepare(
      `INSERT INTO watchlist (
         symbol, name, is_pinned, confidence, added_reason_code, last_evidence_at
       ) VALUES (?, ?, 0, 0.5, 'manual_add', datetime('now'))`,
    )
      .bind('2330', '台積電')
      .run();

    const req = new Request('https://x/admin/watchlist/add?symbol=2330', {
      method: 'POST',
      headers: authHeaders(),
    });

    const res = await handleAdminWatchlistAdd(req, env);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { symbol: string; action: string };
    };
    expect(body.result).toEqual({ symbol: '2330', action: 'already_exists' });
  });

  it('rejects add when symbol does not exist in universe', async () => {
    const req = new Request('https://x/admin/watchlist/add?symbol=9999', {
      method: 'POST',
      headers: authHeaders(),
    });

    const res = await handleAdminWatchlistAdd(req, env);

    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain('symbol not found');
  });

  it('removes symbol and writes decision_log', async () => {
    await env.DB.prepare(
      `INSERT INTO watchlist (
         symbol, name, is_pinned, confidence, added_reason_code, last_evidence_at
       ) VALUES (?, ?, 0, 0.5, 'manual_add', datetime('now'))`,
    )
      .bind('2330', '台積電')
      .run();

    const req = new Request(
      'https://x/admin/watchlist/remove?symbol=2330&reason_code=manual_remove',
      { method: 'POST', headers: authHeaders() },
    );

    const res = await handleAdminWatchlistRemove(req, env);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { symbol: string; action: string };
    };
    expect(body.result).toEqual({ symbol: '2330', action: 'removed' });

    const watchlistRow = await env.DB.prepare(
      'SELECT symbol FROM watchlist WHERE symbol = ?',
    )
      .bind('2330')
      .first();
    expect(watchlistRow).toBeNull();

    const logRow = await env.DB.prepare(
      `SELECT symbol, action, reason_code, actor
       FROM decision_log
       WHERE symbol = ?
       ORDER BY id DESC
       LIMIT 1`,
    )
      .bind('2330')
      .first<{
        symbol: string;
        action: string;
        reason_code: string;
        actor: string;
      }>();
    expect(logRow).toEqual({
      symbol: '2330',
      action: 'remove',
      reason_code: 'manual_remove',
      actor: 'admin',
    });
  });

  it('rejects remove without reason_code', async () => {
    const req = new Request('https://x/admin/watchlist/remove?symbol=2330', {
      method: 'POST',
      headers: authHeaders(),
    });

    const res = await handleAdminWatchlistRemove(req, env);

    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain('reason_code');
  });

  it('lists watchlist entries with latest candidate score', async () => {
    await env.DB.prepare(
      `INSERT INTO watchlist (
         symbol, name, is_pinned, confidence, added_reason_code, last_evidence_at
       ) VALUES (?, ?, 1, 0.8, 'manual_add', datetime('now')),
                (?, ?, 0, 0.6, 'manual_add', datetime('now'))`,
    )
      .bind('2330', '台積電', '2317', '鴻海')
      .run();

    await env.DB.prepare(
      `INSERT INTO candidates (
         symbol, run_date, total_score, rule_score, stat_score, llm_score, liquidity_score, technical_score
       ) VALUES
         (?, '2026-04-10', 5.5, 1, 1, 1, 1, 1),
         (?, '2026-04-11', 8.8, 2, 2, 2, 1, 1),
         (?, '2026-04-09', 4.2, 1, 1, 1, 1, 0.2)`,
    )
      .bind('2330', '2330', '2317')
      .run();

    const req = new Request('https://x/admin/watchlist/list', {
      method: 'POST',
      headers: authHeaders(),
    });

    const res = await handleAdminWatchlistList(req, env);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      result: Array<{
        symbol: string;
        name: string;
        latest_candidate_score: number | null;
      }>;
    };

    expect(body.ok).toBe(true);
    expect(body.result).toEqual([
      expect.objectContaining({
        symbol: '2317',
        name: '鴻海',
        latest_candidate_score: 4.2,
      }),
      expect.objectContaining({
        symbol: '2330',
        name: '台積電',
        latest_candidate_score: 8.8,
      }),
    ]);
  });
});
