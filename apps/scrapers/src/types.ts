export interface NormalizedPost {
  source: 'threads' | 'dcard' | 'cmoney';
  url: string;
  title: string | null;
  content: string | null;
  mentioned_symbols: string[];
  posted_at: string | null;
  sentiment: number | null;
}
