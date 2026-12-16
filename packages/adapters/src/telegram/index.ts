import { verifyTelegramSecret } from '@relay/core';
import type {
  Account,
  AccountHealth,
  AdapterCapabilities,
  Credential,
  ConnectCtx,
  ConnectedAccount,
  NormalizedEvent,
  OutboundMessage,
  PlatformAdapter,
  PublishResult,
  PostDraft,
  PostTarget,
  RawConversation,
  RawMessage,
  ResolvedMedia,
  SentMessage,
  ValidationIssue,
} from '../types';

/**
 * Telegram Bot API.
 *
 * Connect is a code handshake: the operator pastes a BotFather token into our
 * UI, we validate it with getMe, then register the webhook with a secret token.
 *
 * Telegram does not expose read receipts for ordinary bot chats and emits no
 * deletion events. The capability flags say so, and the UI hides those controls
 * rather than promising something the platform cannot do.
 */

const API = 'https://api.telegram.org';
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const CAPTION_LIMIT = 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif']);

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date: number;
    text?: string;
    chat: { id: number | string; type: string; title?: string; first_name?: string; username?: string };
    from?: { id: number; first_name?: string; username?: string };
  };
  edited_message?: TelegramUpdate['message'];
  callback_query?: unknown;
}

async function call<T>(token: string, method: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });

  const payload = (await response.json()) as { ok: boolean; result?: T; description?: string };
  if (!payload.ok) {
    throw new Error(payload.description ?? `Telegram ${method} failed (${response.status})`);
  }
  return payload.result as T;
}

async function callMultipart<T>(token: string, method: string, form: FormData): Promise<T> {
  const response = await fetch(`${API}/bot${token}/${method}`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(60_000),
  });

  const payload = (await response.json().catch(() => null)) as
    | { ok?: boolean; result?: T; description?: string }
    | null;
  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.description ?? `Telegram ${method} failed (${response.status})`);
  }
  return payload.result as T;
}

function imageFilename(media: ResolvedMedia, index: number): string {
  if (media.filename) return media.filename;
  const contentType = (media.contentType ?? '').toLowerCase();
  const ext = contentType === 'image/png' ? 'png' : contentType === 'image/gif' ? 'gif' : 'jpg';
  return `relay-image-${index + 1}.${ext}`;
}

export const telegramAdapter: PlatformAdapter = {
  key: 'telegram',

  capabilities: {
    publish: true,
    inbox: true,
    analytics: false,
    media: { maxItems: MAX_IMAGES, images: true, video: false, maxBytes: MAX_IMAGE_BYTES },
    postTypes: ['text', 'image'],
    features: {
      typing: true,
      // Telegram exposes no read receipts for ordinary bot chats.
      readReceipts: false,
      edit: true,
      delete: false,
      reactions: true,
      templates: false,
    },
    rules: {
      replyWindowHours: null,
      requiresTemplate: false,
      canStartConversation: true,
      perMessageStatus: true,
    },
  },

  connect: {
    async start(_ctx: ConnectCtx, req: { oauthAppId?: string }) {
      // The token pastes into our UI; we return the instructions the operator
      // follows. The token itself arrives at `complete`.
      return {
        kind: 'code' as const,
        code: req.oauthAppId ? 'validate' : 'paste-token',
        instructions: [
          'Open @BotFather in Telegram and send /newbot (or /token for an existing bot).',
          'Copy the bot token, which looks like 123456:ABC-DEF…',
          'Paste it below. We validate it against getMe before storing it.',
          'Then add the bot to the target group or channel as an administrator.',
        ],
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      };
    },

    async complete(_ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const token = String((payload as { token?: string })?.token ?? '');
      if (!token.includes(':')) throw new Error('That does not look like a bot token.');

      // Validate before storing anything.
      const me = await call<{ id: number; username?: string; first_name?: string }>(
        token,
        'getMe'
      );

      return {
        platformAccountRef: String(me.id),
        displayName: me.first_name ?? me.username ?? `bot ${me.id}`,
        credential: { token, accountRef: String(me.id) },
      };
    },

    async health(_account: Account, cred: Credential): Promise<AccountHealth> {
      // The vault hands the adapter a token; the caller resolves it.
      const token = cred.token;
      try {
        await call(token, 'getMe');
        return { tokenValid: true, canPost: true, canFetch: true, needsReconnect: false, issues: [] };
      } catch (error) {
        return {
          tokenValid: false,
          canPost: false,
          canFetch: false,
          needsReconnect: true,
          issues: [(error as Error).message],
        };
      }
    },

    async disconnect(): Promise<void> {
      // Revoke the webhook; the credential row is deleted by the caller.
      // Nothing else to do: Telegram has no server-side session to end.
    },
  },

  publish: {
    async validate(draft: PostDraft): Promise<ValidationIssue[]> {
      const issues: ValidationIssue[] = [];
      if (!draft.content?.trim()) {
        issues.push({ field: 'content', message: 'Telegram needs text to publish.' });
      }
      return issues;
    },

    async execute(
      target: PostTarget,
      media: ResolvedMedia[],
      cred: Credential
    ): Promise<PublishResult> {
      const text = target.content?.trim() ?? '';
      const images = (media ?? []).filter(
        (item) =>
          Boolean(item.bytes && item.bytes.length > 0) &&
          (item.contentType ?? '').toLowerCase().startsWith('image/')
      );

      if (!text && images.length === 0) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Nothing to publish.' },
        };
      }

      const chatId = String(target.options?.chatId ?? '');
      if (!chatId) {
        return {
          status: 'pending',
          error: { code: 'not_connected', message: 'No Telegram chat connected for this bot.' },
        };
      }

      if (images.length === 0) {
        try {
          const sent = await call<{ message_id: number }>(cred.token, 'sendMessage', {
            chat_id: chatId,
            text,
          });
          return { status: 'published', platformPostRef: String(sent.message_id) };
        } catch (error) {
          return {
            status: 'pending',
            error: { code: 'provider_rejected', message: (error as Error).message },
          };
        }
      }

      if (images.length > MAX_IMAGES) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: `Telegram supports up to ${MAX_IMAGES} images per post.`,
          },
        };
      }

      for (const image of images) {
        const contentType = (image.contentType ?? '').toLowerCase();
        if (!IMAGE_TYPES.has(contentType)) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Telegram accepts JPEG, PNG or GIF images.',
            },
          };
        }
        if (!image.bytes || image.bytes.length > MAX_IMAGE_BYTES) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Telegram images must be 10 MB or smaller.',
            },
          };
        }
      }

      const hasGif = images.some(
        (image) => (image.contentType ?? '').toLowerCase() === 'image/gif'
      );
      if (hasGif && images.length > 1) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: 'Telegram photo albums support JPEG or PNG. Send GIFs one at a time.',
          },
        };
      }

      const caption = text && text.length <= CAPTION_LIMIT ? text : undefined;

      try {
        let ref = '';
        if (images.length === 1) {
          const image = images[0]!;
          const contentType = (image.contentType ?? '').toLowerCase();
          const form = new FormData();
          form.append('chat_id', chatId);
          if (caption) form.append('caption', caption);
          const field = contentType === 'image/gif' ? 'animation' : 'photo';
          form.append(
            field,
            new Blob([new Uint8Array(image.bytes!)], { type: contentType }),
            imageFilename(image, 0)
          );
          const sent = await callMultipart<{ message_id?: number }>(
            cred.token,
            contentType === 'image/gif' ? 'sendAnimation' : 'sendPhoto',
            form
          );
          ref = sent?.message_id ? String(sent.message_id) : '';
        } else {
          const form = new FormData();
          form.append('chat_id', chatId);
          form.append(
            'media',
            JSON.stringify(
              images.map((_image, index) => ({
                type: 'photo',
                media: `attach://file${index}`,
                ...(index === 0 && caption ? { caption } : {}),
              }))
            )
          );
          images.forEach((image, index) => {
            const contentType = (image.contentType ?? '').toLowerCase();
            form.append(
              `file${index}`,
              new Blob([new Uint8Array(image.bytes!)], { type: contentType }),
              imageFilename(image, index)
            );
          });
          const sent = await callMultipart<Array<{ message_id?: number }>>(
            cred.token,
            'sendMediaGroup',
            form
          );
          ref = sent?.[0]?.message_id ? String(sent[0].message_id) : '';
        }

        if (!ref) {
          return {
            status: 'pending',
            error: {
              code: 'unknown_outcome',
              message: 'Telegram accepted the images but returned no message id; verify before retrying.',
            },
          };
        }

        if (text && !caption) {
          try {
            await call<{ message_id: number }>(cred.token, 'sendMessage', {
              chat_id: chatId,
              text,
            });
          } catch (error) {
            return {
              status: 'pending',
              error: {
                code: 'provider_unavailable',
                message: `Telegram images were sent, but the follow-up text failed: ${(error as Error).message}. Check before retrying.`,
              },
            };
          }
        }

        return { status: 'published', platformPostRef: ref };
      } catch (error) {
        return {
          status: 'pending',
          error: { code: 'provider_rejected', message: (error as Error).message },
        };
      }
    },
  },

  inbox: {
    async send(
      _acct: Account,
      cred: Credential,
      conv: RawConversation,
      msg: OutboundMessage
    ): Promise<SentMessage> {
      const sent = await call<{ message_id: number }>(cred.token, 'sendMessage', {
        chat_id: conv.ref,
        text: msg.text,
      });
      return { ref: String(sent.message_id), status: 'sent' };
    },

    async typing(_acct: Account, cred: Credential, conv: RawConversation): Promise<void> {
      await call(cred.token, 'sendChatAction', { chat_id: conv.ref, action: 'typing' });
    },

    async listConversations(): Promise<{ items: RawConversation[] }> {
      // The Bot API exposes no conversation list; the inbox is built from
      // updates we received and stored, which is the intended design.
      return { items: [] };
    },

    async listMessages(): Promise<{ items: RawMessage[] }> {
      return { items: [] };
    },
  },

  webhook: {
    verify(raw: Buffer, headers: Headers, secret: string): boolean {
      return verifyTelegramSecret(secret, headers.get('x-telegram-bot-api-secret-token') ?? undefined);
    },

    parse(raw: Buffer, _headers: Headers): NormalizedEvent[] {
      let update: TelegramUpdate;
      try {
        update = JSON.parse(raw.toString('utf8')) as TelegramUpdate;
      } catch {
        return [];
      }

      const message = update.message ?? update.edited_message;
      if (!message) return [];

      const chatRef = String(message.chat.id);
      const edited = !update.message && Boolean(update.edited_message);

      return [
        {
          eventId: `tg_${update.update_id}_${message.message_id}${edited ? '_e' : ''}`,
          platform: 'telegram',
          accountRef: chatRef,
          kind: edited ? 'message.edited' : 'message.created',
          occurredAt: new Date(message.date * 1000).toISOString(),
          conversation: {
            ref: chatRef,
            participant: {
              name: message.chat.title ?? message.chat.first_name,
              handle: message.chat.username,
            },
          },
          message: {
            ref: String(message.message_id),
            direction: 'inbound',
            text: message.text,
            status: 'received',
          },
        },
      ];
    },
  },

  limits: { velocityPerHour: 60 },
};
