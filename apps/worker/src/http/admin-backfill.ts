function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

/** YYYY-MM-DD, exactly three years before `now` (UTC). */
export function threeYearsAgoDate(now: Date): string {
  const y = now.getUTCFullYear() - 3;
  const m = pad2(now.getUTCMonth() + 1);
  const d = pad2(now.getUTCDate());
  return `${y}-${m}-${d}`;
}

/** YYYY-MM, exactly 24 months before `now` (UTC). */
export function twentyFourMonthsAgoMonth(now: Date): string {
  const total = now.getUTCFullYear() * 12 + now.getUTCMonth() - 24;
  const y = Math.floor(total / 12);
  const m = pad2((total % 12) + 1);
  return `${y}-${m}`;
}

/** YYYY-Qn, exactly 8 quarters before `now` (UTC). */
export function eightQuartersAgoQuarter(now: Date): string {
  const currentQuarterIndex = now.getUTCFullYear() * 4 + Math.floor(now.getUTCMonth() / 3);
  const target = currentQuarterIndex - 8;
  const y = Math.floor(target / 4);
  const q = (target % 4) + 1;
  return `${y}-Q${q}`;
}
