export interface AliasRow {
  alias: string;
  symbol: string;
}

export interface AliasIndex {
  /** alias (lowercased for ASCII, original for CJK) → symbols */
  map: Map<string, Set<string>>;
}

const MIN_ALIAS_LEN = 2;

function normalizeAlias(alias: string): string {
  // ASCII → lowercase；CJK 保持原樣
  return alias.toLowerCase();
}

export function buildAliasIndex(rows: AliasRow[]): AliasIndex {
  const map = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.alias.length < MIN_ALIAS_LEN) continue;
    const key = normalizeAlias(row.alias);
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(row.symbol);
  }
  return { map };
}

/**
 * 用 substring scan 從文字中找出所有 alias 命中（case-insensitive for ASCII）。
 * 回傳去重 symbol list。v1 實作為 O(text × maxAliasLen)，alias < 10k 情況下夠用。
 */
export function resolveSymbols(text: string, index: AliasIndex): string[] {
  if (!text) return [];
  const hay = text.toLowerCase();
  const hits = new Set<string>();
  for (const [alias, symbols] of index.map.entries()) {
    if (alias.length < MIN_ALIAS_LEN) continue;
    if (hay.includes(alias)) {
      for (const s of symbols) hits.add(s);
    }
  }
  return Array.from(hits);
}
