import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  instagramAdapter,
  readPendingInstagramAccounts,
  replyToInstagramComment,
} from './index';

const app = {
  clientId: 'ig-app-id',
  clientSecret: 'ig-app-secret',
  redirectUri: 'https://relay.example.com/api/v1/connect/instagram/callback',
  scopes: 'instagram_business_basic,instagram_business_content_publish',
};

const credential = {
  token: 'ig-long-token',
  accountRef: '17841400000000001',
  extra: { instagramUserId: '17841400000000001' },
};

const target = {
  postId: 'p1',
  accountId: 'a1',
  platform: 'instagram' as const,
  content: 'Hello Instagram from Relay',
  options: {},
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  process.env.INSTAGRAM_GRAPH_API_VERSION = 'v27.0';
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.INSTAGRAM_GRAPH_API_VERSION;
});

describe('instagram adapter', () => {
  it('builds an Instagram Login OAuth URL with business scopes and state', async () => {
    const start = await instagramAdapter.connect.start({ profileId: 'p1', app }, {});
    expect(start.kind).toBe('redirect');
    if (start.kind !== 'redirect') return;
    expect(start.url).toContain('https://www.instagram.com/oauth/authorize');
    expect(start.url).toContain('client_id=ig-app-id');
    expect(start.url).toContain(encodeURIComponent('instagram_business_content_publish'));
    expect(start.url).toContain('response_type=code');
    expect(start.state).toMatch(/^[a-f0-9]{64}$/);
  });

  it('parses Instagram DM webhooks into normalized message events', () => {
    const raw = Buffer.from(
      JSON.stringify({
        object: 'instagram',
        entry: [
          {
            id: '17841400000000001',
            time: 1766000000000,
            messaging: [
              {
                sender: { id: 'igsid-1' },
                recipient: { id: '17841400000000001' },
                timestamp: 1766000000000,
                message: { mid: 'mid-1', text: 'hello from IG' },
              },
            ],
          },
        ],
      })
    );
    const events = instagramAdapter.webhook.parse(raw, new Headers());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      platform: 'instagram',
      accountRef: '17841400000000001',
      kind: 'message.created',
      eventId: 'ig:17841400000000001:msg:mid-1',
      conversation: { ref: 'igsid-1' },
      message: { ref: 'mid-1', direction: 'inbound', text: 'hello from IG' },
    });
  });

  it('publishes a single image via container, status poll, publish and permalink', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const value = String(url);
        calls.push(`${init?.method ?? 'GET'} ${value}`);
        if (init?.method === 'POST' && value.includes('/17841400000000001/media?')) {
          return json({ id: 'container-1' });
        }
        if (value.includes('/container-1?')) {
          return json({ status_code: 'FINISHED', status: 'ready' });
        }
        if (init?.method === 'POST' && value.includes('/media_publish?')) {
          return json({ id: 'media-1' });
        }
        if (value.includes('/media-1?') && value.includes('fields=permalink')) {
          return json({ permalink: 'https://www.instagram.com/p/abc123/' });
        }
        return json({ error: { message: 'unexpected call' } }, 500);
      })
    );

    const result = await instagramAdapter.publish!.execute(
      target,
      [
        {
          url: 'https://relay.example.com/api/media/public/asset-1?expires=1&signature=x',
          contentType: 'image/jpeg',
          bytes: Buffer.from('jpeg-bytes'),
        },
      ],
      credential
    );

    expect(result).toMatchObject({
      status: 'published',
      platformPostRef: 'media-1',
      platformUrl: 'https://www.instagram.com/p/abc123/',
    });
    expect(calls.some((call) => call.includes('is_carousel_item'))).toBe(false);
  });

  it('rejects missing media and non-JPEG images before calling Meta', async () => {
    const noImage = await instagramAdapter.publish!.execute(target, [], credential);
    expect(noImage.status).toBe('pending');
    expect(noImage.error?.message).toContain('JPEG image');

    const png = await instagramAdapter.publish!.execute(
      target,
      [
        {
          url: 'https://relay.example.com/api/media/public/asset-1',
          contentType: 'image/png',
          bytes: Buffer.from('png-bytes'),
        },
      ],
      credential
    );
    expect(png.status).toBe('pending');
    expect(png.error?.message).toContain('JPEG images only');
  });

  it('replies to a public Instagram comment through the replies endpoint', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        expect(String(url)).toContain('/comment-123/replies?');
        expect(init?.method).toBe('POST');
        return json({ id: 'reply-456' });
      })
    );
    const result = await replyToInstagramComment({
      commentId: 'comment-123',
      accessToken: 'ig-long-token',
      message: 'Thanks for the feedback!',
    });
    expect(result.commentId).toBe('reply-456');
  });

  it('builds a Facebook Login for Business URL with config_id and no legacy scopes', async () => {
    const unifiedApp = {
      ...app,
      clientId: 'meta-app-id',
      clientSecret: 'meta-app-secret',
      loginMode: 'unified',
      configId: '1234567890123456',
      scopes: 'instagram_business_basic,instagram_business_content_publish',
    };
    const start = await instagramAdapter.connect.start({ profileId: 'p1', app: unifiedApp }, {});
    expect(start.kind).toBe('redirect');
    if (start.kind !== 'redirect') return;
    expect(start.url).toContain('https://www.facebook.com/v27.0/dialog/oauth?');
    expect(start.url).toContain('client_id=meta-app-id');
    expect(start.url).toContain('config_id=1234567890123456');
    expect(start.url).toContain('response_type=code');
    expect(start.url).not.toContain('scope=');
    expect(start.url).not.toContain('instagram_business_');
    expect(start.url).not.toContain('instagram.com/oauth');
  });

  it('requires a Configuration ID for Unified Login', async () => {
    await expect(
      instagramAdapter.connect.start(
        {
          profileId: 'p1',
          app: {
            ...app,
            loginMode: 'unified',
            configId: '',
          },
        },
        {}
      )
    ).rejects.toThrow(/Configuration ID/);
  });

  it('exchanges a Unified Login code and discovers assigned Instagram accounts', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const value = String(url);
        calls.push({ url: value, method: init?.method });
        if (value.includes('graph.facebook.com/v27.0/oauth/access_token')) {
          return json({ access_token: 'suat-token-1', token_type: 'bearer' });
        }
        if (value.includes('/v27.0/me?') && value.includes('client_business_id')) {
          return json({ id: 'app-scoped-user-1', client_business_id: 'biz-123' });
        }
        if (value.includes('/me/assigned_instagram_accounts')) {
          return json({
            data: [
              { id: '17841400000000001', username: 'relay_ig' },
              { id: '17841400000000002', username: 'second_ig' },
            ],
          });
        }
        return json({ error: { message: 'unexpected call' } }, 500);
      })
    );

    const connected = await instagramAdapter.connect.complete(
      {
        profileId: 'p1',
        app: {
          ...app,
          clientId: 'meta-app-id',
          clientSecret: 'meta-app-secret',
          loginMode: 'unified',
          configId: '1234567890123456',
        },
      },
      { code: 'unified-code' }
    );

    expect(connected.platformAccountRef).toBe('unified:biz-123:unselected');
    expect(connected.displayName).toBe('Instagram business (2 accounts)');
    expect(connected.credential.token).toBe('suat-token-1');
    expect(connected.credential.refreshToken).toBeUndefined();
    expect(connected.credential.expiresAt).toBeUndefined();
    expect(connected.credential.extra).toMatchObject({
      instagramLoginFlow: 'unified',
      clientBusinessId: 'biz-123',
      appScopedUserId: 'app-scoped-user-1',
      configId: '1234567890123456',
      metaAppId: 'meta-app-id',
    });
    expect(readPendingInstagramAccounts(connected.credential)).toHaveLength(2);
    const tokenCall = calls.find((call) => call.url.includes('/oauth/access_token'));
    expect(tokenCall?.url).toContain('client_id=meta-app-id');
    expect(tokenCall?.url).toContain('client_secret=meta-app-secret');
    expect(tokenCall?.url).toContain('code=unified-code');
    expect(tokenCall?.url).not.toContain('redirect_uri=');
    const accountsCall = calls.find((call) => call.url.includes('/assigned_instagram_accounts'));
    expect(accountsCall?.url).toContain('graph.facebook.com');
  });

  it('fails clearly when Unified Login shares no Instagram accounts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const value = String(url);
        if (value.includes('/oauth/access_token')) return json({ access_token: 'suat-token-1' });
        if (value.includes('client_business_id')) {
          return json({ id: 'app-scoped-user-1', client_business_id: 'biz-123' });
        }
        if (value.includes('/assigned_instagram_accounts')) return json({ data: [] });
        return json({ error: { message: 'unexpected call' } }, 500);
      })
    );
    await expect(
      instagramAdapter.connect.complete(
        { profileId: 'p1', app: { ...app, loginMode: 'unified', configId: '1234567890123456' } },
        { code: 'code' }
      )
    ).rejects.toThrow(/No Instagram professional accounts/);
  });

  it('publishes a Unified Login image through graph.facebook.com with the SUAT', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const value = String(url);
        calls.push({ url: value, method: init?.method ?? 'GET' });
        if (init?.method === 'POST' && value.includes('/17841400000000001/media?')) {
          return json({ id: 'container-u1' });
        }
        if (value.includes('/container-u1?')) return json({ status_code: 'FINISHED' });
        if (init?.method === 'POST' && value.includes('/media_publish?')) {
          return json({ id: 'media-u1' });
        }
        if (value.includes('/media-u1?') && value.includes('permalink')) {
          return json({ permalink: 'https://www.instagram.com/p/unified123/' });
        }
        return json({ error: { message: 'unexpected call' } }, 500);
      })
    );
    const result = await instagramAdapter.publish!.execute(
      target,
      [
        {
          url: 'https://relay.example.com/api/media/public/asset-u1?expires=1&signature=x',
          contentType: 'image/jpeg',
          bytes: Buffer.from('jpeg'),
        },
      ],
      { ...credential, token: 'suat-token-1', extra: { instagramLoginFlow: 'unified' } }
    );
    expect(result).toMatchObject({
      status: 'published',
      platformPostRef: 'media-u1',
      platformUrl: 'https://www.instagram.com/p/unified123/',
    });
    expect(calls.every((call) => call.url.startsWith('https://graph.facebook.com/v27.0/'))).toBe(
      true
    );
    expect(calls.some((call) => call.url.includes('graph.instagram.com'))).toBe(false);
    expect(calls.some((call) => call.url.includes('access_token=suat-token-1'))).toBe(true);
  });

  it('publishes a multi-image carousel with child containers and a parent container', async () => {
    const bodies: string[] = [];
    let childNumber = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const value = String(url);
        const body = typeof init?.body === 'string' ? init.body : '';
        if (init?.method === 'POST' && value.includes('/media?') && !value.includes('media_publish')) {
          bodies.push(body);
          if (body.includes('is_carousel_item=true')) {
            childNumber += 1;
            return json({ id: `child-${childNumber}` });
          }
          if (body.includes('media_type=CAROUSEL')) return json({ id: 'parent-1' });
          return json({ id: 'unexpected' });
        }
        if (value.includes('/child-') || value.includes('/parent-1?')) {
          return json({ status_code: 'FINISHED' });
        }
        if (init?.method === 'POST' && value.includes('/media_publish?')) {
          return json({ id: 'media-carousel-1' });
        }
        if (value.includes('/media-carousel-1?')) return json({});
        return json({ error: { message: 'unexpected call' } }, 500);
      })
    );
    const image = {
      url: 'https://relay.example.com/api/media/public/asset?expires=1&signature=x',
      contentType: 'image/jpeg',
      bytes: Buffer.from('jpeg'),
    };
    const result = await instagramAdapter.publish!.execute(
      target,
      [image, image],
      { ...credential, token: 'suat-token-1', extra: { instagramLoginFlow: 'unified' } }
    );
    expect(result).toMatchObject({ status: 'published', platformPostRef: 'media-carousel-1' });
    expect(bodies.filter((body) => body.includes('is_carousel_item=true'))).toHaveLength(2);
    expect(bodies.some((body) => body.includes('media_type=CAROUSEL'))).toBe(true);
  });

  it('publishes an MP4 video as an Instagram Reel', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const value = String(url);
        const body = typeof init?.body === 'string' ? init.body : '';
        if (init?.method === 'POST' && value.includes('/media?')) {
          bodies.push(body);
          return json({ id: 'reel-container-1' });
        }
        if (value.includes('/reel-container-1?')) return json({ status_code: 'FINISHED' });
        if (init?.method === 'POST' && value.includes('/media_publish?')) {
          return json({ id: 'reel-media-1' });
        }
        if (value.includes('/reel-media-1?')) {
          return json({ permalink: 'https://www.instagram.com/reel/abc/' });
        }
        return json({ error: { message: 'unexpected call' } }, 500);
      })
    );
    const result = await instagramAdapter.publish!.execute(
      { ...target, content: 'My Reel caption' },
      [
        {
          url: 'https://relay.example.com/api/media/public/video-asset?expires=1&signature=x',
          contentType: 'video/mp4',
          bytes: Buffer.from('mp4-bytes'),
        },
      ],
      { ...credential, token: 'suat-token-1', extra: { instagramLoginFlow: 'unified' } }
    );
    expect(result).toMatchObject({
      status: 'published',
      platformPostRef: 'reel-media-1',
      platformUrl: 'https://www.instagram.com/reel/abc/',
    });
    expect(bodies[0]).toContain('media_type=REELS');
    expect(bodies[0]).toContain('video_url=');
  });

  it('resolves an Instagram participant profile into name, username and avatar', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        expect(String(url)).toContain('/igsid-123?');
        expect(String(url)).toContain('fields=name%2Cusername%2Cprofile_pic');
        return json({
          name: 'Relay Tester',
          username: 'relay_tester',
          profile_pic: 'https://cdn.example/ig.jpg',
        });
      })
    );
    const profile = await instagramAdapter.inbox!.lookupParticipant?.(
      {
        id: 'a1',
        platform: 'instagram',
        platformAccountRef: '17841400000000001',
      },
      { ...credential, token: 'suat-token-1', extra: { instagramLoginFlow: 'unified' } },
      'igsid-123'
    );
    expect(profile).toMatchObject({
      name: 'Relay Tester',
      handle: 'relay_tester',
      platformUserRef: 'igsid-123',
      avatarUrl: 'https://cdn.example/ig.jpg',
    });
  });

  it('subscribes an account to Instagram webhooks on the Unified Login host', async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({
          url: String(url),
          method: init?.method,
          body: typeof init?.body === 'string' ? init.body : undefined,
        });
        return json({ success: true });
      })
    );
    const result = await instagramAdapter.connect.subscribe?.(
      {
        id: 'a1',
        platform: 'instagram',
        platformAccountRef: '17841400000000001',
      },
      { ...credential, token: 'suat-token-1', extra: { instagramLoginFlow: 'unified' } }
    );
    expect(result).toEqual({ subscribed: true });
    expect(calls[0]?.url).toContain('https://graph.facebook.com/v27.0/');
    expect(calls[0]?.url).toContain('/17841400000000001/subscribed_apps?');
    expect(calls[0]?.url).toContain('access_token=suat-token-1');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.body).toContain('subscribed_fields=');
    expect(calls[0]?.body).toContain('comments');
    expect(calls[0]?.body).toContain('messages');
  });
});
