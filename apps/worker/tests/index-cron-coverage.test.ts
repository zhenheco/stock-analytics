import { describe, expect, it } from 'vitest';
import indexTs from '../src/index.ts?raw';

const archivedScheduledGuards = [
  '0 22 * * *',
  '0 0 * * *',
  '25 0 * * *',
  '35 5 * * 1-5',
  '0 6 * * 1-5',
  '35 6 * * 1-5',
  '40 6 * * 1-5',
  '0 16 * * *',
  '45 6 * * 1-5',
  '50 5 * * 1-5',
  '0 12 * * SUN',
  '0 14 1 * *',
];

function extractCronGuards(source: string): string[] {
  return Array.from(
    source.matchAll(/event\.cron\s*===\s*'([^']+)'/g),
    (match) => match[1]!,
  );
}

describe('scheduled dispatch cron coverage', () => {
  it('keeps the archived scheduled() cron guard list explicit', () => {
    const guardedCrons = extractCronGuards(indexTs);

    expect(guardedCrons).toEqual(archivedScheduledGuards);
  });
});
