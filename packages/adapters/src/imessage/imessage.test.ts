import { describe, expect, it } from 'vitest';
import { imessageAdapter } from './index';

/**
 * LoopMessage wire format.
 *
 * These run offline against recorded payloads, so the provider contract is
 * pinned without a network call or a credential.
 */

const SECRET = 'a'.repeat(64);

function headers(values: Record<string, string>): Headers {
  return new Headers(values);
}

function body(payload: unknown): Buffer {
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

describe('webhook authentication', () => {
  it('accepts the exact configured secret', () => {
    const raw = body({ event: 'message_inbound' });
    expect(imessageAdapter.webhook.verify(raw, headers({ authorization: SECRET }), SECRET)).toBe(
      true
    );
  });

  it('refuses a wrong secret', () => {
    const raw = body({ event: 'message_inbound' });
    expect(
      imessageAdapter.webhook.verify(raw, headers({ authorization: 'b'.repeat(64) }), SECRET)
    ).toBe(false);
  });

  it('refuses a missing header', () => {
    const raw = body({ event: 'message_inbound' });
    expect(imessageAdapter.webhook.verify(raw, headers({}), SECRET)).toBe(false);
  });
});

describe('event parsing', () => {
  it('maps message_inbound to an inbound message', () => {
    const events = imessageAdapter.webhook.parse(
      body({
        event: 'message_inbound',
        webhook_id: 'wh_1',
        message_id: 'msg_1',
        contact: 'person@example.com',
        text: 'Hello Relay sandbox',
      }),
      headers({})
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventId: 'wh_1',
      platform: 'imessage',
      kind: 'message.created',
      conversation: { ref: 'person@example.com' },
      message: {
        ref: 'msg_1',
        direction: 'inbound',
        text: 'Hello Relay sandbox',
        status: 'received',
      },
    });
  });

  it('maps message_delivered to a status change', () => {
    const events = imessageAdapter.webhook.parse(
      body({ event: 'message_delivered', webhook_id: 'wh_2', message_id: 'msg_2' }),
      headers({})
    );

    expect(events[0]).toMatchObject({
      kind: 'message.status_changed',
      message: { ref: 'msg_2', direction: 'outbound', status: 'delivered' },
    });
  });

  it('maps message_failed with the provider reason', () => {
    const events = imessageAdapter.webhook.parse(
      body({
        event: 'message_failed',
        webhook_id: 'wh_3',
        message_id: 'msg_3',
        error: 'conversation inactive',
      }),
      headers({})
    );

    expect(events[0]).toMatchObject({
      message: { status: 'failed', error: 'conversation inactive' },
    });
  });

  it('ignores an authentic but unsupported event', () => {
    const events = imessageAdapter.webhook.parse(
      body({ event: 'something_new', webhook_id: 'wh_4', message_id: 'msg_4' }),
      headers({})
    );
    expect(events).toEqual([]);
  });

  it('ignores a payload with no dedupe id', () => {
    const events = imessageAdapter.webhook.parse(
      body({ event: 'message_inbound', message_id: 'msg_5' }),
      headers({})
    );
    expect(events).toEqual([]);
  });

  it('ignores malformed JSON', () => {
    expect(imessageAdapter.webhook.parse(Buffer.from('not json'), headers({}))).toEqual([]);
  });
});

describe('capabilities', () => {
  it('advertises the sandbox rules the UI relies on', () => {
    expect(imessageAdapter.capabilities.rules).toMatchObject({
      replyWindowHours: 24,
      canStartConversation: false,
      perMessageStatus: true,
    });
    // No media in this slice; the composer must not offer it.
    expect(imessageAdapter.capabilities.media.maxItems).toBe(0);
    expect(imessageAdapter.capabilities.features.typing).toBe(false);
  });
});
