import type { Env } from '../env';
import { fetchSymbolDaily } from '../ingest/finmind';
import { fetchCompanyNews } from '../ingest/finnhub';
import { fetchNewsSentiment } from '../ingest/alphavantage';
import { fetchRssFeed, DEFAULT_FEEDS } from '../ingest/rss';
import { fetchPttStockIndex } from '../ingest/ptt';
import { insertPriceRows, insertRawNews, insertRawPosts } from '../db/client';
import { startJob, finishJob } from '../lib/job-logger';
import { withRetry, sleep } from '../lib/rate-limit';

const US_TICKERS = ['NVDA', 'AAPL', 'TSLA', 'AMD'] as const;

const TICKER_TO_TW: Record<string, string[]> = {
  NVDA: ['2330', '2454', '3037'],
  AAPL: ['2317', '2354', '3008'],
  TSLA: ['2308', '1536'],
  AMD: ['2330', '2454'],
};

function dateRange90d(): { start: string; end: string } {
  const now = new Date(Date.now() + 8 * 3600_000);
  const end = now.toISOString().slice(0, 10);
  const past = new Date(now.getTime() - 90 * 86400_000);
  const start = past.toISOString().slice(0, 10);
  return { start, end };
}

function todayRange(): { from: string; to: string } {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  return { from: today, to: today };
}

async function fetchAndInsertPrices(env: Env): Promise<void> {
  const watchlist = await env.DB.prepare('SELECT symbol FROM watchlist').all<{ symbol: string }>();
  const symbols = watchlist.results.map((r) => r.symbol);
  const { start, end } = dateRange90d();

  for (const symbol of symbols) {
    const jobId = await startJob(env.DB, `price:${symbol}`);
    try {
      const rows = await withRetry(
        () => fetchSymbolDaily(env.FINMIND_TOKEN, symbol, start, end),
        { maxAttempts: 3, baseDelayMs: 1000 },
      );
      const inserted = await insertPriceRows(env.DB, rows);
      await finishJob(env.DB, jobId, 'success', inserted);
    } catch (err) {
      await finishJob(env.DB, jobId, 'failed', 0, (err as Error).message);
    }
    await sleep(500);
  }
}

async function fetchAndInsertFinnhubNews(env: Env): Promise<void> {
  const { from, to } = todayRange();

  for (const ticker of US_TICKERS) {
    const jobId = await startJob(env.DB, `finnhub:${ticker}`);
    try {
      const news = await withRetry(
        () => fetchCompanyNews(env.FINNHUB_KEY, ticker, from, to),
        { maxAttempts: 3, baseDelayMs: 1000 },
      );
      const inserted = await insertRawNews(env.DB, news);
      await finishJob(env.DB, jobId, 'success', inserted);
    } catch (err) {
      await finishJob(env.DB, jobId, 'failed', 0, (err as Error).message);
    }
    await sleep(500);
  }
}

async function fetchAndInsertAlphaVantage(env: Env): Promise<void> {
  const jobId = await startJob(env.DB, 'alphavantage:sentiment');
  try {
    const news = await withRetry(
      () => fetchNewsSentiment(env.ALPHAVANTAGE_KEY, [...US_TICKERS], TICKER_TO_TW),
      { maxAttempts: 3, baseDelayMs: 2000 },
    );
    const inserted = await insertRawNews(env.DB, news);
    await finishJob(env.DB, jobId, 'success', inserted);
  } catch (err) {
    await finishJob(env.DB, jobId, 'failed', 0, (err as Error).message);
  }
}

async function fetchAndInsertRss(env: Env): Promise<void> {
  for (const feed of DEFAULT_FEEDS) {
    const jobId = await startJob(env.DB, `rss:${feed.source}`);
    try {
      const news = await withRetry(
        () => fetchRssFeed(feed.url, feed.source),
        { maxAttempts: 3, baseDelayMs: 1000 },
      );
      const inserted = await insertRawNews(env.DB, news);
      await finishJob(env.DB, jobId, 'success', inserted);
    } catch (err) {
      await finishJob(env.DB, jobId, 'failed', 0, (err as Error).message);
    }
    await sleep(300);
  }
}

async function fetchAndInsertPtt(env: Env): Promise<void> {
  const jobId = await startJob(env.DB, 'ptt:stock');
  try {
    const posts = await withRetry(
      () => fetchPttStockIndex(),
      { maxAttempts: 3, baseDelayMs: 2000 },
    );
    const inserted = await insertRawPosts(env.DB, posts);
    await finishJob(env.DB, jobId, 'success', inserted);
  } catch (err) {
    await finishJob(env.DB, jobId, 'failed', 0, (err as Error).message);
  }
}

export async function runMorningFetch(env: Env): Promise<void> {
  await fetchAndInsertPrices(env);
  await fetchAndInsertFinnhubNews(env);
  await fetchAndInsertAlphaVantage(env);
  await fetchAndInsertRss(env);
  await fetchAndInsertPtt(env);
}
