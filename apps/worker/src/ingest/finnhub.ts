import type { NormalizedNews } from './types';

const FINNHUB_BASE = 'https://finnhub.io/api/v1';

interface FinnhubNewsItem {
  category: string;
  datetime: number;
  headline: string;
  summary: string;
  source: string;
  url: string;
  related: string;
  id: number;
  image: string;
}

/**
 * Maps US tickers to related Taiwan supply-chain stock symbols.
 */
export const tickerToTwSymbols: Record<string, string[]> = {
  NVDA: ['2330', '2454', '3034', '2379'],   // TSMC, MediaTek, Novatek, Realtek
  AAPL: ['2330', '2317', '3711', '2354'],   // TSMC, Hon Hai, ASE, Foxconn
  AMD: ['2330', '3533', '3443'],              // TSMC, Nanya, Innolux (placeholder)
  INTC: ['2330', '2303'],                     // TSMC, UMC
  TSLA: ['2330', '2308', '3592'],             // TSMC, Delta, Coretronic
};

export async function fetchCompanyNews(
  apiKey: string,
  ticker: string,
  from: string,
  to: string,
): Promise<NormalizedNews[]> {
  const url = new URL(`${FINNHUB_BASE}/company-news`);
  url.searchParams.set('symbol', ticker);
  url.searchParams.set('from', from);
  url.searchParams.set('to', to);
  url.searchParams.set('token', apiKey);

  const resp = await fetch(url.toString());

  if (!resp.ok) {
    throw new Error(`Finnhub API error (${resp.status})`);
  }

  const items = (await resp.json()) as FinnhubNewsItem[];
  const relatedSymbols = tickerToTwSymbols[ticker] ?? [];

  return items.map((item) => ({
    source: `finnhub:${item.source.toLowerCase()}`,
    url: item.url,
    title: item.headline,
    summary: item.summary,
    related_tw_symbols: relatedSymbols,
    published_at: new Date(item.datetime * 1000).toISOString(),
    sentiment: null,
  }));
}
