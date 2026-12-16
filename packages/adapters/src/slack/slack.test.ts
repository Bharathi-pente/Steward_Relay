import { afterEach, describe, expect, it, vi } from 'vitest';
import { slackAdapter } from './index';

const target = {
  postId: 'p1',
  accountId: 'a1',
  platform: 'slack' as const,
  content: 'Hello Slack',
  options: { accountRef: 'T1:C1' },
};

const credential = { token: 'xoxb-test', accountRef: 'T1:C1' };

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

describe('slack publish', () => {
  it('keeps the text-only chat.postMessage path working', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        return json({ ok: true, ts: '123.456' });
      })
    );

    const result = await slackAdapter.publish!.execute(target, [], credential);

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('123.456');
    expect(calls[0]!.url).toContain('/chat.postMessage');
    const body = JSON.parse(String(calls[0]!.init.body)) as { channel: string; text: string };
    expect(body.channel).toBe('C1');
    expect(body.text).toBe('Hello Slack');
  });

  it('uploads an image through the external upload flow and shares it with the comment', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('files.getUploadURLExternal')) {
          return json({
            ok: true,
            upload_url: 'https://files.slack.com/upload/v1/abc',
            file_id: 'F1',
          });
        }
        if (String(url).startsWith('https://files.slack.com/upload/')) {
          return new Response('', { status: 200 });
        }
        return json({ ok: true, files: [{ id: 'F1', title: 'slide-1.png' }] });
      })
    );

    const result = await slackAdapter.publish!.execute(target, [image(1)], credential);

    expect(result.status).toBe('published');
    expect(result.platformPostRef).toBe('F1');
    expect(calls).toHaveLength(3);
    expect(calls[0]!.url).toContain('/files.getUploadURLExternal');
    expect(String(calls[0]!.init.headers && (calls[0]!.init.headers as Record<string, string>)['content-type'])).toContain(
      'application/x-www-form-urlencoded'
    );
    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(form.get('filename')).toBe('slide-1.png');
    expect(form.get('length')).toBe('3');

    expect(calls[1]!.url).toBe('https://files.slack.com/upload/v1/abc');
    const completeBody = JSON.parse(String(calls[2]!.init.body)) as {
      channel_id: string;
      initial_comment?: string;
      files: Array<{ id: string; title: string }>;
    };
    expect(completeBody.channel_id).toBe('C1');
    expect(completeBody.initial_comment).toBe('Hello Slack');
    expect(completeBody.files).toEqual([{ id: 'F1', title: 'slide-1.png' }]);
  });

  it('uploads multiple images and shares them in one message', async () => {
    let initCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (String(url).includes('files.getUploadURLExternal')) {
          initCount += 1;
          return json({
            ok: true,
            upload_url: `https://files.slack.com/upload/v1/${initCount}`,
            file_id: `F${initCount}`,
          });
        }
        if (String(url).startsWith('https://files.slack.com/upload/')) {
          return new Response('', { status: 200 });
        }
        const body = JSON.parse(String(init.body)) as { files: Array<{ id: string }> };
        return json({ ok: true, files: body.files.map((file) => ({ id: file.id })) });
      })
    );

    const result = await slackAdapter.publish!.execute(
      target,
      [image(1), image(2)],
      credential
    );

    expect(result.status).toBe('published');
    expect(initCount).toBe(2);
  });

  it('omits initial_comment for an image-only post', async () => {
    let completeBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (String(url).includes('files.getUploadURLExternal')) {
          return json({
            ok: true,
            upload_url: 'https://files.slack.com/upload/v1/abc',
            file_id: 'F1',
          });
        }
        if (String(url).startsWith('https://files.slack.com/upload/')) {
          return new Response('', { status: 200 });
        }
        completeBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return json({ ok: true, files: [{ id: 'F1' }] });
      })
    );

    const result = await slackAdapter.publish!.execute(
      { ...target, content: '' },
      [image(1)],
      credential
    );

    expect(result.status).toBe('published');
    expect(completeBody).not.toBeNull();
    expect(completeBody!.initial_comment).toBeUndefined();
  });

  it('turns missing_scope into a clear files:write message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ ok: false, error: 'missing_scope' }))
    );

    const result = await slackAdapter.publish!.execute(target, [image(1)], credential);

    expect(result.status).toBe('pending');
    expect(result.error?.code).toBe('platform_limitation');
    expect(result.error?.message).toContain('files:write');
  });
});
