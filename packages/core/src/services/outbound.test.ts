import { describe, expect, it } from 'vitest';
import { isDeliverableUrl } from './outbound';

/**
 * SSRF is a real risk: a tenant controls the URL we POST to, and we do it from
 * inside our own network.
 */
describe('outbound URL validation', () => {
  const hostile = [
    'http://example.com/hook', // https only
    'https://localhost/hook',
    'https://127.0.0.1/hook',
    'https://10.0.0.5/hook',
    'https://192.168.1.10/hook',
    'https://169.254.169.254/latest/meta-data', // link-local, the classic
    'https://172.16.0.1/hook',
    'https://0.0.0.0/hook',
    'not-a-url',
  ];

  for (const url of hostile) {
    it(`refuses ${url}`, () => {
      expect(isDeliverableUrl(url).ok).toBe(false);
    });
  }

  it('accepts a normal public https endpoint', () => {
    expect(isDeliverableUrl('https://example.com/webhooks/relay').ok).toBe(true);
  });
});
