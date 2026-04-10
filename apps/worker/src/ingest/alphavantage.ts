import type { NormalizedNews } from './types';

interface AVTickerSentiment {
  ticker: string;
  ticker_sentiment_score: number;
}

interface AVFeedItem {
  title: string;
  url: string;
  time_published: string;
  summary: string;
  source: string;
  overall_sentiment_score: number;
  ticker_sentiment: AVTickerSentiment[];
}

interface AVResponse {
  items: string;
  feed?: AVFeedItem[];
}

function parseAVTimestamp(s: string): string {
  const y = s.slice(0, 4),
    mo = s.slice(4, 6),
    d = s.slice(6, 8);
  const h = s.slice(9, 11),
    mi = s.slice(11, 13),
    se = s.slice(13, 15);
  return `${y}-${mo}-${d}T${h}:${mi}:${se}Z`;
}

export async function fetchNewsSentiment(
  apiKey: string,
  tickers: string[],
  tickerToTwSymbols: Record<string, string[]>,
): Promise<NormalizedNews[]> {
  const tickerParam = tickers.join(',');
  const url = `https://www.alphavantage.co/query?function=NEWS_SENTIMENT&tickers=${tickerParam}&apikey=${apiKey}`;

  const res = await fetch(url);
  const data = (await res.json()) as AVResponse;

  const feed = data.feed;
  if (!feed || feed.length === 0) {
    return [];
  }

  return feed.map((item): NormalizedNews => {
    // Collect TW symbols from ticker_sentiment entries
    const relatedSymbols: string[] = [];
    for (const ts of item.ticker_sentiment) {
      const symbols = tickerToTwSymbols[ts.ticker];
      if (symbols) {
        for (const sym of symbols) {
          if (!relatedSymbols.includes(sym)) {
            relatedSymbols.push(sym);
          }
        }
      }
    }

    return {
      source: `alphavantage:${item.source.toLowerCase()}`,
      url: item.url,
      title: item.title,
      summary: item.summary,
      related_tw_symbols: relatedSymbols,
      published_at: parseAVTimestamp(item.time_published),
      sentiment: item.overall_sentiment_score,
    };
  });
}
