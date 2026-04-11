import { describe, it, expect } from 'vitest';
import { verifyAdminAuth } from '../../src/http/admin';

describe('verifyAdminAuth', () => {
  const token = 'test-secret-xyz';

  it('accepts correct Bearer token', () => {
    const req = new Request('https://example.com/admin/x', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(verifyAdminAuth(req, token)).toBe(true);
  });

  it('rejects missing Authorization header', () => {
    const req = new Request('https://example.com/admin/x');
    expect(verifyAdminAuth(req, token)).toBe(false);
  });

  it('rejects wrong token', () => {
    const req = new Request('https://example.com/admin/x', {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(verifyAdminAuth(req, token)).toBe(false);
  });

  it('rejects token without Bearer prefix', () => {
    const req = new Request('https://example.com/admin/x', {
      headers: { authorization: token },
    });
    expect(verifyAdminAuth(req, token)).toBe(false);
  });

  it('rejects empty token env var (prevents accidental bypass)', () => {
    const req = new Request('https://example.com/admin/x', {
      headers: { authorization: 'Bearer ' },
    });
    expect(verifyAdminAuth(req, '')).toBe(false);
  });
});
