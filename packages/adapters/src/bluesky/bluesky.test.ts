import { afterEach, describe, expect, it, vi } from 'vitest';
import { blueskyAdapter } from './index';

afterEach(() => {
  vi.unstubAllGlobals();
});

const account = {
  id: 'account-1',
  platform: 'bluesky' as const,
  platformAccountRef: 'did:plc:me',
};

const credential = {
  token: 'access-token',
  accountRef: 'did:plc:me',
  extra: { pds: 'https://pds.test', handle: 'me.test' },
};

/**
 * Bluesky adapter contract.
 *
 * The DM sync worker stores a small payload and the adapter normalizes it; these
 * tests pin that boundary without a network call or an app password.
 */

function body(payload: unknown): Buffer {
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

describe('capabilities', () => {
  it('advertises publishing and inbox support', () => {
    expect(blueskyAdapter.capabilities.publish).toBe(true);
    expect(blueskyAdapter.capabilities.inbox).toBe(true);
    expect(blueskyAdapter.capabilities.media.images).toBe(true);
  });

  it('offers the app-password connect step', async () => {
    const start = await blueskyAdapter.connect.start({ profileId: 'profile-1' }, {});
    expect(start.kind).toBe('code');
  });
});

describe('event parsing', () => {
  it('maps a polled DM to an inbound message', () => {
    const events = blueskyAdapter.webhook.parse(
      body({
        type: 'bluesky.dm',
        accountRef: 'did:plc:account',
        conversationRef: 'convo-1',
        participant: {
          name: 'Bob',
          handle: 'bob.test',
          platformUserRef: 'did:plc:bob',
        },
        message: {
          ref: 'msg-1',
          direction: 'inbound',
          text: 'Hello Relay',
          sentAt: '2026-01-01T00:00:00.000Z',
        },
      }),
      new Headers()
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventId: 'bluesky_convo-1_msg-1',
      platform: 'bluesky',
      accountRef: 'did:plc:account',
      kind: 'message.created',
      occurredAt: '2026-01-01T00:00:00.000Z',
      conversation: {
        ref: 'convo-1',
        participant: {
          name: 'Bob',
          handle: 'bob.test',
          platformUserRef: 'did:plc:bob',
        },
      },
      message: {
        ref: 'msg-1',
        direction: 'inbound',
        text: 'Hello Relay',
        status: 'received',
      },
    });
  });

  it('ignores payloads that are not Bluesky DMs', () => {
    expect(blueskyAdapter.webhook.parse(body({ type: 'other' }), new Headers())).toEqual([]);
  });
});

describe('chat sync', () => {
  it('maps getLog create-message entries and returns the cursor', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            logs: [
              {
                $type: 'chat.bsky.convo.defs#logCreateMessage',
                convoId: 'convo-1',
                message: {
                  id: 'msg-in',
                  text: 'hello',
                  sender: { did: 'did:plc:them' },
                  sentAt: '2026-01-01T00:00:00.000Z',
                },
              },
              {
                $type: 'chat.bsky.convo.defs#logCreateMessage',
                convoId: 'convo-1',
                message: {
                  id: 'msg-out',
                  text: 'reply',
                  sender: { did: 'did:plc:me' },
                  sentAt: '2026-01-01T00:01:00.000Z',
                },
              },
              {
                $type: 'chat.bsky.convo.defs#logDeleteMessage',
                convoId: 'convo-1',
                message: { id: 'msg-deleted' },
              },
            ],
            cursor: 'cursor-2',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
    );

    const page = await blueskyAdapter.inbox!.sync!(account, credential);

    expect(page.nextCursor).toBe('cursor-2');
    expect(page.items).toHaveLength(2);
    expect(page.items[0]).toMatchObject({
      ref: 'msg-in',
      conversationRef: 'convo-1',
      direction: 'inbound',
      text: 'hello',
    });
    expect(page.items[1]).toMatchObject({
      ref: 'msg-out',
      direction: 'outbound',
    });
  });
});

describe('conversation creation', () => {
  it('resolves a recipient DID into a provider conversation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            convo: {
              id: 'convo-9',
              members: [{ did: 'did:plc:me' }, { did: 'did:plc:them' }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )
    );

    const conversation = await blueskyAdapter.inbox!.startConversation!(account, credential, {
      platformUserRef: 'did:plc:them',
      name: 'Them',
    });

    expect(conversation.ref).toBe('convo-9');
    expect(conversation.participant).toMatchObject({
      platformUserRef: 'did:plc:them',
      handle: 'did:plc:them',
    });
  });
});

describe('publishing validation', () => {
  it('accepts 300 characters', async () => {
    const issues = await blueskyAdapter.publish!.validate(
      { content: 'a'.repeat(300) },
      { postId: 'p', accountId: 'a', platform: 'bluesky' }
    );
    expect(issues).toEqual([]);
  });

  it('rejects more than 300 characters', async () => {
    const issues = await blueskyAdapter.publish!.validate(
      { content: 'a'.repeat(301) },
      { postId: 'p', accountId: 'a', platform: 'bluesky' }
    );
    expect(issues).toEqual([{ field: 'content', message: 'Bluesky allows 300 characters.' }]);
  });
});
