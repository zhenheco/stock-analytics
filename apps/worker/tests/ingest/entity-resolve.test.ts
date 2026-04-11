import { describe, it, expect } from 'vitest';
import { resolveSymbols, buildAliasIndex, type AliasRow } from '../../src/ingest/entity-resolve';

const aliases: AliasRow[] = [
  { alias: '台積電', symbol: '2330' },
  { alias: 'TSMC', symbol: '2330' },
  { alias: '2330', symbol: '2330' },
  { alias: '聯發科', symbol: '2454' },
  { alias: '鴻海', symbol: '2317' },
  { alias: '國巨', symbol: '2327' },
];

describe('resolveSymbols', () => {
  const index = buildAliasIndex(aliases);

  it('matches single alias in text', () => {
    expect(resolveSymbols('台積電今日大漲 3%', index).sort()).toEqual(['2330']);
  });

  it('matches multiple distinct symbols', () => {
    const got = resolveSymbols('台積電與聯發科共同加碼 AI 伺服器', index).sort();
    expect(got).toEqual(['2330', '2454']);
  });

  it('dedupes same symbol hit via multiple aliases', () => {
    const got = resolveSymbols('TSMC (2330) 台積電三度重複命中', index);
    expect(got).toEqual(['2330']);
  });

  it('returns empty when no alias hit', () => {
    expect(resolveSymbols('今日加權指數收盤上漲', index)).toEqual([]);
  });

  it('is case-insensitive for ASCII aliases', () => {
    expect(resolveSymbols('tsmc reported Q1 revenue', index)).toEqual(['2330']);
  });

  it('preserves CJK exact match', () => {
    expect(resolveSymbols('鴻海集團', index)).toEqual(['2317']);
  });

  it('skips matches shorter than 2 chars to reduce false positives', () => {
    const tinyIndex = buildAliasIndex([{ alias: 'A', symbol: '9999' }]);
    expect(resolveSymbols('A brief report', tinyIndex)).toEqual([]);
  });
});
