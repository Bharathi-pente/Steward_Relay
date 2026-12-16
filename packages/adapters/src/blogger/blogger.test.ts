import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bloggerAdapter, listBloggerBlogs, sanitizeBloggerHtml } from './index';

const credential = {
  token: 'blogger-token',
  refreshToken: 'blogger-refresh',
  accountRef: '1234567890',
  extra: { googleUserId: '42', scope: 'https://www.googleapis.com/auth/blogger' },
};

const target = {
  postId: 'p1',
  accountId: 'a1',
  platform: 'blogger' as const,
  content: '<h2>Hello</h2><p>Article body</p><script>alert(1)</script>',
  options: { title: 'Relay Blogger test', labels: ['Relay', 'Integration'] },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  process.env.BLOGGER_CLIENT_ID = 'blogger-client-id';
  process.env.BLOGGER_CLIENT_SECRET = 'blogger-client-secret';
  process.env.BLOGGER_REDIRECT_URI = 'https://relay.example.com/api/v1/connect/blogger/callback';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('blogger oauth', () => {
  it('builds an offline Google authorization URL with the Blogger scope', async () => {
    const start = await bloggerAdapter.connect.start({ profileId: 'p1' }, {});

    expect(start.kind).toBe('redirect');
    if (start.kind !== 'redirect') return;
    expect(start.url).toContain('https://accounts.google.com/o/oauth2/v2/auth');
    expect(start.url).toContain(encodeURIComponent('https://www.googleapis.com/auth/blogger'));
    expect(start.url).toContain('access_type=offline');
    expect(start.url).toContain('prompt=consent');
    expect(start.url).toContain(encodeURIComponent('https://relay.example.com/api/v1/connect/blogger/callback'));
    expect(start.state).toMatch(/^[a-f0-9]{64}$/);
  });

  it('exchanges the code and returns a pending Google account ref', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('oauth2.googleapis.com/token')) {
          return json({
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/blogger',
          });
        }
        return json({ id: '42', displayName: 'Relay Tester', url: 'https://www.blogger.com/profile/42' });
      })
    );

    const connected = await bloggerAdapter.connect.complete({ profileId: 'p1' }, { code: 'auth-code' });

    expect(connected.platformAccountRef).toBe('google:42:unselected');
    expect(connected.credential.refreshToken).toBe('refresh-1');
    expect(connected.credential.extra?.googleUserId).toBe('42');
    expect(calls[0]!.url).toContain('oauth2.googleapis.com/token');
    expect(String(calls[0]!.init?.body)).toContain('grant_type=authorization_code');
    expect(calls[1]!.url).toContain('/users/self');
  });
});

describe('blogger blogs and sanitization', () => {
  it('lists blogs across pages and keeps ids as strings', async () => {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call += 1;
        if (call === 1) {
          return json({
            items: [{ id: '111', name: 'First', url: 'https://first.blogspot.com' }],
            nextPageToken: 'next',
          });
        }
        return json({
          items: [{ id: 222, name: 'Second', url: 'https://second.blogspot.com' }],
        });
      })
    );

    const blogs = await listBloggerBlogs(credential);

    expect(blogs).toEqual([
      { id: '111', name: 'First', url: 'https://first.blogspot.com', published: undefined },
      { id: '222', name: 'Second', url: 'https://second.blogspot.com', published: undefined },
    ]);
  });

  it('removes scripts, event handlers and unsafe URLs while keeping safe HTML', () => {
    const clean = sanitizeBloggerHtml(
      '<h2>Title</h2><p onclick="alert(1)">Text <a href="javascript:alert(1)">bad</a></p>' +
        '<img src="https://cdn.example.com/a.png" alt="ok" onerror="alert(2)">' +
        '<iframe src="https://evil.example"></iframe><script>alert(3)</script>'
    );

    expect(clean).toContain('<h2>Title</h2>');
    expect(clean).toContain('<p>Text <a>bad</a></p>');
    expect(clean).toContain('<img src="https://cdn.example.com/a.png" alt="ok" />');
    expect(clean).not.toContain('script');
    expect(clean).not.toContain('onclick');
    expect(clean).not.toContain('onerror');
    expect(clean).not.toContain('javascript');
    expect(clean).not.toContain('iframe');
  });
});

describe('blogger publish', () => {
  it('publishes sanitized HTML with title and labels to the selected blog', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return json({ id: '987654321', url: 'https://blog.example.com/2026/12/post.html' });
      })
    );

    const result = await bloggerAdapter.publish!.execute(target, [], credential);

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('987654321');
    expect(result.platformUrl).toBe('https://blog.example.com/2026/12/post.html');
    expect(calls[0]!.url).toBe(
      'https://www.googleapis.com/blogger/v3/blogs/1234567890/posts?isDraft=false'
    );
    expect((calls[0]!.init.headers as Record<string, string>)['authorization']).toBe(
      'Bearer blogger-token'
    );
    const body = JSON.parse(String(calls[0]!.init.body)) as {
      title: string;
      content: string;
      labels: string[];
    };
    expect(body.title).toBe('Relay Blogger test');
    expect(body.labels).toEqual(['Relay', 'Integration']);
    expect(body.content).toContain('<h2>Hello</h2>');
    expect(body.content).not.toContain('script');
  });

  it('refuses to publish before a blog is selected', async () => {
    const result = await bloggerAdapter.publish!.execute(target, [], {
      ...credential,
      accountRef: 'google:42:unselected',
    });

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('not_connected');
  });

  it('maps 401 to auth_expired so the worker can refresh and retry', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'invalid_token' }, 401)));

    const result = await bloggerAdapter.publish!.execute(target, [], credential);

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('auth_expired');
  });

  it('rejects an empty title', async () => {
    const result = await bloggerAdapter.publish!.execute(
      { ...target, options: { title: '   ' } },
      [],
      credential
    );

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('validation_failed');
  });
});
