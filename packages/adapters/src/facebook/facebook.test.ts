import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { facebookAdapter, readPendingFacebookPages } from './index';

const app = {
  clientId: 'fb-app-id',
  clientSecret: 'fb-app-secret',
  redirectUri: 'https://relay.example.com/api/v1/connect/facebook/callback',
  scopes: 'pages_show_list,pages_read_engagement,pages_manage_posts',
};

const credential = {
  token: 'page-token-1',
  accountRef: '111',
  extra: {
    pageId: '111',
    pageName: 'Relay Page',
    facebookUserId: '12345',
  },
};

const target = {
  postId: 'p1',
  accountId: 'a1',
  platform: 'facebook' as const,
  content: 'Hello Facebook Page from Relay',
  options: { link: 'https://example.com/article' },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  process.env.FACEBOOK_APP_ID = 'fb-app-id';
  process.env.FACEBOOK_APP_SECRET = 'fb-app-secret';
  process.env.FACEBOOK_REDIRECT_URI = 'https://relay.example.com/api/v1/connect/facebook/callback';
  process.env.FACEBOOK_GRAPH_API_VERSION = 'v27.0';
  process.env.FACEBOOK_LOGIN_MODE = 'standard';
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.FACEBOOK_LOGIN_CONFIG_ID;
  delete process.env.FACEBOOK_LOGIN_MODE;
});

describe('facebook oauth', () => {
  it('builds a standard OAuth URL with scopes and state', async () => {
    const start = await facebookAdapter.connect.start({ profileId: 'p1', app }, {});

    expect(start.kind).toBe('redirect');
    if (start.kind !== 'redirect') return;
    expect(start.url).toContain('https://www.facebook.com/v27.0/dialog/oauth');
    expect(start.url).toContain('client_id=fb-app-id');
    expect(start.url).toContain(encodeURIComponent('pages_manage_posts'));
    expect(start.url).toContain('response_type=code');
    expect(start.state).toMatch(/^[a-f0-9]{64}$/);
  });

  it('uses config_id for Facebook Login for Business', async () => {
    process.env.FACEBOOK_LOGIN_MODE = 'business';
    process.env.FACEBOOK_LOGIN_CONFIG_ID = 'config-123';
    const start = await facebookAdapter.connect.start({ profileId: 'p1', app }, {});
    if (start.kind !== 'redirect') throw new Error('expected redirect');
    expect(start.url).toContain('config_id=config-123');
    expect(start.url).not.toContain('scope=');
  });

  it('exchanges the code, discovers Pages across pages and keeps tokens server-side', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('/oauth/access_token') && String(url).includes('fb_exchange_token')) {
          return json({ access_token: 'long-user-token', expires_in: 5184000 });
        }
        if (String(url).includes('/oauth/access_token')) {
          return json({ access_token: 'short-user-token', expires_in: 3600 });
        }
        if (String(url).includes('/me?fields=') || /\/me\?/.test(String(url))) {
          return json({ id: '12345', name: 'Relay Tester' });
        }
        if (String(url).includes('/me/accounts')) {
          if (String(url).includes('after=next')) {
            return json({
              data: [
                {
                  id: '222',
                  name: 'Second Page',
                  access_token: 'page-token-2',
                  tasks: ['MANAGE'],
                },
              ],
            });
          }
          return json({
            data: [
              {
                id: '111',
                name: 'Relay Page',
                access_token: 'page-token-1',
                tasks: ['CREATE_CONTENT'],
                picture: { data: { url: 'https://cdn.example/page.png' } },
              },
            ],
            paging: { cursors: { after: 'next' } },
          });
        }
        return json({ error: { message: 'unexpected call' } }, 500);
      })
    );

    const connected = await facebookAdapter.connect.complete(
      { profileId: 'p1', app },
      { code: 'auth-code' }
    );

    expect(connected.platformAccountRef).toBe('facebook:12345:unselected');
    expect(connected.displayName).toBe('Relay Tester');
    expect(connected.credential.token).toBe('long-user-token');
    const pages = readPendingFacebookPages(connected.credential);
    expect(pages.map((page) => page.id)).toEqual(['111', '222']);
    expect(pages[0]!.accessToken).toBe('page-token-1');
    expect(calls.some((call) => call.url.includes('fb_exchange_token'))).toBe(true);
    expect(calls.some((call) => call.url.includes('/me/accounts'))).toBe(true);
  });
});

describe('facebook publish', () => {
  it('publishes a text/link post with appsecret_proof', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return json({ id: '111_999' });
      })
    );

    const result = await facebookAdapter.publish!.execute(target, [], credential);

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('111_999');
    expect(calls[0]!.url).toBe('https://graph.facebook.com/v27.0/111/feed');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer page-token-1');
    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(form.get('message')).toBe('Hello Facebook Page from Relay');
    expect(form.get('link')).toBe('https://example.com/article');
    expect(form.get('appsecret_proof')).toMatch(/^[a-f0-9]{64}$/);
  });

  it('publishes one image with caption and uses the returned post_id', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return json({ id: 'photo-1', post_id: '111_1001' });
      })
    );

    const image = {
      url: '',
      contentType: 'image/png',
      bytes: Buffer.from([1, 2, 3]),
      filename: 'slide.png',
    };
    const result = await facebookAdapter.publish!.execute(
      { ...target, options: {} },
      [image],
      credential
    );

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('111_1001');
    expect(calls[0]!.url).toBe('https://graph.facebook.com/v27.0/111/photos');
    const form = calls[0]!.init.body as FormData;
    expect(form.get('caption')).toBe('Hello Facebook Page from Relay');
    expect(form.get('published')).toBe('true');
    expect(form.get('source')).toBeTruthy();
    expect(form.get('appsecret_proof')).toMatch(/^[a-f0-9]{64}$/);
  });

  it('uploads multiple images unpublished then creates one feed post with attached_media', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let photoCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith('/photos')) {
          photoCount += 1;
          return json({ id: `photo-${photoCount}` });
        }
        return json({ id: '111_1002' });
      })
    );

    const images = [1, 2].map((index) => ({
      url: '',
      contentType: 'image/jpeg',
      bytes: Buffer.from([index, 2, 3]),
      filename: `slide-${index}.jpg`,
    }));
    const result = await facebookAdapter.publish!.execute(
      { ...target, options: {} },
      images,
      credential
    );

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('111_1002');
    expect(calls).toHaveLength(3);
    expect(calls[0]!.url).toContain('/111/photos');
    expect(calls[1]!.url).toContain('/111/photos');
    expect(calls[2]!.url).toContain('/111/feed');
    expect((calls[0]!.init.body as FormData).get('published')).toBe('false');
    const feed = new URLSearchParams(String(calls[2]!.init.body));
    expect(feed.get('message')).toBe('Hello Facebook Page from Relay');
    expect(feed.get('attached_media[0]')).toBe(JSON.stringify({ media_fbid: 'photo-1' }));
    expect(feed.get('attached_media[1]')).toBe(JSON.stringify({ media_fbid: 'photo-2' }));
  });

  it('refuses to publish before a Page is selected', async () => {
    const result = await facebookAdapter.publish!.execute(
      target,
      [],
      { ...credential, accountRef: 'facebook:12345:unselected' }
    );
    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('not_connected');
  });

  it('maps Graph code 190 to auth_expired and rejects more than 10 images', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: { message: 'Error validating access token', code: 190 } }, 400))
    );
    const unauthorized = await facebookAdapter.publish!.execute(target, [], credential);
    expect(unauthorized.error?.code).toBe('auth_expired');

    const tooMany = await facebookAdapter.publish!.execute(
      { ...target, options: {} },
      Array.from({ length: 11 }, (_value, index) => ({
        url: '',
        contentType: 'image/png',
        bytes: Buffer.from([index]),
      })),
      credential
    );
    expect(tooMany.error?.code).toBe('platform_limitation');
  });
});
