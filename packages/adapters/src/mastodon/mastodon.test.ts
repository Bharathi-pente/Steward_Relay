import { afterEach, describe, expect, it, vi } from 'vitest';
import { mastodonAdapter } from './index';
import {
  DEFAULT_MASTODON_SCOPES,
  canonicalizeMastodonOrigin,
  isPrivateOrReservedAddress,
} from './http';

const app = {
  clientId: 'client-id',
  clientSecret: 'client-secret',
  redirectUri: 'https://relay.example.com/api/v1/connect/mastodon/callback',
  scopes: DEFAULT_MASTODON_SCOPES.join(' '),
};

const credential = {
  token: 'mastodon-token',
  accountRef: 'https://mastodon.social|42',
  extra: {
    instanceOrigin: 'https://mastodon.social',
    providerAccountId: '42',
    acct: 'relay',
    scope: DEFAULT_MASTODON_SCOPES.join(' '),
    maxCharacters: '500',
    maxMediaAttachments: '4',
  },
};

const target = {
  postId: 'p1',
  accountId: 'a1',
  platform: 'mastodon' as const,
  content: 'Hello Mastodon from Relay',
  options: { visibility: 'unlisted' },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('mastodon origin safety', () => {
  it('canonicalizes bare domains and https origins', () => {
    expect(canonicalizeMastodonOrigin('Mastodon.Social')).toBe('https://mastodon.social');
    expect(canonicalizeMastodonOrigin('https://mastodon.social/')).toBe('https://mastodon.social');
  });

  it('rejects unsafe or malformed origins', () => {
    expect(() => canonicalizeMastodonOrigin('http://mastodon.social')).toThrow();
    expect(() => canonicalizeMastodonOrigin('https://user:pass@mastodon.social')).toThrow();
    expect(() => canonicalizeMastodonOrigin('https://mastodon.social/path')).toThrow();
    expect(() => canonicalizeMastodonOrigin('https://mastodon.social:8443')).toThrow();
    expect(() => canonicalizeMastodonOrigin('localhost')).toThrow();
    expect(() => canonicalizeMastodonOrigin('127.0.0.1')).toThrow();
    expect(() => canonicalizeMastodonOrigin('[::1]')).toThrow();
  });

  it('blocks private and reserved address ranges', () => {
    for (const address of [
      '127.0.0.1',
      '10.0.0.5',
      '192.168.1.10',
      '169.254.169.254',
      '172.16.0.1',
      '::1',
      '::ffff:127.0.0.1',
      'fc00::1',
      'fe80::1',
    ]) {
      expect(isPrivateOrReservedAddress(address)).toBe(true);
    }
    expect(isPrivateOrReservedAddress('93.184.216.34')).toBe(false);
  });
});

describe('mastodon oauth', () => {
  it('builds an authorize URL with the instance origin, scopes and PKCE challenge', async () => {
    const start = await mastodonAdapter.connect.start(
      { profileId: 'p1', instanceOrigin: 'https://mastodon.social', app },
      { codeChallenge: 'challenge-123', codeChallengeMethod: 'S256' }
    );

    expect(start.kind).toBe('redirect');
    if (start.kind !== 'redirect') return;
    expect(start.url).toContain('https://mastodon.social/oauth/authorize');
    expect(start.url).toContain('response_type=code');
    expect(start.url).toContain('client_id=client-id');
    expect(start.url).toContain(encodeURIComponent('write:statuses'));
    expect(start.url).toContain('code_challenge=challenge-123');
    expect(start.url).toContain('code_challenge_method=S256');
    expect(start.state).toMatch(/^[a-f0-9]{64}$/);
  });

  it('exchanges the code, verifies the account and stores instance limits', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('/oauth/token')) {
          return json({
            access_token: 'access-1',
            scope: DEFAULT_MASTODON_SCOPES.join(' '),
            token_type: 'Bearer',
          });
        }
        if (String(url).includes('/api/v1/accounts/verify_credentials')) {
          return json({
            id: 42,
            acct: 'relay',
            display_name: 'Relay Tester',
            avatar: 'https://cdn.example/avatar.png',
          });
        }
        return json({
          version: '4.3.0',
          configuration: { statuses: { max_characters: 800, max_media_attachments: 6 } },
        });
      })
    );

    const connected = await mastodonAdapter.connect.complete(
      { profileId: 'p1', app },
      { code: 'auth-code', instanceOrigin: 'https://mastodon.social', codeVerifier: 'verifier' }
    );

    expect(connected.platformAccountRef).toBe('https://mastodon.social|42');
    expect(connected.displayName).toBe('Relay Tester');
    expect(connected.credential.token).toBe('access-1');
    expect(connected.credential.extra?.instanceOrigin).toBe('https://mastodon.social');
    expect(connected.credential.extra?.maxCharacters).toBe('800');
    expect(connected.credential.extra?.maxMediaAttachments).toBe('6');
    expect(calls[0]!.url).toContain('https://mastodon.social/oauth/token');
    expect(String(calls[0]!.init?.body)).toContain('grant_type=authorization_code');
    expect(String(calls[0]!.init?.body)).toContain('code_verifier=verifier');
    expect(calls[1]!.url).toContain('/api/v1/accounts/verify_credentials');
  });
});

describe('mastodon publish', () => {
  it('publishes a text status with visibility, warning and idempotency key', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return json({ id: '123', url: 'https://mastodon.social/@relay/123' });
      })
    );

    const result = await mastodonAdapter.publish!.execute(
      {
        ...target,
        options: {
          visibility: 'unlisted',
          spoilerText: 'Spoiler',
          sensitive: true,
        },
      },
      [],
      credential
    );

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('123');
    expect(result.platformUrl).toBe('https://mastodon.social/@relay/123');
    expect(calls[0]!.url).toBe('https://mastodon.social/api/v1/statuses');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer mastodon-token');
    expect(headers['Idempotency-Key']).toBe('p1:a1');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      status: 'Hello Mastodon from Relay',
      visibility: 'unlisted',
      sensitive: true,
      spoiler_text: 'Spoiler',
    });
  });

  it('uploads an image with alt text and attaches its media id', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith('/api/v2/media')) {
          return json({ id: 'media-1', url: 'https://files.example/media-1.png' });
        }
        return json({ id: '456', url: 'https://mastodon.social/@relay/456' });
      })
    );

    const image = {
      url: '',
      contentType: 'image/png',
      bytes: Buffer.from([1, 2, 3]),
      filename: 'slide.png',
    };
    const result = await mastodonAdapter.publish!.execute(
      { ...target, options: { visibility: 'public', mediaAltTexts: ['A diagram of Relay'] } },
      [image],
      credential
    );

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('456');
    const mediaForm = calls[0]!.init.body as FormData;
    expect(calls[0]!.url).toBe('https://mastodon.social/api/v2/media');
    expect(mediaForm.get('description')).toBe('A diagram of Relay');
    expect(mediaForm.get('file')).toBeTruthy();
    const statusBody = JSON.parse(String(calls[1]!.init.body)) as {
      media_ids?: string[];
    };
    expect(statusBody.media_ids).toEqual(['media-1']);
  });

  it('rejects text longer than the instance limit before publishing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await mastodonAdapter.publish!.execute(
      { ...target, content: 'x'.repeat(501) },
      [],
      credential
    );

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('platform_limitation');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects invalid visibility and empty text', async () => {
    const badVisibility = await mastodonAdapter.publish!.execute(
      { ...target, options: { visibility: 'direct' } },
      [],
      credential
    );
    expect(badVisibility.error?.code).toBe('validation_failed');

    const empty = await mastodonAdapter.publish!.execute(
      { ...target, content: '   ' },
      [],
      credential
    );
    expect(empty.error?.code).toBe('validation_failed');
  });

  it('maps 401 to auth_expired and 422 to provider_rejected', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'invalid_token' }, 401)));
    const unauthorized = await mastodonAdapter.publish!.execute(target, [], credential);
    expect(unauthorized.error?.code).toBe('auth_expired');

    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'validation failed' }, 422)));
    const rejected = await mastodonAdapter.publish!.execute(target, [], credential);
    expect(rejected.error?.code).toBe('provider_rejected');
  });
});
