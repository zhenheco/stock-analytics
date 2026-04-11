import type { Env } from '../env';
import { buildAliasIndex, resolveSymbols, type AliasRow, type AliasIndex } from './entity-resolve';

export interface EntityResolveResult {
  processed: number;
  matched: number;
}

export interface EntityResolveOptions {
  limit?: number;
}

async function loadAliasIndex(env: Env): Promise<AliasIndex> {
  const res = await env.DB.prepare(`SELECT alias, symbol FROM stock_aliases`).all<AliasRow>();
  return buildAliasIndex(res.results);
}

async function processTable(
  env: Env,
  table: 'raw_news' | 'raw_posts',
  textCols: string[],
  index: AliasIndex,
  limit: number,
): Promise<EntityResolveResult> {
  const selectSql =
    `SELECT id, ${textCols.join(', ')} FROM ${table} WHERE resolved_at IS NULL LIMIT ?`;
  const rows = await env.DB.prepare(selectSql).bind(limit).all<Record<string, unknown>>();
  let matched = 0;
  const nowSql = `datetime('now')`;
  for (const row of rows.results) {
    const text = textCols.map((c) => (row[c] as string | null) ?? '').join(' ');
    const symbols = resolveSymbols(text, index);
    if (symbols.length > 0) matched++;
    await env.DB.prepare(
      `UPDATE ${table} SET resolved_symbols = ?, resolved_at = ${nowSql} WHERE id = ?`,
    )
      .bind(JSON.stringify(symbols), row.id as number)
      .run();
  }
  return { processed: rows.results.length, matched };
}

export async function runEntityResolutionBatch(
  env: Env,
  opts: EntityResolveOptions = {},
): Promise<EntityResolveResult> {
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
  const index = await loadAliasIndex(env);
  const news = await processTable(env, 'raw_news', ['title', 'summary'], index, limit);
  const posts = await processTable(env, 'raw_posts', ['title', 'content'], index, limit);
  return {
    processed: news.processed + posts.processed,
    matched: news.matched + posts.matched,
  };
}
