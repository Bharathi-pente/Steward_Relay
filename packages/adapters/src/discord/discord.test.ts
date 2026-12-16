import { afterEach, describe, expect, it, vi } from 'vitest';
import { discordAdapter } from './index';

const target = {
  postId: 'p1',
  accountId: 'a1',
  platform: 'discord' as const,
  content: 'Hello Discord',
  options: { accountRef: 'G1:C9' },
};

const credential = { token: 'bot-token', accountRef: 'G1:C9' };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function image(index = 1) {
  return {
    url: '',
    contentType: 'image/png',
    bytes: Buffer.from([index, 2, 3]),
    filename: `slide-${index}.png`,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('discord publish', () => {
  it('keeps the text-only JSON path working', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return json({ id: 'm1' });
      })
    );

    const result = await discordAdapter.publish!.execute(target, [], credential);

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('m1');
    expect(calls[0]!.url).toContain('/channels/C9/messages');
    expect((calls[0]!.init.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      content: 'Hello Discord',
      allowed_mentions: { parse: [] },
    });
  });

  it('sends images and content as multipart attachments', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return json({ id: 'm2' });
      })
    );

    const result = await discordAdapter.publish!.execute(target, [image(1)], credential);

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('m2');
    const form = calls[0]!.init.body as FormData;
    const payload = JSON.parse(String(form.get('payload_json'))) as {
      content?: string;
      attachments: Array<{ id: number; filename: string }>;
    };
    expect(payload.content).toBe('Hello Discord');
    expect(payload.attachments).toEqual([{ id: 0, filename: 'slide-1.png' }]);
    expect(form.get('files[0]')).toBeTruthy();
    expect((calls[0]!.init.headers as Record<string, string>)['authorization']).toBe(
      'Bot bot-token'
    );
  });

  it('allows an image-only post without content', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return json({ id: 'm3' });
      })
    );

    const result = await discordAdapter.publish!.execute(
      { ...target, content: '' },
      [image(1)],
      credential
    );

    expect(result.status).toBe('published');
    const form = calls[0]!.init.body as FormData;
    const payload = JSON.parse(String(form.get('payload_json'))) as Record<string, unknown>;
    expect(payload.content).toBeUndefined();
    expect(payload.attachments).toHaveLength(1);
  });

  it('rejects more than 10 images', async () => {
    const result = await discordAdapter.publish!.execute(
      target,
      Array.from({ length: 11 }, (_value, index) => image(index + 1)),
      credential
    );

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('platform_limitation');
  });
});
