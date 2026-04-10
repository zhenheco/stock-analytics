import type { NormalizedPriceRow } from './types';

const FINMIND_BASE = 'https://api.finmindtrade.com/api/v4/data';

interface FinMindResponse<T> {
  status: number;
  msg: string;
  data: T[];
}

interface FinMindPriceRecord {
  stock_id: string;
  date: string;
  open: number;
  max: number;
  min: number;
  close: number;
  Trading_Volume: number;
}

interface FinMindInstitutionalRecord {
  date: string;
  name: string;
  buy: number;
  sell: number;
}

export interface InstitutionalChips {
  foreign_buy: number;
  trust_buy: number;
  dealer_buy: number;
}

async function finmindFetch<T>(
  token: string,
  dataset: string,
  stockId: string,
  startDate: string,
  endDate: string,
): Promise<T[]> {
  const url = new URL(FINMIND_BASE);
  url.searchParams.set('dataset', dataset);
  url.searchParams.set('data_id', stockId);
  url.searchParams.set('start_date', startDate);
  url.searchParams.set('end_date', endDate);

  const resp = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });

  const body = (await resp.json()) as FinMindResponse<T>;
  if (body.status !== 200) {
    throw new Error(`FinMind API error (${body.status}): ${body.msg}`);
  }
  return body.data;
}

export async function fetchTaiwanStockPrice(
  token: string,
  stockId: string,
  startDate: string,
  endDate: string,
): Promise<NormalizedPriceRow[]> {
  const data = await finmindFetch<FinMindPriceRecord>(
    token,
    'TaiwanStockPrice',
    stockId,
    startDate,
    endDate,
  );

  return data.map((row) => ({
    symbol: row.stock_id,
    date: row.date,
    open: row.open,
    high: row.max,
    low: row.min,
    close: row.close,
    volume: row.Trading_Volume,
    foreign_buy: null,
    trust_buy: null,
    dealer_buy: null,
    margin_balance: null,
    short_balance: null,
  }));
}

export async function fetchInstitutionalInvestors(
  token: string,
  stockId: string,
  startDate: string,
  endDate: string,
): Promise<Map<string, InstitutionalChips>> {
  const data = await finmindFetch<FinMindInstitutionalRecord>(
    token,
    'TaiwanStockInstitutionalInvestorsBuySell',
    stockId,
    startDate,
    endDate,
  );

  const result = new Map<string, InstitutionalChips>();

  for (const record of data) {
    let entry = result.get(record.date);
    if (!entry) {
      entry = { foreign_buy: 0, trust_buy: 0, dealer_buy: 0 };
      result.set(record.date, entry);
    }

    const delta = record.buy - record.sell;

    if (record.name === 'Foreign_Investor') {
      entry.foreign_buy += delta;
    } else if (record.name === 'Investment_Trust') {
      entry.trust_buy += delta;
    } else if (record.name === 'Dealer_Self' || record.name === 'Dealer_Hedging') {
      entry.dealer_buy += delta;
    }
  }

  return result;
}

export async function fetchSymbolDaily(
  token: string,
  stockId: string,
  startDate: string,
  endDate: string,
): Promise<NormalizedPriceRow[]> {
  const [priceRows, chipsMap] = await Promise.all([
    fetchTaiwanStockPrice(token, stockId, startDate, endDate),
    fetchInstitutionalInvestors(token, stockId, startDate, endDate),
  ]);

  return priceRows.map((row) => {
    const chips = chipsMap.get(row.date);
    if (chips) {
      return {
        ...row,
        foreign_buy: chips.foreign_buy,
        trust_buy: chips.trust_buy,
        dealer_buy: chips.dealer_buy,
      };
    }
    return row;
  });
}
