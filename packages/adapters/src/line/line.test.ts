import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AuthExpired,
  ProviderUnavailable,
  ValidationFailed,
} from '../types';
import { lineAdapter, retryKeyFor } from './index';

function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function headers(values: Record<string, string> = {}): Headers {
  return new Headers(values);
}

function sign(raw: string | Buffer, secret: string): string {
  return createHmac('sha256', secret).update(raw).digest('base64');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LINE webhook signature', () => {
  it('accepts the exact raw body and rejects tampering', () => {
    const secret = 'line-channel-secret';
    const raw = Buffer.from('{"destination":"Ubot","events":[{"text":"héllo 🌐  "}]}', 'utf8');
    expect(lineAdapter.webhook.verify(raw, headers({ 'x-line-signature': sign(raw, secret) }), secret)).toBe(true);
    expect(lineAdapter.webhook.verify(raw, headers({ 'x-line-signature': sign(raw, secret) }), 'wrong')).toBe(false);
    const changed = Buffer.from(raw.toString('utf8').replace('héllo', 'hello'), 'utf8');
    expect(lineAdapter.webhook.verify(changed, headers({ 'x-line-signature': sign(raw, secret) }), secret)).toBe(false);
    expect(lineAdapter.webhook.verify(raw, headers({}), secret)).toBe(false);
    expect(lineAdapter.webhook.verify(raw, headers({ 'x-line-signature': 'nope' }), secret)).toBe(false);
  });
});

describe('LINE webhook parsing', () => {
  const baseEvent = {
    type: 'message',
    mode: 'active',
    timestamp: 1797300000000,
    webhookEventId: 'evt-1',
    source: { type: 'user', userId: 'UUSER' },
    replyToken: 'reply-secret',
    message: { type: 'text', id: 'mid-1', text: 'Hello Relay' },
  };

  it('maps a user text message to one normalized event', () => {
    const raw = Buffer.from(
      JSON.stringify({ destination: 'UBOT', events: [baseEvent] })
    );
    const events = lineAdapter.webhook.parse(raw, headers());
    expect(events).toEqual([
      {
        eventId: 'line_evt-1',
        platform: 'line',
        accountRef: 'UBOT',
        kind: 'message.created',
        occurredAt: new Date(1797300000000).toISOString(),
        conversation: {
          ref: 'UUSER',
          participant: { handle: 'UUSER', platformUserRef: 'UUSER' },
        },
        message: {
          ref: 'mid-1',
          direction: 'inbound',
          text: 'Hello Relay',
          status: 'received',
        },
      },
    ]);
  });

  it('allows an empty verify envelope and skips unsupported events', () => {
    const empty = Buffer.from(JSON.stringify({ destination: 'UBOT', events: [] }));
    expect(lineAdapter.webhook.parse(empty, headers())).toEqual([]);

    const raw = Buffer.from(
      JSON.stringify({
        destination: 'UBOT',
        events: [
          { ...baseEvent, mode: 'standby' },
          { ...baseEvent, source: { type: 'group', groupId: 'G1', userId: 'U1' } },
          { ...baseEvent, message: { type: 'image', id: 'mid-2' } },
          { ...baseEvent, webhookEventId: undefined },
          { ...baseEvent, type: 'follow' },
        ],
      })
    );
    expect(lineAdapter.webhook.parse(raw, headers())).toEqual([]);
  });

  it('returns no events for malformed JSON', () => {
    expect(lineAdapter.webhook.parse(Buffer.from('not json'), headers())).toEqual([]);
  });
});

describe('LINE connection', () => {
  it('validates the token and stores the sealed credential shape', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        expect(String(input)).toContain('/v2/bot/info');
        return json({ userId: 'UBOT', basicId: '@relay', displayName: 'Relay LINE' });
      })
    );

    const connected = await lineAdapter.connect.complete(
      { profileId: 'profile-1' },
      { channelId: '123456', channelSecret: 'sec', channelAccessToken: 'token-1' }
    );

    expect(connected.platformAccountRef).toBe('UBOT');
    expect(connected.displayName).toBe('Relay LINE');
    expect(connected.credential).toEqual({
      token: 'token-1',
      accountRef: 'UBOT',
      extra: {
        channelId: '123456',
        channelSecret: 'sec',
        basicId: '@relay',
        displayName: 'Relay LINE',
      },
    });
  });

  it('returns a validation error when LINE rejects the token', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ message: 'unauthorized' }, 401)));
    await expect(
      lineAdapter.connect.complete(
        { profileId: 'p' },
        { channelId: '1', channelSecret: 's', channelAccessToken: 'bad' }
      )
    ).rejects.toBeInstanceOf(ValidationFailed);
  });
});

describe('LINE outbound push', () => {
  it('sends a text push with a stable UUID retry key', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return json({}, 200, { 'x-line-request-id': 'req-1' });
      })
    );

    const sent = await lineAdapter.inbox!.send(
      { id: 'acct', platform: 'line', platformAccountRef: 'UBOT' },
      { token: 'token-1' },
      { ref: 'UUSER' },
      { text: 'Hello back' },
      'idem-123'
    );

    expect(sent).toEqual({ ref: 'req-1', status: 'sent' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain('/v2/bot/message/push');
    const sentHeaders = calls[0]!.init?.headers as Record<string, string>;
    expect(sentHeaders.authorization).toBe('Bearer token-1');
    expect(sentHeaders['x-line-retry-key']).toBe(retryKeyFor('idem-123'));
    expect(sentHeaders['x-line-retry-key']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      to: 'UUSER',
      messages: [{ type: 'text', text: 'Hello back' }],
    });
  });

  it('treats 409 with an accepted request id as already sent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({}, 409, { 'x-line-accepted-request-id': 'accepted-1' }))
    );
    await expect(
      lineAdapter.inbox!.send(
        { id: 'acct', platform: 'line', platformAccountRef: 'UBOT' },
        { token: 'token-1' },
        { ref: 'UUSER' },
        { text: 'Hello' },
        'idem-1'
      )
    ).resolves.toEqual({ ref: 'accepted-1', status: 'sent' });
  });

  it('maps 401 and 5xx failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({}, 401)));
    await expect(
      lineAdapter.inbox!.send(
        { id: 'acct', platform: 'line', platformAccountRef: 'UBOT' },
        { token: 'bad' },
        { ref: 'UUSER' },
        { text: 'Hello' },
        'idem-2'
      )
    ).rejects.toBeInstanceOf(AuthExpired);

    vi.stubGlobal('fetch', vi.fn(async () => json({}, 503)));
    await expect(
      lineAdapter.inbox!.send(
        { id: 'acct', platform: 'line', platformAccountRef: 'UBOT' },
        { token: 'token' },
        { ref: 'UUSER' },
        { text: 'Hello' },
        'idem-3'
      )
    ).rejects.toBeInstanceOf(ProviderUnavailable);
  });

  it('rejects overlong text and attachments before calling LINE', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      lineAdapter.inbox!.send(
        { id: 'acct', platform: 'line', platformAccountRef: 'UBOT' },
        { token: 'token' },
        { ref: 'UUSER' },
        { text: 'x'.repeat(5001) },
        'idem-4'
      )
    ).rejects.toBeInstanceOf(ValidationFailed);
    await expect(
      lineAdapter.inbox!.send(
        { id: 'acct', platform: 'line', platformAccountRef: 'UBOT' },
        { token: 'token' },
        { ref: 'UUSER' },
        { text: 'hi', attachments: [{ kind: 'image', url: 'x' }] },
        'idem-5'
      )
    ).rejects.toBeInstanceOf(ValidationFailed);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
