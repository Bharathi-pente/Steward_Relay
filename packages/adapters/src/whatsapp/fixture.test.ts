import { describe, expect, it } from 'vitest';
import { whatsappAdapter } from './index';

const inbound = {
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'waba_1',
      changes: [
        {
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: 'phone_1', display_phone_number: '12025550123' },
            contacts: [{ profile: { name: 'Jane' }, wa_id: '13105550100' }],
            messages: [
              {
                id: 'wamid.ABC',
                from: '13105550100',
                timestamp: '1780000000',
                type: 'text',
                text: { body: 'Hi, is this still available?' },
              },
            ],
          },
        },
      ],
    },
  ],
};

const statusUpdate = {
  entry: [
    {
      id: 'waba_1',
      changes: [
        {
          value: {
            metadata: { phone_number_id: 'phone_1' },
            statuses: [
              { id: 'wamid.ABC', status: 'delivered', timestamp: '1780000010', recipient_id: '13105550100' },
            ],
          },
        },
      ],
    },
  ],
};

describe('whatsapp parse', () => {
  it('turns an inbound message into a normalized event', () => {
    const [event] = whatsappAdapter.webhook.parse(Buffer.from(JSON.stringify(inbound)), new Headers());
    expect(event!.kind).toBe('message.created');
    expect(event!.message!.text).toBe('Hi, is this still available?');
    expect(event!.accountRef).toBe('phone_1');
  });

  it('turns a delivery receipt into a status change, not a new message', () => {
    const [event] = whatsappAdapter.webhook.parse(
      Buffer.from(JSON.stringify(statusUpdate)),
      new Headers()
    );
    expect(event!.kind).toBe('message.status_changed');
    expect(event!.message!.status).toBe('delivered');
    expect(event!.message!.ref).toBe('wamid.ABC');
  });

  it('refuses a forged body signature', () => {
    const body = Buffer.from('{}');
    const headers = new Headers({ 'x-hub-signature-256': 'sha256=deadbeef' });
    expect(whatsappAdapter.webhook.verify(body, headers, 'appsecret')).toBe(false);
  });

  it('declares the 24-hour window and the template requirement', () => {
    // The composer renders a countdown and a template picker from these flags.
    expect(whatsappAdapter.capabilities.rules.replyWindowHours).toBe(24);
    expect(whatsappAdapter.capabilities.rules.requiresTemplate).toBe(true);
  });
});
