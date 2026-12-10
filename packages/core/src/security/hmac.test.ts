import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import {
  hmacSha256Hex,
  safeEqualHex,
  verifySlackSignature,
  verifyTelegramSecret,
  verifyWhatsAppSignature,
} from './hmac';

describe('hmacSha256Hex', () => {
  it('is stable for the same input', () => {
    expect(hmacSha256Hex('secret', 'body')).toBe(hmacSha256Hex('secret', 'body'));
  });

  it('differs when the body changes', () => {
    expect(hmacSha256Hex('secret', 'a')).not.toBe(hmacSha256Hex('secret', 'b'));
  });
});

describe('safeEqualHex', () => {
  it('accepts an exact match', () => {
    expect(safeEqualHex('abc123', 'abc123')).toBe(true);
  });

  it('rejects a truncated signature without throwing', () => {
    expect(safeEqualHex('abc123', 'abc')).toBe(false);
  });

  it('rejects a missing signature', () => {
    expect(safeEqualHex('abc123', undefined)).toBe(false);
  });
});

describe('verifyTelegramSecret', () => {
  it('accepts the configured secret', () => {
    expect(verifyTelegramSecret('s3cret', 's3cret')).toBe(true);
  });

  it('rejects a wrong or missing secret', () => {
    expect(verifyTelegramSecret('s3cret', 'other')).toBe(false);
    expect(verifyTelegramSecret('s3cret', undefined)).toBe(false);
  });
});

describe('verifyWhatsAppSignature', () => {
  const secret = 'appsecret';
  const body = Buffer.from('{"entry":[]}');
  const good = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');

  it('accepts a correct signature', () => {
    expect(verifyWhatsAppSignature(secret, body, good)).toBe(true);
  });

  it('rejects a tampered body', () => {
    expect(verifyWhatsAppSignature(secret, Buffer.from('{"entry":[1]}'), good)).toBe(false);
  });

  it('rejects a missing prefix or header', () => {
    expect(verifyWhatsAppSignature(secret, body, good.replace('sha256=', ''))).toBe(false);
    expect(verifyWhatsAppSignature(secret, body, undefined)).toBe(false);
  });
});

describe('verifySlackSignature', () => {
  const secret = 'signing';
  const raw = Buffer.from('{"type":"event_callback"}');
  const now = Math.floor(Date.now() / 1000).toString();

  function sign(ts: string): string {
    const base = `v0:${ts}:${raw.toString('utf8')}`;
    return 'v0=' + crypto.createHmac('sha256', secret).update(base).digest('hex');
  }

  it('accepts a fresh, correct signature', () => {
    expect(verifySlackSignature(secret, raw, now, sign(now))).toBe(true);
  });

  it('rejects a stale timestamp', () => {
    const old = (Math.floor(Date.now() / 1000) - 600).toString();
    expect(verifySlackSignature(secret, raw, old, sign(old))).toBe(false);
  });

  it('rejects a replayed signature against a different body', () => {
    expect(verifySlackSignature(secret, Buffer.from('different'), now, sign(now))).toBe(false);
  });
});
