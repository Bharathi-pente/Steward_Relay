import crypto from 'node:crypto';

/**
 * Password hashing with scrypt.
 *
 * Built into Node, so there is no dependency to audit and no native build step.
 * Format: `scrypt$<N>$<saltHex>$<hashHex>` so parameters can be raised later
 * without invalidating existing hashes.
 */

const N = 16_384;
const KEYLEN = 64;
const SALT_BYTES = 16;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(SALT_BYTES);
  const hash = crypto.scryptSync(password, salt, KEYLEN, { N });
  return `scrypt$${N}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;

  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt') return false;

  const n = Number(parts[1]);
  const salt = Buffer.from(parts[2]!, 'hex');
  const expected = Buffer.from(parts[3]!, 'hex');
  if (!Number.isFinite(n) || salt.length === 0 || expected.length === 0) return false;

  const actual = crypto.scryptSync(password, salt, expected.length, { N: n });

  // Constant-time: a length mismatch must be a clean rejection, not a throw.
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}
