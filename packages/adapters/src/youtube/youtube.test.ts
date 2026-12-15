import { afterEach, describe, expect, it, vi } from 'vitest';
import { youtubeAdapter } from './index';

const app = {
  clientId: 'client-id',
  clientSecret: 'client-secret',
  redirectUri: 'https://relay.test/api/v1/connect/youtube/callback',
  scopes:
    'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload',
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

describe('YouTube OAuth start', () => {
  it('builds an offline Google authorization URL with state', async () => {
    const result = await youtubeAdapter.connect.start({ profileId: 'p', app }, {});
    expect(result.kind).toBe('redirect');
    if (result.kind !== 'redirect') return;

    const url = new URL(result.url);
    expect(url.hostname).toBe('accounts.google.com');
    expect(url.searchParams.get('client_id')).toBe('client-id');
    expect(url.searchParams.get('redirect_uri')).toBe(app.redirectUri);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('state')).toBe(result.state);
    expect(url.searchParams.get('scope')).toContain('youtube.upload');
  });
});

describe('YouTube channel connection', () => {
  it('exchanges the code and binds the authorized channel', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes('oauth2.googleapis.com/token')) {
          return json({
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            expires_in: 3600,
            scope:
              'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload',
            token_type: 'Bearer',
          });
        }
        if (url.includes('/youtube/v3/channels')) {
          return json({
            items: [
              {
                id: 'UC123',
                snippet: { title: 'Relay Pente AI', customUrl: '@relaypente' },
              },
            ],
          });
        }
        return json({}, 404);
      })
    );

    const connected = await youtubeAdapter.connect.complete(
      { profileId: 'p', app },
      { code: 'code-1' }
    );

    expect(connected.platformAccountRef).toBe('UC123');
    expect(connected.displayName).toBe('Relay Pente AI');
    expect(connected.credential.token).toBe('access-1');
    expect(connected.credential.refreshToken).toBe('refresh-1');
    expect(connected.credential.extra).toMatchObject({
      channelId: 'UC123',
      channelTitle: 'Relay Pente AI',
      handle: 'relaypente',
    });
  });

  it('refuses a Google account with no YouTube channel', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes('oauth2.googleapis.com/token')) {
          return json({
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            expires_in: 3600,
          });
        }
        return json({ items: [] });
      })
    );

    await expect(
      youtubeAdapter.connect.complete({ profileId: 'p', app }, { code: 'code-1' })
    ).rejects.toThrow(/no YouTube channel/i);
  });
});

describe('YouTube resumable upload', () => {
  it('initializes a session and uploads the video bytes', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.includes('/upload/youtube/v3/videos')) {
          return new Response('', {
            status: 200,
            headers: { location: 'https://upload.googleapis.com/session-1' },
          });
        }
        if (url.includes('upload.googleapis.com/session-1')) {
          return json({ id: 'video-1' });
        }
        return json({}, 404);
      })
    );

    const result = await youtubeAdapter.publish!.execute(
      {
        postId: 'post-1',
        accountId: 'account-1',
        platform: 'youtube',
        content: 'A Relay test video',
        options: {
          title: 'Relay YouTube Integration Test',
          privacyStatus: 'private',
          categoryId: '28',
          selfDeclaredMadeForKids: false,
        },
      },
      [
        {
          url: '',
          contentType: 'video/mp4',
          filename: 'test.mp4',
          bytes: Buffer.alloc(1024, 1),
        },
      ],
      {
        token: 'access-1',
        accountRef: 'UC123',
        extra: { scope: 'https://www.googleapis.com/auth/youtube.upload' },
      }
    );

    expect(result).toMatchObject({
      status: 'published',
      platformPostRef: 'video-1',
      platformUrl: 'https://youtu.be/video-1',
    });
    expect(calls).toHaveLength(2);
    expect(
      (calls[0]!.init?.headers as Record<string, string>)['x-upload-content-length']
    ).toBe('1024');
    expect(
      (calls[1]!.init?.headers as Record<string, string>)['content-range']
    ).toBe('bytes 0-1023/1024');
  });

  it('refuses a missing title before touching the provider', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await youtubeAdapter.publish!.execute(
      {
        postId: 'post-1',
        accountId: 'account-1',
        platform: 'youtube',
        content: '',
        options: { title: '' },
      },
      [
        {
          url: '',
          contentType: 'video/mp4',
          bytes: Buffer.alloc(16, 1),
        },
      ],
      { token: 'access-1', accountRef: 'UC123', extra: { scope: 'youtube.upload' } }
    );

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('validation_failed');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('YouTube processing status', () => {
  it('maps videos.list status fields', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          items: [
            {
              status: { uploadStatus: 'processed', privacyStatus: 'private' },
              processingDetails: { processingStatus: 'succeeded' },
            },
          ],
        })
      )
    );

    const status = await youtubeAdapter.publish!.status!(
      { id: 'a', platform: 'youtube', platformAccountRef: 'UC123' },
      { token: 'access-1', accountRef: 'UC123' },
      'video-1'
    );

    expect(status).toEqual({
      uploadStatus: 'processed',
      processingStatus: 'succeeded',
      privacyStatus: 'private',
    });
  });
});

describe('YouTube token refresh', () => {
  it('keeps the existing refresh token when Google omits a replacement', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          access_token: 'access-2',
          expires_in: 3600,
          token_type: 'Bearer',
        })
      )
    );

    const refreshed = await youtubeAdapter.connect.refresh!(
      { id: 'a', platform: 'youtube', platformAccountRef: 'UC123' },
      {
        token: 'access-1',
        refreshToken: 'refresh-1',
        accountRef: 'UC123',
        extra: { channelId: 'UC123' },
      },
      app
    );

    expect(refreshed.token).toBe('access-2');
    expect(refreshed.refreshToken).toBe('refresh-1');
    expect(refreshed.extra?.channelId).toBe('UC123');
  });
});
