/**
 * HMAC-SHA256 signature for webhook bodies.
 * Used between GitHub Actions scrapers and Workers /ingest/social.
 */

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

function bufToHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBuf(hex: string): ArrayBuffer | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes.buffer;
}

export async function signWebhookBody(body: string, secret: string): Promise<string> {
  const key = await importKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return bufToHex(sig);
}

export async function verifyWebhookSignature(
  body: string,
  signatureHex: string,
  secret: string,
): Promise<boolean> {
  const sigBuf = hexToBuf(signatureHex);
  if (!sigBuf) return false;
  const key = await importKey(secret);
  return crypto.subtle.verify('HMAC', key, sigBuf, new TextEncoder().encode(body));
}
