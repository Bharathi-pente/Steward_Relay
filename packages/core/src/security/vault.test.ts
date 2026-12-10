import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { seal, open, sealCredential, openCredential, redact } from './vault';

process.env.CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');

describe('vault', () => {
  it('round-trips a secret', () => {
    const sealed = seal('hello');
    expect(open(sealed)).toBe('hello');
  });

  it('uses a fresh nonce per seal, so equal plaintext differs on disk', () => {
    const a = seal('same');
    const b = seal('same');
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
  });

  it('fails to open when the ciphertext is tampered with', () => {
    const sealed = seal('secret');
    sealed.ciphertext[0] = (sealed.ciphertext[0]! + 1) % 256;
    expect(() => open(sealed)).toThrow();
  });

  it('fails to open with the wrong tag', () => {
    const sealed = seal('secret');
    sealed.tag[0] = (sealed.tag[0]! + 1) % 256;
    expect(() => open(sealed)).toThrow();
  });

  it('round-trips a structured credential', () => {
    const sealed = sealCredential({ token: 'abc', accountRef: '42' });
    expect(openCredential(sealed)).toEqual({ token: 'abc', accountRef: '42' });
  });

  it('never reveals a token in the redacted view', () => {
    const view = redact({ token: 'super-secret-token' });
    expect(JSON.stringify(view)).not.toContain('super-secret-token');
  });
});
