import crypto from 'node:crypto';
import { config } from '../config';

/**
 * Credential vault.
 *
 * The only module that may decrypt a provider secret. Nothing serialises the
 * credentials table; no API route can return a ciphertext or its plaintext.
 *
 * AES-256-GCM per credential with a unique nonce. The auth tag is stored beside
 * the ciphertext so a tampered value fails to decrypt rather than decrypting to
 * garbage that we then send to a provider.
 */

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;

let cachedKey: Buffer | null = null;

function key(): Buffer {
  if (cachedKey) return cachedKey;

  const raw = config.CREDENTIAL_ENCRYPTION_KEY;

  // Accept base64 or hex; both are common and a wrong guess here is silent.
  const decoded = /^[0-9a-fA-F]{64}$/.test(raw)
    ? Buffer.from(raw, 'hex')
    : Buffer.from(raw, 'base64');

  if (decoded.length !== KEY_BYTES) {
    throw new Error(
      `CREDENTIAL_ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes (got ${decoded.length}).`
    );
  }

  cachedKey = decoded;
  return cachedKey;
}

export interface SealedSecret {
  ciphertext: Buffer;
  nonce: Buffer;
  tag: Buffer;
  keyRef: string;
}

/**
 * Associated data binds a ciphertext to the row it belongs to.
 *
 * Without it, an attacker who can write to the database could move a sealed
 * token from one connection to another and it would still decrypt. With it, a
 * swapped envelope fails authentication.
 */
export function seal(plaintext: string, context?: string): SealedSecret {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key(), nonce);
  if (context) cipher.setAAD(Buffer.from(context, 'utf8'));

  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return { ciphertext, nonce, tag, keyRef: 'env:v1' };
}

export function open(sealed: SealedSecret, context?: string): string {
  const decipher = crypto.createDecipheriv(ALGORITHM, key(), sealed.nonce);
  if (context) decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(sealed.tag);
  const plaintext = Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}

/** The stable AAD for a Telegram connection: tenant + connection id. */
export function telegramContext(tenantId: string, connectionId: string): string {
  return `telegram:${tenantId}:${connectionId}`;
}

/**
 * The same binding for an iMessage connection. The channel prefix keeps the two
 * families of ciphertext from ever being interchangeable.
 */
export function imessageContext(tenantId: string, connectionId: string): string {
  return `imessage:${tenantId}:${connectionId}`;
}

/**
 * Binding for a tenant-owned OAuth application secret. Deliberately a different
 * prefix: an app secret must not be swappable with a connection credential.
 */
export function oauthAppContext(tenantId: string, platform: string): string {
  return `oauth:${tenantId}:${platform}`;
}

/**
 * Structured credentials are stored as JSON so one row can carry a token plus
 * its metadata without inventing a column per provider.
 */
export interface ProviderCredential {
  /** Bot token, OAuth access token, or a refresh token. */
  token: string;
  refreshToken?: string;
  /** Slack team, WhatsApp phone number id, Telegram bot id. */
  accountRef?: string;
  expiresAt?: string;
  /** Anything else the adapter needs, kept opaque. */
  extra?: Record<string, string>;
}

export function sealCredential(credential: ProviderCredential): SealedSecret {
  return seal(JSON.stringify(credential));
}

export function openCredential(sealed: SealedSecret): ProviderCredential {
  return JSON.parse(open(sealed)) as ProviderCredential;
}

/** Never log a credential. This is the only safe way to reference one. */
export function redact(credential: ProviderCredential): Record<string, unknown> {
  return {
    token: credential.token ? `***${credential.token.slice(-4)}` : undefined,
    refreshToken: credential.refreshToken ? '***' : undefined,
    accountRef: credential.accountRef,
    expiresAt: credential.expiresAt,
  };
}
