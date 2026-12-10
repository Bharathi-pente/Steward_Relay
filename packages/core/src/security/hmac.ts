import crypto from 'node:crypto';

/**
 * Constant-time HMAC comparison. Length is checked first because
 * timingSafeEqual throws on a length mismatch — and comparing a truncated
 * signature must be a clean rejection, not a crash.
 */
export function hmacSha256Hex(secret: string, raw: Buffer | string): string {
  return crypto.createHmac('sha256', secret).update(raw).digest('hex');
}

export function safeEqualHex(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;

  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');

  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Slack signs `v0:{timestamp}:{body}` and prefixes the digest with `v0=`.
 * Stale timestamps are rejected so a captured request cannot be replayed later.
 */
export function verifySlackSignature(
  signingSecret: string,
  raw: Buffer,
  timestamp: string | undefined,
  signature: string | undefined,
  toleranceSeconds = 300
): boolean {
  if (!timestamp || !signature) return false;

  const sentAt = Number(timestamp);
  if (!Number.isFinite(sentAt)) return false;

  const age = Math.abs(Date.now() / 1000 - sentAt);
  if (age > toleranceSeconds) return false;

  const base = `v0:${timestamp}:${raw.toString('utf8')}`;
  const expected = `v0=${hmacSha256Hex(signingSecret, base)}`;
  return safeEqualHex(expected, signature);
}

/**
 * Telegram sends the secret we set on setWebhook as a plain header. Equality
 * only — there is no body signature.
 */
export function verifyTelegramSecret(
  expectedSecret: string,
  headerSecret: string | undefined
): boolean {
  if (!headerSecret) return false;
  return safeEqualHex(expectedSecret, headerSecret);
}

/**
 * WhatsApp signs the raw body directly with `X-Hub-Signature-256: sha256=<hex>`.
 */
export function verifyWhatsAppSignature(
  appSecret: string,
  raw: Buffer,
  header: string | undefined
): boolean {
  if (!header) return false;

  const prefix = 'sha256=';
  if (!header.startsWith(prefix)) return false;

  const expected = hmacSha256Hex(appSecret, raw);
  return safeEqualHex(expected, header.slice(prefix.length));
}
