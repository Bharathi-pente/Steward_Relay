import { describe, expect, it } from 'vitest';
import { telegramAdapter } from './index';

/**
 * Fixture tests. `parse` is verified against a captured payload, offline —
 * sandboxes are slow and flaky, so no test touches the network.
 */
const messageUpdate = {
  update_id: 100001,
  message: {
    message_id: 55,
    date: 1_780_000_000,
    text: 'Hi, is this still available?',
    chat: { id: 4242, type: 'private', first_name: 'Jane', username: 'jane_doe' },
    from: { id: 4242, first_name: 'Jane', username: 'jane_doe' },
  },
};

describe('telegram parse', () => {
  it('turns an inbound message into exactly one normalized event', () => {
    const events = telegramAdapter.webhook.parse(
      Buffer.from(JSON.stringify(messageUpdate)),
      new Headers()
    );

    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.kind).toBe('message.created');
    expect(event.platform).toBe('telegram');
    expect(event.accountRef).toBe('4242');
    expect(event.message!.direction).toBe('inbound');
    expect(event.message!.text).toBe('Hi, is this still available?');
  });

  it('produces no provider vocabulary above the boundary', () => {
    const [event] = telegramAdapter.webhook.parse(
      Buffer.from(JSON.stringify(messageUpdate)),
      new Headers()
    );
    // A chat_id or update_id must never leak upward.
    expect(JSON.stringify(event)).not.toMatch(/chat_id|update_id/);
  });

  it('marks an edited message as an edit, not a second message', () => {
    const edited = {
      update_id: 100002,
      edited_message: { ...messageUpdate.message, text: 'edited text' },
    };
    const [event] = telegramAdapter.webhook.parse(
      Buffer.from(JSON.stringify(edited)),
      new Headers()
    );
    expect(event!.kind).toBe('message.edited');
  });

  it('returns nothing for a payload it cannot read', () => {
    expect(telegramAdapter.webhook.parse(Buffer.from('not json'), new Headers())).toEqual([]);
  });

  it('rejects a wrong or missing webhook secret', () => {
    const headers = new Headers({ 'x-telegram-bot-api-secret-token': 'right' });
    expect(telegramAdapter.webhook.verify(Buffer.alloc(0), headers, 'right')).toBe(true);
    expect(telegramAdapter.webhook.verify(Buffer.alloc(0), headers, 'wrong')).toBe(false);
    expect(telegramAdapter.webhook.verify(Buffer.alloc(0), new Headers(), 'right')).toBe(false);
  });

  it('declares that it has no read receipts', () => {
    // The UI must not promise "Seen" on a channel that cannot report it.
    expect(telegramAdapter.capabilities.features.readReceipts).toBe(false);
  });
});
