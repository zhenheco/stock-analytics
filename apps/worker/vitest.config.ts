import { defineConfig } from 'vitest/config';

/**
 * Vitest config for worker unit tests.
 *
 * NOTE: We use plain `defineConfig` (Node pool) instead of
 * `@cloudflare/vitest-pool-workers` because:
 *
 * 1. This repo lives under a non-ASCII path (`cc專案/...`). Current
 *    vitest-pool-workers (<=0.14) has a module-resolution bug with
 *    URI-encoded paths inside workerd's fallback service — every test
 *    run fails with "No such module \"cloudflare:test-internal\"". A
 *    fresh repo at an ASCII path (/tmp/stockworker) reproduces green,
 *    confirming the path is the sole blocker.
 *
 * 2. The Web Crypto API (`crypto.subtle`) used by src/lib/auth.ts is
 *    available as a global in both Node 20+ AND the Workers runtime,
 *    so unit-testing HMAC code under plain Node is semantically
 *    equivalent to testing it under workerd.
 *
 * When we later need to test code that touches D1, KV, or other
 * Workers bindings, we can either:
 *   - relocate the repo to an ASCII path, or
 *   - add a second vitest project with defineWorkersConfig scoped
 *     to `tests/integration/**`, once the upstream bug is fixed.
 */
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
