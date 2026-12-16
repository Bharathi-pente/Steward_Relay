import { afterEach, describe, expect, it, vi } from 'vitest';
import { telegramAdapter } from './index';

const target = {
  postId: 'p1',
  accountId: 'a1',
  platform: 'telegram' as const,
  content: 'Hello Telegram',
  options: { chatId: '12345' },
};

const credential = { token: '123:abc', accountRef: 'bot' };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function image(index = 1, contentType = 'image/png') {
  return {
    url: '',
    contentType,
    bytes: Buffer.from([index, 2, 3]),
    filename: `slide-${index}.png`,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('telegram publish', () => {
  it('keeps the text-only sendMessage path working', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return json({ ok: true, result: { message_id: 10 } });
      })
    );

    const result = await telegramAdapter.publish!.execute(target, [], credential);

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('10');
    expect(calls[0]!.url).toContain('/sendMessage');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ chat_id: '12345', text: 'Hello Telegram' });
  });

  it('sends one image with its caption using multipart sendPhoto', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return json({ ok: true, result: { message_id: 11 } });
      })
    );

    const result = await telegramAdapter.publish!.execute(target, [image(1)], credential);

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('11');
    expect(calls[0]!.url).toContain('/sendPhoto');
    const form = calls[0]!.init.body as FormData;
    expect(form.get('chat_id')).toBe('12345');
    expect(form.get('caption')).toBe('Hello Telegram');
    expect(form.get('photo')).toBeTruthy();
  });

  it('sends multiple images as a media group with the caption on the first item', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return json({ ok: true, result: [{ message_id: 20 }] });
      })
    );

    const result = await telegramAdapter.publish!.execute(
      target,
      [image(1), image(2)],
      credential
    );

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('20');
    expect(calls[0]!.url).toContain('/sendMediaGroup');
    const form = calls[0]!.init.body as FormData;
    const media = JSON.parse(String(form.get('media'))) as Array<Record<string, unknown>>;
    expect(media).toHaveLength(2);
    expect(media[0]!.caption).toBe('Hello Telegram');
    expect(media[1]!.caption).toBeUndefined();
    expect(form.get('file0')).toBeTruthy();
    expect(form.get('file1')).toBeTruthy();
  });

  it('sends long text as a follow-up message when it exceeds the caption limit', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const longText = 'x'.repeat(1025);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('/sendPhoto')) {
          return json({ ok: true, result: { message_id: 30 } });
        }
        return json({ ok: true, result: { message_id: 31 } });
      })
    );

    const result = await telegramAdapter.publish!.execute(
      { ...target, content: longText },
      [image(1)],
      credential
    );

    expect(result.status).toBe('published');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toContain('/sendPhoto');
    const form = calls[0]!.init.body as FormData;
    expect(form.get('caption')).toBeNull();
    expect(calls[1]!.url).toContain('/sendMessage');
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      chat_id: '12345',
      text: longText,
    });
  });

  it('allows an image-only post', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ ok: true, result: { message_id: 40 } }))
    );

    const result = await telegramAdapter.publish!.execute(
      { ...target, content: '' },
      [image(1)],
      credential
    );

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('40');
  });

  it('rejects more than 10 images', async () => {
    const result = await telegramAdapter.publish!.execute(
      target,
      Array.from({ length: 11 }, (_value, index) => image(index + 1)),
      credential
    );

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('platform_limitation');
  });
});
