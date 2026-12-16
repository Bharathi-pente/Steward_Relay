import { afterEach, describe, expect, it, vi } from 'vitest';
import { whatsappAdapter } from './index';

afterEach(() => {
  vi.unstubAllGlobals();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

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
    expect(whatsappAdapter.capabilities.publish).toBe(false);
  });

  it('parses multiple messages and preserves unknown statuses without inventing sent', () => {
    const body = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba_1',
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'phone_1' },
                contacts: [{ wa_id: '13105550100', profile: { name: 'Jane' } }],
                messages: [
                  { id: 'wamid.A', from: '13105550100', timestamp: '1780000000', type: 'text', text: { body: 'First' } },
                  { id: 'wamid.B', from: '13105550100', timestamp: '1780000001', type: 'image', image: { id: 'media_1', caption: 'Photo' } },
                ],
                statuses: [{ id: 'wamid.A', status: 'weird_new_status', timestamp: '1780000010', recipient_id: '13105550100' }],
              },
            },
          ],
        },
      ],
    };
    const events = whatsappAdapter.webhook.parse(Buffer.from(JSON.stringify(body)), new Headers());
    expect(events).toHaveLength(3);
    expect(events[0]!.message!.text).toBe('First');
    expect(events[1]!.message!.attachments?.[0]?.providerId).toBe('media_1');
    expect(events[1]!.message!.attachments?.[0]?.caption).toBe('Photo');
    expect(events[2]!.message!.status).toBe('unknown');
    expect(events[2]!.message!.providerStatus).toBe('weird_new_status');
  });
});

describe('whatsapp graph operations', () => {
  it('validates WABA/phone ownership and returns sealed credential metadata', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        urls.push(url);
        if (url.includes('/123456789/phone_numbers')) {
          return json({ data: [{ id: '987654321', display_phone_number: '+1 555', verified_name: 'Relay' }] });
        }
        if (url.includes('/987654321?')) {
          return json({ id: '987654321', display_phone_number: '+1 555', verified_name: 'Relay' });
        }
        return json({}, 404);
      })
    );

    const connected = await whatsappAdapter.connect.complete(
      { profileId: 'p' },
      { label: 'Relay WA', wabaId: '123456789', phoneNumberId: '987654321', accessToken: 'token-1' }
    );

    expect(connected.platformAccountRef).toBe('987654321');
    expect(connected.displayName).toBe('Relay WA');
    expect(connected.credential.extra?.wabaId).toBe('123456789');
    expect(connected.credential.extra?.phoneNumberId).toBe('987654321');
    expect(urls[0]).toContain('graph.facebook.com');
  });

  it('sends a template payload and returns the real wamid', async () => {
    let request: { url: string; init?: RequestInit } | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        request = { url: String(input), init };
        return json({ messages: [{ id: 'wamid.TEMPLATE' }] });
      })
    );

    const sent = await whatsappAdapter.inbox!.send(
      { id: 'acct', platform: 'whatsapp', platformAccountRef: 'phone_1' },
      { token: 'token-1', accountRef: 'phone_1', extra: { phoneNumberId: 'phone_1' } },
      { ref: '919999999999' },
      { text: '', type: 'template', template: { name: 'hello_world', language: 'en_US' } },
      'idem-1'
    );

    expect(sent.ref).toBe('wamid.TEMPLATE');
    expect(request!.url).toContain('/phone_1/messages');
    expect(JSON.parse(String(request!.init?.body))).toMatchObject({
      messaging_product: 'whatsapp',
      to: '919999999999',
      type: 'template',
      template: { name: 'hello_world', language: { code: 'en_US' } },
    });
  });

  it('fails closed on a missing WABA/phone mapping', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ data: [] }))
    );
    await expect(
      whatsappAdapter.connect.complete(
        { profileId: 'p' },
        { wabaId: '123456789', phoneNumberId: '987654322', accessToken: 'token-1' }
      )
    ).rejects.toThrow(/not found/i);
  });
});
