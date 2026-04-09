export interface Env {
  DB: D1Database;

  // Secrets
  FINMIND_TOKEN: string;
  FINNHUB_KEY: string;
  ALPHAVANTAGE_KEY: string;
  INGEST_WEBHOOK_TOKEN: string;
}
