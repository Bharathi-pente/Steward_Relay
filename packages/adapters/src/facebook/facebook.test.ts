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
  delete process.env.FACEBOOK_REEL_POLL_MS;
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
        if (String(url).includes('/111_1002?')) {
          return json({ permalink_url: 'https://www.facebook.com/111/posts/1002' });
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
    expect(result.platformUrl).toBe('https://www.facebook.com/111/posts/1002');
    expect(calls).toHaveLength(4);
    expect(calls[0]!.url).toContain('/111/photos');
    expect(calls[1]!.url).toContain('/111/photos');
    expect(calls[2]!.url).toContain('/111/feed');
    expect(calls[3]!.url).toContain('/111_1002?');
    expect(calls[3]!.url).toContain('fields=permalink_url');
    expect((calls[0]!.init.body as FormData).get('published')).toBe('false');
    const feed = new URLSearchParams(String(calls[2]!.init.body));
    expect(feed.get('message')).toBe('Hello Facebook Page from Relay');
    expect(feed.get('attached_media[0]')).toBe(JSON.stringify({ media_fbid: 'photo-1' }));
    expect(feed.get('attached_media[1]')).toBe(JSON.stringify({ media_fbid: 'photo-2' }));
  });

  it('sends tags and place on a text/link Page feed post', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(init.method) === 'POST') return json({ id: '111_2001' });
        return json({ permalink_url: 'https://www.facebook.com/111/posts/2001' });
      })
    );
    const result = await facebookAdapter.publish!.execute(
      {
        ...target,
        content: 'Tagged Page post',
        options: {
          placeId: '987654321012345',
          facebookTags: [{ id: '123456789012345', name: 'Alice', x: 50, y: 50 }],
        },
      },
      [],
      credential
    );
    expect(result.status).toBe('published');
    expect(calls[0]!.url).toContain('/111/feed');
    const body = new URLSearchParams(String(calls[0]!.init.body));
    expect(body.get('tags')).toBe('123456789012345');
    expect(body.get('place')).toBe('987654321012345');
  });

  it('sends photo tags JSON on single image upload', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(init.method) === 'POST') return json({ id: 'photo-1', post_id: '111_3001' });
        return json({ permalink_url: 'https://www.facebook.com/111/posts/3001' });
      })
    );
    const result = await facebookAdapter.publish!.execute(
      {
        ...target,
        options: {
          facebookTags: [{ id: '123456789012345', x: 25, y: 75, imageIndex: 0 }],
        },
      },
      [
        {
          url: '',
          contentType: 'image/jpeg',
          bytes: Buffer.from('jpeg'),
          filename: 'tagged.jpg',
        },
      ],
      credential
    );
    expect(result.status).toBe('published');
    expect(calls[0]!.url).toContain('/111/photos');
    const form = calls[0]!.init.body as FormData;
    expect(JSON.parse(String(form.get('tags')))).toEqual([
      { tag_uid: '123456789012345', x: 25, y: 75 },
    ]);
  });

  it('attaches carousel photo tags to the selected image and place to the feed post', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let photoCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith('/photos') && String(init.method) === 'POST') {
          photoCount += 1;
          return json({ id: `photo-${photoCount}` });
        }
        if (String(init.method) === 'POST') return json({ id: '111_4001' });
        return json({ permalink_url: 'https://www.facebook.com/111/posts/4001' });
      })
    );
    const images = [1, 2].map((index) => ({
      url: '',
      contentType: 'image/jpeg',
      bytes: Buffer.from([index, 2, 3]),
      filename: `slide-${index}.jpg`,
    }));
    const result = await facebookAdapter.publish!.execute(
      {
        ...target,
        options: {
          placeId: '987654321012345',
          facebookTags: [
            { id: '123456789012345', imageIndex: 0 },
            { id: '234567890123456', imageIndex: 1 },
          ],
        },
      },
      images,
      credential
    );
    expect(result.status).toBe('published');
    const firstPhoto = calls.find((call) => call.url.endsWith('/photos'))!.init.body as FormData;
    const secondPhoto = calls.filter((call) => call.url.endsWith('/photos'))[1]!.init
      .body as FormData;
    expect(JSON.parse(String(firstPhoto.get('tags')))).toEqual([
      { tag_uid: '123456789012345', x: 50, y: 50 },
    ]);
    expect(JSON.parse(String(secondPhoto.get('tags')))).toEqual([
      { tag_uid: '234567890123456', x: 50, y: 50 },
    ]);
    const feedCall = calls.find((call) => call.url.includes('/111/feed'))!;
    const feed = new URLSearchParams(String(feedCall.init.body));
    expect(feed.get('place')).toBe('987654321012345');
    expect(feed.get('tags')).toBeNull();
  });

  it('rejects people tags on a text post without a place and invalid tag IDs', async () => {
    const noPlace = await facebookAdapter.publish!.execute(
      {
        ...target,
        options: { facebookTags: [{ id: '123456789012345' }] },
      },
      [],
      credential
    );
    expect(noPlace.status).toBe('pending');
    expect(noPlace.error?.code).toBe('validation_failed');
    expect(noPlace.error?.message).toContain('Place Page ID');

    const invalidTag = await facebookAdapter.publish!.execute(
      {
        ...target,
        options: {
          placeId: '987654321012345',
          facebookTags: [{ id: 'not-a-user-id' }],
        },
      },
      [],
      credential
    );
    expect(invalidTag.status).toBe('pending');
    expect(invalidTag.error?.code).toBe('validation_failed');
    expect(invalidTag.error?.message).toContain('numeric Facebook user ID');
  });

  it('maps a Graph tag permission rejection to a per-leg platform limitation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: { message: 'Taggable user required', code: 200 } }, 400))
    );
    const result = await facebookAdapter.publish!.execute(
      {
        ...target,
        options: {
          placeId: '987654321012345',
          facebookTags: [{ id: '123456789012345' }],
        },
      },
      [],
      credential
    );
    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('platform_limitation');
    expect(result.error?.message).toContain('Taggable user required');
  });

  it('retries a text feed post without tags when Meta rejects the tag payload', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let postCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(init.method) === 'POST') {
          postCount += 1;
          const body = new URLSearchParams(String(init.body));
          if (body.has('tags')) {
            return json(
              { error: { message: '(#100) The global id 61592308332791 is not allowed for this call', code: 100 } },
              400
            );
          }
          return json({ id: '111_2002' });
        }
        return json({ permalink_url: 'https://www.facebook.com/111/posts/2002' });
      })
    );
    const result = await facebookAdapter.publish!.execute(
      {
        ...target,
        content: 'Tagged text post',
        options: {
          placeId: '987654321012345',
          facebookTags: [{ id: '61592308332791', name: 'Bharathi', x: 50, y: 50 }],
        },
      },
      [],
      credential
    );
    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('111_2002');
    expect(result.warning?.code).toBe('tag_not_applied');
    expect(result.warning?.message).toContain('global id');
    expect(postCount).toBe(2);
    const retryBody = new URLSearchParams(
      String(calls.filter((call) => String(call.init.method) === 'POST')[1]!.init.body)
    );
    expect(retryBody.get('tags')).toBeNull();
    expect(retryBody.get('place')).toBeNull();
  });

  it('retries a single photo upload without tags when Meta rejects the tag payload', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let photoAttempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith('/photos') && String(init.method) === 'POST') {
          photoAttempts += 1;
          const form = init.body as FormData;
          if (form.get('tags')) {
            return json(
              { error: { message: '(#100) The global id 61592308332791 is not allowed for this call', code: 100 } },
              400
            );
          }
          return json({ id: 'photo-1', post_id: '111_6001' });
        }
        return json({ permalink_url: 'https://www.facebook.com/111/posts/6001' });
      })
    );
    const result = await facebookAdapter.publish!.execute(
      {
        ...target,
        options: {
          facebookTags: [{ id: '61592308332791', name: 'Bharathi', x: 50, y: 50, imageIndex: 0 }],
        },
      },
      [{ url: '', contentType: 'image/jpeg', bytes: Buffer.from('jpeg'), filename: 'tagged.jpg' }],
      credential
    );
    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('111_6001');
    expect(result.warning?.code).toBe('tag_not_applied');
    expect(result.warning?.message).toContain('global id');
    expect(photoAttempts).toBe(2);
    const photoCalls = calls.filter((call) => call.url.endsWith('/photos'));
    expect((photoCalls[0]!.init.body as FormData).get('tags')).toContain('61592308332791');
    expect((photoCalls[1]!.init.body as FormData).get('tags')).toBeNull();
  });

  it('retries a rejected carousel photo without tags and still publishes the carousel', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let photoAttempts = 0;
    let uploadedCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith('/photos') && String(init.method) === 'POST') {
          photoAttempts += 1;
          const form = init.body as FormData;
          if (photoAttempts === 1 && form.get('tags')) {
            return json(
              { error: { message: '(#100) The global id 61592308332791 is not allowed for this call', code: 100 } },
              400
            );
          }
          uploadedCount += 1;
          return json({ id: `photo-${uploadedCount}` });
        }
        if (String(init.method) === 'POST') return json({ id: '111_7001' });
        return json({ permalink_url: 'https://www.facebook.com/111/posts/7001' });
      })
    );
    const images = [1, 2].map((index) => ({
      url: '',
      contentType: 'image/jpeg',
      bytes: Buffer.from([index, 2, 3]),
      filename: `slide-${index}.jpg`,
    }));
    const result = await facebookAdapter.publish!.execute(
      {
        ...target,
        options: {
          facebookTags: [{ id: '61592308332791', imageIndex: 0 }],
        },
      },
      images,
      credential
    );
    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('111_7001');
    expect(result.warning?.code).toBe('tag_not_applied');
    expect(photoAttempts).toBe(3);
    const feedCall = calls.find((call) => call.url.includes('/111/feed'))!;
    const feed = new URLSearchParams(String(feedCall.init.body));
    expect(feed.get('attached_media[0]')).toBe(JSON.stringify({ media_fbid: 'photo-1' }));
    expect(feed.get('attached_media[1]')).toBe(JSON.stringify({ media_fbid: 'photo-2' }));
  });

  it('does not retry photo uploads on transient server errors', async () => {
    const fetchMock = vi.fn(async () =>
      json({ error: { message: 'An unknown error has occurred', code: 2 } }, 500)
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await facebookAdapter.publish!.execute(
      {
        ...target,
        options: { facebookTags: [{ id: '61592308332791', imageIndex: 0 }] },
      },
      [{ url: '', contentType: 'image/jpeg', bytes: Buffer.from('jpeg'), filename: 'tagged.jpg' }],
      credential
    );
    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('provider_unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uploads a Page feed video with source, title and description', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(init.method) === 'POST') return json({ id: 'video-9001' });
        return json({ permalink_url: 'https://www.facebook.com/111/videos/9001' });
      })
    );
    const videoBytes = Buffer.from('mp4-video-bytes');
    const result = await facebookAdapter.publish!.execute(
      {
        ...target,
        content: 'Watch this video',
        options: { videoType: 'video', title: 'Launch video' },
      },
      [{ url: '', contentType: 'video/mp4', bytes: videoBytes, filename: 'launch.mp4' }],
      credential
    );
    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('video-9001');
    expect(result.platformUrl).toBe('https://www.facebook.com/111/videos/9001');
    expect(calls[0]!.url).toBe('https://graph-video.facebook.com/v27.0/111/videos');
    const form = calls[0]!.init.body as FormData;
    expect(form.get('source')).toBeTruthy();
    expect(form.get('title')).toBe('Launch video');
    expect(form.get('description')).toBe('Watch this video');
    expect(form.get('published')).toBe('true');
    expect(form.get('appsecret_proof')).toBeTruthy();
  });

  it('publishes a Reel through start, upload, status polling and finish', async () => {
    process.env.FACEBOOK_REEL_POLL_MS = '10';
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let statusCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('rupload.facebook.com')) return json({ success: true });
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith('/video_reels') && String(init.method) === 'POST') {
          const body = new URLSearchParams(String(init.body));
          if (body.get('upload_phase') === 'start') {
            return json({
              video_id: 'reel-7001',
              upload_url: 'https://rupload.facebook.com/video-upload/v27.0/reel-7001',
            });
          }
          return json({ success: true, post_id: '111_7001' });
        }
        if (parsed.pathname.endsWith('/reel-7001') && String(init.method) !== 'POST') {
          statusCalls += 1;
          return json({ status: { video_status: statusCalls === 1 ? 'processing' : 'ready' } });
        }
        return json({ permalink_url: 'https://www.facebook.com/reel/7001' });
      })
    );
    const videoBytes = Buffer.from('vertical-reel-bytes');
    const result = await facebookAdapter.publish!.execute(
      {
        ...target,
        content: 'Reel caption #launch',
        options: { videoType: 'reel', title: 'Launch Reel', isAiGenerated: true },
      },
      [{ url: '', contentType: 'video/mp4', bytes: videoBytes, filename: 'reel.mp4' }],
      credential
    );
    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('111_7001');
    expect(result.platformUrl).toBe('https://www.facebook.com/reel/7001');

    const startCall = calls.find(
      (call) =>
        call.url.includes('/111/video_reels') &&
        new URLSearchParams(String(call.init.body)).get('upload_phase') === 'start'
    )!;
    expect(startCall.init.method).toBe('POST');
    expect(startCall.init.headers).toMatchObject({ authorization: 'Bearer page-token-1' });

    const uploadCall = calls.find((call) => call.url.includes('rupload.facebook.com'))!;
    expect(uploadCall.init.headers).toMatchObject({
      authorization: 'OAuth page-token-1',
      offset: '0',
      file_size: String(videoBytes.length),
      'content-type': 'application/octet-stream',
    });
    expect(Buffer.from(uploadCall.init.body as Uint8Array)).toEqual(videoBytes);
    expect(statusCalls).toBe(2);

    const finishCall = calls.find(
      (call) =>
        call.url.includes('/111/video_reels') &&
        new URLSearchParams(String(call.init.body)).get('upload_phase') === 'finish'
    )!;
    const finishBody = new URLSearchParams(String(finishCall.init.body));
    expect(finishBody.get('video_id')).toBe('reel-7001');
    expect(finishBody.get('video_state')).toBe('PUBLISHED');
    expect(finishBody.get('description')).toBe('Reel caption #launch');
    expect(finishBody.get('title')).toBe('Launch Reel');
    expect(finishBody.get('is_ai_generated')).toBe('true');
    expect(finishBody.get('appsecret_proof')).toBeTruthy();
  });

  it('resumes an interrupted Reel upload from bytes_transfered', async () => {
    process.env.FACEBOOK_REEL_POLL_MS = '10';
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let uploadCalls = 0;
    let statusCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('rupload.facebook.com')) {
          uploadCalls += 1;
          if (uploadCalls === 1) {
            return json({ error: { message: 'Partial request', code: 1 } }, 400);
          }
          return json({ success: true });
        }
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith('/video_reels') && String(init.method) === 'POST') {
          const body = new URLSearchParams(String(init.body));
          if (body.get('upload_phase') === 'start') {
            return json({
              video_id: 'reel-7002',
              upload_url: 'https://rupload.facebook.com/video-upload/reel-7002',
            });
          }
          return json({ success: true, post_id: '111_7002' });
        }
        if (parsed.pathname.endsWith('/reel-7002')) {
          statusCalls += 1;
          if (statusCalls === 1) {
            return json({
              status: {
                video_status: 'processing',
                uploading_phase: { status: 'in_progress', bytes_transfered: 5 },
              },
            });
          }
          return json({ status: { video_status: 'ready' } });
        }
        return json({ permalink_url: 'https://www.facebook.com/reel/7002' });
      })
    );
    const videoBytes = Buffer.from('0123456789');
    const result = await facebookAdapter.publish!.execute(
      {
        ...target,
        content: 'Resume reel',
        options: { videoType: 'reel' },
      },
      [{ url: '', contentType: 'video/mp4', bytes: videoBytes, filename: 'reel.mp4' }],
      credential
    );
    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('111_7002');
    const uploadCallsList = calls.filter((call) => call.url.includes('rupload.facebook.com'));
    expect(uploadCallsList).toHaveLength(2);
    expect(uploadCallsList[1]!.init.headers).toMatchObject({
      offset: '5',
      file_size: String(videoBytes.length),
    });
    expect(Buffer.from(uploadCallsList[1]!.init.body as Uint8Array)).toEqual(videoBytes.subarray(5));
  });

  it('surfaces Reel processing errors and Reel spec rejection hints without finishing', async () => {
    process.env.FACEBOOK_REEL_POLL_MS = '10';
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('rupload.facebook.com')) return json({ success: true });
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith('/video_reels') && String(init.method) === 'POST') {
          return json({
            video_id: 'reel-bad',
            upload_url: 'https://rupload.facebook.com/video-upload/reel-bad',
          });
        }
        if (parsed.pathname.endsWith('/reel-bad')) {
          return json({
            status: {
              video_status: 'error',
              processing_phase: {
                status: 'error',
                error: { message: 'Resolution too low. Video must have a minimum resolution of 540p.' },
              },
            },
          });
        }
        return json({});
      })
    );
    const badReel = await facebookAdapter.publish!.execute(
      {
        ...target,
        content: 'Bad resolution',
        options: { videoType: 'reel' },
      },
      [{ url: '', contentType: 'video/mp4', bytes: Buffer.from('reel'), filename: 'reel.mp4' }],
      credential
    );
    expect(badReel.status).toBe('pending');
    expect(badReel.error?.code).toBe('platform_limitation');
    expect(badReel.error?.message).toContain('minimum resolution of 540p');
    expect(
      calls.some(
        (call) =>
          call.url.includes('/video_reels') &&
          new URLSearchParams(String(call.init.body)).get('upload_phase') === 'finish'
      )
    ).toBe(false);

    vi.unstubAllGlobals();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json(
          {
            error: {
              message: 'The video you tried to upload has a duration that isn\'t supported',
              code: 1363128,
            },
          },
          400
        )
      )
    );
    const specRejected = await facebookAdapter.publish!.execute(
      {
        ...target,
        content: 'Bad duration',
        options: { videoType: 'reel' },
      },
      [{ url: '', contentType: 'video/mp4', bytes: Buffer.from('reel'), filename: 'reel.mp4' }],
      credential
    );
    expect(specRejected.status).toBe('pending');
    expect(specRejected.error?.code).toBe('platform_limitation');
    expect(specRejected.error?.message).toContain('3 and 90 seconds');
  });

  it('validates Facebook video constraints before calling Meta', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const video = { url: '', contentType: 'video/mp4', bytes: Buffer.from('video'), filename: 'v.mp4' };
    const image = { url: '', contentType: 'image/jpeg', bytes: Buffer.from('img'), filename: 'i.jpg' };

    const mixed = await facebookAdapter.publish!.execute(
      { ...target, options: { videoType: 'video' } },
      [video, image],
      credential
    );
    expect(mixed.error?.code).toBe('validation_failed');

    const twoVideos = await facebookAdapter.publish!.execute(
      { ...target, options: { videoType: 'video' } },
      [video, { ...video, filename: 'v2.mp4' }],
      credential
    );
    expect(twoVideos.error?.code).toBe('platform_limitation');

    const webm = await facebookAdapter.publish!.execute(
      { ...target, options: { videoType: 'video' } },
      [{ ...video, contentType: 'video/webm', filename: 'v.webm' }],
      credential
    );
    expect(webm.error?.code).toBe('platform_limitation');

    const oversized = await facebookAdapter.publish!.execute(
      { ...target, options: { videoType: 'video' } },
      [{ ...video, bytes: Buffer.alloc(50 * 1024 * 1024 + 1) }],
      credential
    );
    expect(oversized.error?.code).toBe('platform_limitation');

    const linked = await facebookAdapter.publish!.execute(
      { ...target, options: { videoType: 'video', link: 'https://example.com' } },
      [video],
      credential
    );
    expect(linked.error?.code).toBe('validation_failed');

    const tagged = await facebookAdapter.publish!.execute(
      {
        ...target,
        options: { videoType: 'video', facebookTags: [{ id: '123456789012345' }] },
      },
      [video],
      credential
    );
    expect(tagged.error?.code).toBe('validation_failed');

    const badType = await facebookAdapter.publish!.execute(
      { ...target, options: { videoType: 'story' } },
      [video],
      credential
    );
    expect(badType.error?.code).toBe('validation_failed');

    const longTitle = await facebookAdapter.publish!.execute(
      { ...target, options: { videoType: 'video', title: 'x'.repeat(256) } },
      [video],
      credential
    );
    expect(longTitle.error?.code).toBe('platform_limitation');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps Reel rate-limit errors to provider_unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({ error: { message: 'Calls to this api have exceeded the rate limit.', code: 613 } }, 400)
      )
    );
    const result = await facebookAdapter.publish!.execute(
      { ...target, content: 'Rate limited reel', options: { videoType: 'reel' } },
      [{ url: '', contentType: 'video/mp4', bytes: Buffer.from('video'), filename: 'reel.mp4' }],
      credential
    );
    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('provider_unavailable');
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
