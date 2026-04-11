/**
 * Fetch Taiwan listed + OTC stock universe via FinMind TaiwanStockInfo dataset.
 *
 * FinMind dataset: `TaiwanStockInfo`
 * Docs: https://finmindtrade.com/analysis/#/data/get
 *
 * Returns a flat array of UniverseRow ready to upsert into the `universe` table.
 */

const FINMIND_URL = 'https://api.finmindtrade.com/api/v4/data';

interface FinMindTaiwanStockInfoRecord {
  industry_category: string | null;
  stock_id: string;
  stock_name: string;
  type: string;
  date: string;
}

interface FinMindResponse<T> {
  status: number;
  msg: string;
  data: T[];
}

export interface UniverseRow {
  symbol: string;
  name: string;
  market: 'TWSE' | 'TPEx' | 'ESB';
  industry: string | null;
  sub_industry: string | null;
}

function mapMarket(type: string): UniverseRow['market'] {
  const t = type.toLowerCase();
  if (t === 'twse') return 'TWSE';
  if (t === 'tpex' || t === 'otc') return 'TPEx';
  return 'ESB';
}

export async function fetchTaiwanUniverse(token: string): Promise<UniverseRow[]> {
  const url = new URL(FINMIND_URL);
  url.searchParams.set('dataset', 'TaiwanStockInfo');

  const resp = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });

  const body = (await resp.json()) as FinMindResponse<FinMindTaiwanStockInfoRecord>;
  if (body.status !== 200) {
    throw new Error(`FinMind API error (${body.status}): ${body.msg}`);
  }

  const rows: UniverseRow[] = [];
  for (const record of body.data) {
    if (!record.stock_name || record.stock_name.trim() === '') continue;
    if (!record.stock_id || record.stock_id.trim() === '') continue;
    rows.push({
      symbol: record.stock_id,
      name: record.stock_name,
      market: mapMarket(record.type),
      industry: record.industry_category ?? null,
      sub_industry: null,
    });
  }

  return rows;
}
