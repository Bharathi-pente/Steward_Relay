import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchThreadsReplies,
  replyToThreads,
  threadsAdapter,
} from './index';

const app = {
  clientId: 'threads-app-id',
  clientSecret: 'threads-app-secret',
  redirectUri: 'https://relay.example.com/api/v1/connect/threads/callback',
  scopes: 'threads_basic,threads_content_publish',
};

const credential = {
  token: 'threads-long-token',
  refreshToken: 'threads-long-token',
  accountRef: 'threads-user-1',
  extra: {
    threadsUserId: 'threads-user-1',
    threadsUsername: 'relay_tester',
    graphVersion: 'v1.0',
  },
};

const target = {
  postId: 'p1',
  accountId: 'a1',
  platform: 'threads' as const,
  content: 'Hello Threads from Relay',
  options: {},
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  process.env.THREADS_APP_ID = 'threads-app-id';
  process.env.THREADS_APP_SECRET = 'threads-app-secret';
  process.env.THREADS_REDIRECT_URI = 'https://relay.example.com/api/v1/connect/threads/callback';
  process.env.THREADS_AUTH_URL = 'https://www.threads.com/oauth/authorize';
  process.env.THREADS_GRAPH_ORIGIN = 'https://graph.threads.net';
  process.env.THREADS_API_VERSION = 'v1.0';
  process.env.THREADS_POLL_MS = '5';
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.THREADS_POLL_MS;
});

describe('threads oauth', () => {
  it('builds an authorize URL with scopes and state', async () => {
    const start = await threadsAdapter.connect.start({ profileId: 'p1', app }, {});
    expect(start.kind).toBe('redirect');
    if (start.kind !== 'redirect') return;
    const url = new URL(start.url);
    expect(url.origin + url.pathname).toBe('https://www.threads.com/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('threads-app-id');
    expect(url.searchParams.get('redirect_uri')).toBe(app.redirectUri);
    expect(url.searchParams.get('scope')).toBe('threads_basic,threads_content_publish');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('state')).toBe(start.state);
    expect(start.state).toMatch(/^[a-f0-9]{64}$/);
  });

  it('exchanges the code, upgrades to a long-lived token and verifies identity', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith('/oauth/access_token')) {
          return json({ access_token: 'short-token', user_id: 'threads-user-1' });
        }
        if (String(url).includes('/access_token?grant_type=th_exchange_token')) {
          return json({ access_token: 'long-token', expires_in: 5184000 });
        }
        if (String(url).endsWith('/v1.0/me?fields=id%2Cusername')) {
          return json({ id: 'threads-user-1', username: 'relay_tester' });
        }
        return json({}, 404);
      })
    );

    const connected = await threadsAdapter.connect.complete({ profileId: 'p1', app }, { code: 'auth-code' });
    expect(connected.platformAccountRef).toBe('threads-user-1');
    expect(connected.displayName).toBe('@relay_tester');
    expect(connected.credential.token).toBe('long-token');
    expect(connected.credential.refreshToken).toBe('long-token');
    expect(connected.credential.expiresAt).toBeTruthy();
    expect(connected.credential.extra).toMatchObject({
      threadsUserId: 'threads-user-1',
      threadsUsername: 'relay_tester',
    });

    const tokenCall = calls.find((call) => call.url.endsWith('/oauth/access_token'))!;
    const form = new URLSearchParams(String(tokenCall.init?.body));
    expect(form.get('client_id')).toBe('threads-app-id');
    expect(form.get('client_secret')).toBe('threads-app-secret');
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('redirect_uri')).toBe(app.redirectUri);
    expect(form.get('code')).toBe('auth-code');
    const longCall = calls.find((call) => call.url.includes('/access_token?grant_type=th_exchange_token'))!;
    expect(longCall.url).toContain('client_secret=threads-app-secret');
    expect(longCall.url).toContain('access_token=short-token');
  });

  it('refreshes a long-lived token and reports health', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/refresh_access_token')) {
          return json({ access_token: 'fresh-token', expires_in: 5184000 });
        }
        if (String(url).includes('/v1.0/me')) {
          return json({ id: 'threads-user-1', username: 'relay_tester' });
        }
        return json({}, 404);
      })
    );
    const refreshed = await threadsAdapter.connect.refresh!(
      { id: 'a1', platform: 'threads', platformAccountRef: 'threads-user-1' },
      credential
    );
    expect(refreshed.token).toBe('fresh-token');
    expect(refreshed.refreshToken).toBe('fresh-token');
    const health = await threadsAdapter.connect.health(
      { id: 'a1', platform: 'threads', platformAccountRef: 'threads-user-1' },
      credential
    );
    expect(health.tokenValid).toBe(true);
    expect(health.canPost).toBe(true);
    expect(health.needsReconnect).toBe(false);
  });
});

describe('threads publishing', () => {
  it('publishes a text post through create, status, publish and permalink', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith('/v1.0/me/threads') && init?.method === 'POST') {
          return json({ id: 'container-1' });
        }
        if (parsed.pathname.endsWith('/v1.0/container-1')) {
          return json({ status: 'FINISHED' });
        }
        if (parsed.pathname.endsWith('/v1.0/me/threads_publish') && init?.method === 'POST') {
          return json({ id: 'post-100' });
        }
        if (parsed.pathname.endsWith('/v1.0/post-100')) {
          return json({
            id: 'post-100',
            text: 'Hello Threads from Relay',
            permalink: 'https://www.threads.net/@relay_tester/post/post-100',
          });
        }
        return json({}, 404);
      })
    );

    const result = await threadsAdapter.publish!.execute(target, [], credential);
    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('post-100');
    expect(result.platformUrl).toBe('https://www.threads.net/@relay_tester/post/post-100');

    const createCall = calls.find((call) => call.url.endsWith('/v1.0/me/threads'))!;
    const createForm = new URLSearchParams(String(createCall.init?.body));
    expect(createForm.get('media_type')).toBe('TEXT');
    expect(createForm.get('text')).toBe('Hello Threads from Relay');
    expect(createCall.init?.headers).toMatchObject({ authorization: 'Bearer threads-long-token' });
    const publishCall = calls.find((call) => call.url.endsWith('/v1.0/me/threads_publish'))!;
    expect(new URLSearchParams(String(publishCall.init?.body)).get('creation_id')).toBe('container-1');
  });

  it('waits through IN_PROGRESS and publishes a single image with public URL', async () => {
    let statusCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith('/v1.0/me/threads') && init?.method === 'POST') {
          const form = new URLSearchParams(String(init.body));
          expect(form.get('media_type')).toBe('IMAGE');
          expect(form.get('image_url')).toBe('https://relay.example.com/api/media/public/img-1?sig=x');
          expect(form.get('text')).toBe('Image caption');
          return json({ id: 'container-img' });
        }
        if (parsed.pathname.endsWith('/v1.0/container-img')) {
          statusCalls += 1;
          return json({ status: statusCalls === 1 ? 'IN_PROGRESS' : 'FINISHED' });
        }
        if (parsed.pathname.endsWith('/v1.0/me/threads_publish')) return json({ id: 'post-img' });
        if (parsed.pathname.endsWith('/v1.0/post-img')) {
          return json({ id: 'post-img', permalink: 'https://www.threads.net/@relay_tester/post/post-img' });
        }
        return json({}, 404);
      })
    );
    const result = await threadsAdapter.publish!.execute(
      { ...target, content: 'Image caption' },
      [
        {
          url: 'https://relay.example.com/api/media/public/img-1?sig=x',
          contentType: 'image/jpeg',
          bytes: Buffer.from('jpeg'),
          filename: 'photo.jpg',
        },
      ],
      credential
    );
    expect(result.status).toBe('published');
    expect(statusCalls).toBe(2);
  });

  it('creates carousel children in order, waits for them, then publishes the parent', async () => {
    const calls: string[] = [];
    let childCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(String(url));
        calls.push(`${init?.method ?? 'GET'} ${parsed.pathname}`);
        if (parsed.pathname.endsWith('/v1.0/me/threads') && init?.method === 'POST') {
          const form = new URLSearchParams(String(init.body));
          if (form.get('media_type') === 'CAROUSEL') {
            expect(form.get('children')).toBe('child-1,child-2');
            expect(form.get('text')).toBe('Carousel caption');
            return json({ id: 'parent-1' });
          }
          childCount += 1;
          expect(form.get('is_carousel_item')).toBe('true');
          expect(form.get('media_type')).toBe('IMAGE');
          return json({ id: `child-${childCount}` });
        }
        if (parsed.pathname.includes('/v1.0/child-')) return json({ status: 'FINISHED' });
        if (parsed.pathname.endsWith('/v1.0/parent-1')) return json({ status: 'FINISHED' });
        if (parsed.pathname.endsWith('/v1.0/me/threads_publish')) return json({ id: 'post-carousel' });
        if (parsed.pathname.endsWith('/v1.0/post-carousel')) {
          return json({ id: 'post-carousel', permalink: 'https://www.threads.net/@relay_tester/post/post-carousel' });
        }
        return json({}, 404);
      })
    );
    const images = [1, 2].map((index) => ({
      url: `https://relay.example.com/api/media/public/img-${index}?sig=x`,
      contentType: 'image/jpeg',
      bytes: Buffer.from([index]),
      filename: `slide-${index}.jpg`,
    }));
    const result = await threadsAdapter.publish!.execute(
      { ...target, content: 'Carousel caption' },
      images,
      credential
    );
    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('post-carousel');
    expect(childCount).toBe(2);
    const parentPost = calls.filter((entry) => entry === 'POST /v1.0/me/threads').length;
    expect(parentPost).toBe(3);
    expect(calls.filter((entry) => entry === 'GET /v1.0/child-1').length).toBe(1);
    expect(calls.filter((entry) => entry === 'GET /v1.0/child-2').length).toBe(1);
    expect(calls.filter((entry) => entry === 'GET /v1.0/parent-1').length).toBe(1);
  });

  it('resumes from saved progress and reconciles a lost publish response without duplicating', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(String(url));
        calls.push(`${init?.method ?? 'GET'} ${parsed.pathname}`);
        if (parsed.pathname.endsWith('/v1.0/container-saved')) return json({ status: 'FINISHED' });
        if (parsed.pathname.endsWith('/v1.0/me/threads_publish')) {
          return json({ error: { message: 'The post may have been created', code: 1 } }, 400);
        }
        return json({}, 404);
      })
    );
    const resumed = await threadsAdapter.publish!.execute(
      { ...target, options: { threadsState: { stage: 'waiting_for_media', containerId: 'container-saved' } } },
      [],
      credential
    );
    expect(resumed.status).toBe('pending');
    expect(calls).not.toContain('POST /v1.0/me/threads');

    calls.length = 0;
    vi.unstubAllGlobals();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const parsed = new URL(String(url));
        calls.push(`${init?.method ?? 'GET'} ${parsed.pathname}`);
        if (parsed.pathname.endsWith('/v1.0/container-saved')) return json({ status: 'PUBLISHED' });
        if (parsed.pathname.endsWith('/v1.0/me/threads')) {
          return json({
            data: [
              { id: 'post-existing', text: 'Hello Threads from Relay', permalink: 'https://www.threads.net/@relay_tester/post/post-existing' },
            ],
          });
        }
        return json({}, 404);
      })
    );
    const reconciled = await threadsAdapter.publish!.execute(
      {
        ...target,
        options: { threadsState: { stage: 'publishing', containerId: 'container-saved', childIds: [] } },
      },
      [],
      credential
    );
    expect(reconciled.status).toBe('published');
    expect(reconciled.platformPostRef).toBe('post-existing');
    expect(calls).not.toContain('POST /v1.0/me/threads_publish');
  });

  it('returns published from saved providerPostId without creating another container', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/v1.0/post-saved')) {
        return json({ id: 'post-saved', permalink: 'https://www.threads.net/@relay_tester/post/post-saved' });
      }
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await threadsAdapter.publish!.execute(
      {
        ...target,
        options: { threadsState: { stage: 'published', providerPostId: 'post-saved' } },
      },
      [],
      credential
    );
    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('post-saved');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('surfaces container ERROR/EXPIRED and validation failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith('/v1.0/me/threads')) return json({ id: 'bad-container' });
        if (parsed.pathname.endsWith('/v1.0/bad-container')) {
          return json({ status: 'ERROR', error_message: 'Media fetch failed' });
        }
        return json({}, 404);
      })
    );
    const failed = await threadsAdapter.publish!.execute(
      { ...target, content: 'Bad media container' },
      [],
      credential
    );
    expect(failed.status).toBe('pending');
    expect(failed.error?.code).toBe('platform_limitation');
    expect(failed.error?.message).toContain('Media fetch failed');

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const long = await threadsAdapter.publish!.execute(
      { ...target, content: 'x'.repeat(501) },
      [],
      credential
    );
    expect(long.error?.code).toBe('platform_limitation');
    const pdf = await threadsAdapter.publish!.execute(
      { ...target },
      [{ url: 'https://relay.example.com/a.pdf', contentType: 'application/pdf', filename: 'a.pdf' }],
      credential
    );
    expect(pdf.error?.code).toBe('validation_failed');
    const httpUrl = await threadsAdapter.publish!.execute(
      { ...target },
      [{ url: 'http://relay.example.com/a.jpg', contentType: 'image/jpeg', filename: 'a.jpg' }],
      credential
    );
    expect(httpUrl.error?.code).toBe('validation_failed');
    const mixed = await threadsAdapter.publish!.execute(
      { ...target },
      [
        { url: 'https://relay.example.com/a.jpg', contentType: 'image/jpeg', filename: 'a.jpg' },
        { url: 'https://relay.example.com/a.mp4', contentType: 'video/mp4', filename: 'a.mp4' },
      ],
      credential
    );
    expect(mixed.error?.code).toBe('platform_limitation');
    const empty = await threadsAdapter.publish!.execute(
      { ...target, content: '   ' },
      [],
      credential
    );
    expect(empty.error?.code).toBe('validation_failed');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('threads replies', () => {
  it('fetches paginated replies and publishes a public reply with reply_to_id', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        const parsed = new URL(String(url));
        if (parsed.pathname.endsWith('/v1.0/post-root/replies')) {
          if (!parsed.searchParams.get('after')) {
            return json({
              data: [{ id: 'reply-1', text: 'First reply', username: 'visitor', permalink: 'https://threads.net/r1' }],
              paging: { cursors: { after: 'cursor-2' } },
            });
          }
          return json({
            data: [{ id: 'reply-2', text: 'Second reply', username: 'visitor2' }],
          });
        }
        if (parsed.pathname.endsWith('/v1.0/me/threads') && init?.method === 'POST') {
          const form = new URLSearchParams(String(init.body));
          expect(form.get('media_type')).toBe('TEXT');
          expect(form.get('reply_to_id')).toBe('reply-1');
          expect(form.get('text')).toBe('Thanks for the reply');
          return json({ id: 'reply-container' });
        }
        if (parsed.pathname.endsWith('/v1.0/reply-container')) return json({ status: 'FINISHED' });
        if (parsed.pathname.endsWith('/v1.0/me/threads_publish')) return json({ id: 'reply-post-1' });
        if (parsed.pathname.endsWith('/v1.0/reply-post-1')) {
          return json({ id: 'reply-post-1', permalink: 'https://www.threads.net/@relay_tester/post/reply-post-1' });
        }
        return json({}, 404);
      })
    );

    const replies = await fetchThreadsReplies({ token: 'threads-long-token', postId: 'post-root' });
    expect(replies.map((reply) => reply.id)).toEqual(['reply-1', 'reply-2']);
    const reply = await replyToThreads({
      token: 'threads-long-token',
      replyToId: 'reply-1',
      text: 'Thanks for the reply',
      username: 'relay_tester',
    });
    expect(reply).toEqual({
      id: 'reply-post-1',
      permalink: 'https://www.threads.net/@relay_tester/post/reply-post-1',
    });
  });
});
