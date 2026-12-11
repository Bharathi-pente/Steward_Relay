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
    // One image per post; the upload flow is implemented.
    expect(linkedinAdapter.capabilities.media.maxItems).toBe(1);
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
