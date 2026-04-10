export interface NormalizedPost {
  source: 'ptt' | 'threads' | 'dcard' | 'cmoney';
  url: string;
  title: string | null;
  content: string | null;
  mentioned_symbols: string[];
  posted_at: string | null; // ISO 8601
  sentiment: number | null;
}

export interface NormalizedNews {
  source: string;
  url: string;
  title: string | null;
  summary: string | null;
  related_tw_symbols: string[];
  published_at: string | null;
  sentiment: number | null;
}

export interface NormalizedPriceRow {
  symbol: string;
  date: string; // YYYY-MM-DD
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  foreign_buy: number | null;
  trust_buy: number | null;
  dealer_buy: number | null;
  margin_balance: number | null;
  short_balance: number | null;
}

export type IngestJobStatus = 'running' | 'success' | 'partial' | 'failed';
