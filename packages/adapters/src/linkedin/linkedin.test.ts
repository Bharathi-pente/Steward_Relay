import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linkedinAdapter } from './index';

/**
 * LinkedIn adapter.
 *
 * The provider is stubbed at `fetch`, so these pin the contract that matters:
 * a 201 is only a success when it carries an `x-restli-id`, and a failure never
 * reports itself as published.
 */

const target = {
  postId: 'p1',
  accountId: 'a1',
  platform: 'linkedin' as const,
  content: 'Testing Relay LinkedIn integration',
  options: { visibility: 'CONNECTIONS' },
};

const credential = { token: 'member-token', accountRef: 'abc123' };

function respond(status: number, headers: Record<string, string> = {}, body = '') {
  return new Response(body, { status, headers });
}

beforeEach(() => {
  process.env.LINKEDIN_CLIENT_ID = 'client-id';
  process.env.LINKEDIN_CLIENT_SECRET = 'client-secret';
  process.env.LINKEDIN_REDIRECT_URI = 'https://relay.example.com/api/v1/connect/linkedin/callback';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('publish', () => {
  it('reports published only when the provider returns a post id', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        respond(201, { 'x-restli-id': 'urn:li:share:7111222333' })
      )
    );

    const result = await linkedinAdapter.publish!.execute(target, [], credential);

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('urn:li:share:7111222333');
    expect(result.platformUrl).toContain('urn:li:share:7111222333');
  });

  it('treats a 201 without a post id as unknown, never published', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(201)));

    const result = await linkedinAdapter.publish!.execute(target, [], credential);

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('unknown_outcome');
  });

  it('reports an expired token without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(401, {}, 'unauthorized')));

    const result = await linkedinAdapter.publish!.execute(target, [], credential);

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('auth_expired');
  });

  it('surfaces a provider refusal with its message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(422, {}, '{"message":"shareCommentary is required"}'))
    );

    const result = await linkedinAdapter.publish!.execute(target, [], credential);

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('provider_rejected');
    expect(result.error?.message).toContain('shareCommentary');
  });

  it('does not claim failure or success when the network drops', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('socket hang up');
      })
    );

    const result = await linkedinAdapter.publish!.execute(target, [], credential);

    // A timeout may have created the post; the caller must verify first.
    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('provider_unavailable');
    expect(result.error?.message).toContain('may exist');
  });

  it('refuses to publish without an author reference', async () => {
    const result = await linkedinAdapter.publish!.execute(target, [], { token: 't' });

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('not_connected');
  });

  it('defaults visibility to connections, not public', async () => {
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        seen.push(String(init.body));
        return respond(201, { 'x-restli-id': 'urn:li:share:1' });
      })
    );

    await linkedinAdapter.publish!.execute({ ...target, options: undefined }, [], credential);

    expect(seen[0]).toContain('CONNECTIONS');
    expect(seen[0]).not.toContain('PUBLIC');
  });

  it('publishes a multi-image post through the REST Images and Posts APIs', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('/rest/images?action=initializeUpload')) {
          const index = calls.filter((call) => call.url.includes('/rest/images?')).length;
          return respond(
            200,
            { 'content-type': 'application/json' },
            JSON.stringify({
              value: {
                uploadUrl: `https://www.linkedin.com/dms-uploads/img-${index}/upload`,
                image: `urn:li:image:IMG${index}`,
              },
            })
          );
        }
        if (String(url).includes('/dms-uploads/')) {
          return respond(201);
        }
        return respond(201, { 'x-restli-id': 'urn:li:share:multi-1' });
      })
    );

    const images = [
      { url: '', contentType: 'image/png', bytes: Buffer.from([1, 2, 3]) },
      { url: '', contentType: 'image/jpeg', bytes: Buffer.from([4, 5, 6]) },
    ];
    const result = await linkedinAdapter.publish!.execute(target, images, credential);

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('urn:li:share:multi-1');
    expect(calls.map((call) => call.url)).toEqual([
      'https://api.linkedin.com/rest/images?action=initializeUpload',
      'https://www.linkedin.com/dms-uploads/img-1/upload',
      'https://api.linkedin.com/rest/images?action=initializeUpload',
      'https://www.linkedin.com/dms-uploads/img-2/upload',
      'https://api.linkedin.com/rest/posts',
    ]);
    const postCall = calls[4]!;
    const headers = postCall.init.headers as Record<string, string>;
    expect(headers['linkedin-version']).toBeTruthy();
    expect(headers['x-restli-protocol-version']).toBe('2.0.0');
    const body = JSON.parse(String(postCall.init.body));
    expect(body.content.multiImage.images).toEqual([
      { id: 'urn:li:image:IMG1' },
      { id: 'urn:li:image:IMG2' },
    ]);
  });

  it('publishes a PDF carousel as a LinkedIn document post', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('/rest/documents?action=initializeUpload')) {
          return respond(
            200,
            { 'content-type': 'application/json' },
            JSON.stringify({
              value: {
                uploadUrl: 'https://www.linkedin.com/dms-uploads/doc/upload',
                document: 'urn:li:document:DOC1',
              },
            })
          );
        }
        if (String(url).includes('/dms-uploads/')) return respond(201);
        return respond(201, { 'x-restli-id': 'urn:li:share:doc-1' });
      })
    );

    const pdf = [{ url: '', contentType: 'application/pdf', bytes: Buffer.from('%PDF-1.4') }];
    const result = await linkedinAdapter.publish!.execute(target, pdf, credential);

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('urn:li:share:doc-1');
    const postCall = calls[2]!;
    const body = JSON.parse(String(postCall.init.body));
    expect(body.content.media).toEqual({ title: 'Document.pdf', id: 'urn:li:document:DOC1' });
  });

  it('rejects mixing images with a PDF carousel', async () => {
    const result = await linkedinAdapter.publish!.execute(
      target,
      [
        { url: '', contentType: 'image/png', bytes: Buffer.from([1]) },
        { url: '', contentType: 'application/pdf', bytes: Buffer.from('%PDF') },
      ],
      credential
    );

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('validation_failed');
  });

  it('rejects more than 20 images', async () => {
    const result = await linkedinAdapter.publish!.execute(
      target,
      Array.from({ length: 21 }, () => ({
        url: '',
        contentType: 'image/png',
        bytes: Buffer.from([1]),
      })),
      credential
    );

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('platform_limitation');
  });
});

describe('validate', () => {
  it('requires text', async () => {
    const issues = await linkedinAdapter.publish!.validate({ content: '   ' }, target);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.field).toBe('content');
  });

  it('enforces the character limit', async () => {
    const issues = await linkedinAdapter.publish!.validate({ content: 'x'.repeat(3001) }, target);
    expect(issues[0]!.message).toContain('3000');
  });
});

describe('capabilities', () => {
  it('is a publishing channel with no inbox', () => {
    expect(linkedinAdapter.capabilities.publish).toBe(true);
    expect(linkedinAdapter.capabilities.inbox).toBe(false);
    // Multi-image posts support up to 20 images; single-image remains supported.
    expect(linkedinAdapter.capabilities.media.maxItems).toBe(20);
    expect(linkedinAdapter.capabilities.media.images).toBe(true);
    expect(linkedinAdapter.capabilities.postTypes).toContain('image');
  });
});

describe('oauth', () => {
  it('builds an authorization URL with the scopes and state', async () => {
    const start = await linkedinAdapter.connect.start({ profileId: 'p1' }, {});

    expect(start.kind).toBe('redirect');
    if (start.kind !== 'redirect') return;

    expect(start.url).toContain('https://www.linkedin.com/oauth/v2/authorization');
    expect(start.url).toContain('response_type=code');
    expect(start.url).toContain('w_member_social');
    expect(start.url).toContain(`state=${start.state}`);
    // 32 random bytes, hex.
    expect(start.state).toMatch(/^[a-f0-9]{64}$/);
  });
});
