/**
 * Verify that the request bears a valid admin Bearer token.
 * Used for one-off / maintenance endpoints that require operator authorization.
 * Empty token env var is always rejected to prevent misconfigured bypass.
 */
export function verifyAdminAuth(request: Request, expectedToken: string): boolean {
  if (!expectedToken || expectedToken.length === 0) return false;
  const header = request.headers.get('authorization');
  if (!header) return false;
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return false;
  const provided = header.slice(prefix.length);
  return provided === expectedToken;
}
