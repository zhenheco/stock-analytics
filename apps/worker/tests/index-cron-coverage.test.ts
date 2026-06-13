import { describe, expect, it } from 'vitest';
import indexTs from '../src/index.ts?raw';
import wranglerToml from '../wrangler.toml?raw';

function extractWranglerCrons(source: string): string[] {
  const triggersBlock = source.match(/\[triggers\]\s*crons\s*=\s*\[([\s\S]*?)\]/);
  if (!triggersBlock) return [];
  return Array.from(triggersBlock[1]!.matchAll(/"([^"]+)"/g), (match) => match[1]!);
}

function extractCronGuards(source: string): string[] {
  return Array.from(
    source.matchAll(/event\.cron\s*===\s*'([^']+)'/g),
    (match) => match[1]!,
  );
}

describe('scheduled dispatch cron coverage', () => {
  it('keeps wrangler trigger cron strings and source guards in sync', () => {
    const configuredCrons = extractWranglerCrons(wranglerToml);
    const guardedCrons = extractCronGuards(indexTs);

    expect(guardedCrons).toEqual(configuredCrons);
  });
});
