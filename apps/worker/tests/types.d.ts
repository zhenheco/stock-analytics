import type { Env } from '../src/env';

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {}
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  const SELF: Fetcher;
}
