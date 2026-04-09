import { describe, it, expect } from 'vitest';
import { verifyWebhookSignature, signWebhookBody } from '../../src/lib/auth';

describe('verifyWebhookSignature', () => {
  const secret = 'test-secret-token';
  const body = JSON.stringify({ posts: [{ id: 1 }] });

  it('returns true when signature matches body+secret', async () => {
    const sig = await signWebhookBody(body, secret);
    const result = await verifyWebhookSignature(body, sig, secret);
    expect(result).toBe(true);
  });

  it('returns false when signature is tampered', async () => {
    const sig = await signWebhookBody(body, secret);
    const tampered = sig.slice(0, -2) + 'aa';
    const result = await verifyWebhookSignature(body, tampered, secret);
    expect(result).toBe(false);
  });

  it('returns false when body is tampered', async () => {
    const sig = await signWebhookBody(body, secret);
    const tamperedBody = body + ' ';
    const result = await verifyWebhookSignature(tamperedBody, sig, secret);
    expect(result).toBe(false);
  });

  it('returns false when signature header is malformed', async () => {
    const result = await verifyWebhookSignature(body, 'not-hex', secret);
    expect(result).toBe(false);
  });
});
