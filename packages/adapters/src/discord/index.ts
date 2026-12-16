import crypto from 'node:crypto';
import {
  AuthExpired,
  ValidationFailed,
  type Account,
  type AccountHealth,
  type Credential,
  type ConnectCtx,
  type ConnectedAccount,
  type NormalizedEvent,
  type OutboundMessage,
  type PlatformAdapter,
  type PublishResult,
  type PostDraft,
  type PostTarget,
  type RawConversation,
  type RawMessage,
  type ResolvedMedia,
  type SentMessage,
  type ValidationIssue,
} from '../types';

/**
 * Discord — operator-owned central bot.
 *
 * Outbound uses the bot token against the REST API. Inbound has no HTTP webhook:
 * a separate Gateway worker feeds normalized messages into Relay (the `parse`
 * below understands that payload). User OAuth is only installation/ownership
 * proof; the bot token is the operator secret.
 */

const API = 'https://discord.com/api/v10';
const OAUTH = 'https://discord.com/oauth2/authorize';
const TOKEN = 'https://discord.com/api/oauth2/token';

// View Channels | Send Messages | Read Message History | Embed Links | Attach Files
const PERMISSIONS = 1024 + 2048 + 65536 + 16384 + 32768;
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

function imageFilename(media: ResolvedMedia, index: number): string {
  if (media.filename) return media.filename;
  const contentType = (media.contentType ?? '').toLowerCase();
  const ext =
    contentType === 'image/png'
      ? 'png'
      : contentType === 'image/gif'
        ? 'gif'
        : contentType === 'image/webp'
          ? 'webp'
          : 'jpg';
  return `relay-image-${index + 1}.${ext}`;
}

interface DiscordAppConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  botToken: string;
  scopes: string;
}

function appConfigFrom(ctx: ConnectCtx): DiscordAppConfig {
  const clientId = ctx.app?.clientId ?? process.env.DISCORD_CLIENT_ID;
  const clientSecret = ctx.app?.clientSecret ?? process.env.DISCORD_CLIENT_SECRET;
  const redirectUri = ctx.app?.redirectUri ?? process.env.DISCORD_REDIRECT_URI;
  // The tenant's operator bot token wins; env is the central fallback.
  const botToken = ctx.app?.botToken ?? process.env.DISCORD_BOT_TOKEN;
  const scopes = 'bot identify guilds';

  if (!clientId || !clientSecret || !redirectUri) {
    throw new ValidationFailed(
      'Discord app credentials are not set. Add them in Channels → Discord, or configure DISCORD_CLIENT_ID/SECRET/REDIRECT_URI.'
    );
  }
  if (!botToken) {
    throw new ValidationFailed(
      'Discord bot token is not set. Add it in Channels → Discord → Bot token.'
    );
  }

  return { clientId, clientSecret, redirectUri, botToken, scopes };
}

async function botGet<T>(token: string, path: string): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    headers: { authorization: `Bot ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Discord ${path} failed (${response.status})`);
  return (await response.json()) as T;
}

export const discordAdapter: PlatformAdapter = {
  key: 'discord',

  capabilities: {
    publish: true,
    inbox: true,
    analytics: false,
    media: { maxItems: MAX_IMAGES, images: true, video: false, maxBytes: MAX_IMAGE_BYTES },
    postTypes: ['text', 'image'],
    features: {
      typing: true,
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
      perMessageStatus: false,
    },
  },

  connect: {
    async start(ctx: ConnectCtx) {
      const app = appConfigFrom(ctx);
      const state = crypto.randomBytes(32).toString('hex');

      const params = new URLSearchParams({
        client_id: app.clientId,
        redirect_uri: app.redirectUri,
        response_type: 'code',
        scope: app.scopes,
        permissions: String(PERMISSIONS),
        state,
      });

      return {
        kind: 'redirect' as const,
        url: `${OAUTH}?${params.toString()}`,
        state,
      };
    },

    async complete(ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const record = payload as { code?: string; guildId?: string };
      const code = String(record.code ?? '').trim();
      const guildId = String(record.guildId ?? '').trim();

      if (!code) throw new ValidationFailed('Discord returned no authorization code.');
      if (!guildId) throw new ValidationFailed('Discord did not return a guild id.');

      const app = appConfigFrom(ctx);

      const body = new URLSearchParams({
        client_id: app.clientId,
        client_secret: app.clientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: app.redirectUri,
      });

      const tokenResponse = await fetch(TOKEN, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(15_000),
      });

      const tokenPayload = (await tokenResponse.json().catch(() => ({}))) as {
        access_token?: string;
        error?: string;
      };
      if (!tokenResponse.ok || !tokenPayload.access_token) {
        throw new AuthExpired(String(tokenPayload.error ?? 'Discord refused the code.'));
      }

      // Verify the installer actually manages this guild.
      const guildsResponse = await fetch(`${API}/users/@me/guilds`, {
        headers: { authorization: `Bearer ${tokenPayload.access_token}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!guildsResponse.ok) {
        throw new AuthExpired('Discord rejected the installation token.');
      }
      const guilds = (await guildsResponse.json()) as Array<{
        id: string;
        name: string;
        owner?: boolean;
        permissions?: string;
      }>;
      const guild = guilds.find((entry) => entry.id === guildId);
      if (!guild) throw new AuthExpired('You do not manage that Discord server.');

      const permissions = BigInt(guild.permissions ?? '0');
      const MANAGE_GUILD = 0x20n;
      const ADMINISTRATOR = 0x8n;
      if (!guild.owner && (permissions & MANAGE_GUILD) === 0n && (permissions & ADMINISTRATOR) === 0n) {
        throw new AuthExpired('You need Manage Server permission on that Discord server.');
      }

      // Confirm the bot is installed and can see the guild.
      const guildInfo = await botGet<{ name?: string }>(app.botToken, `/guilds/${guildId}`);

      return {
        platformAccountRef: `${guildId}:unselected`,
        displayName: guildInfo.name ?? guild.name,
        // The operator bot token is what actually sends.
        credential: { token: app.botToken, accountRef: guildId },
      };
    },

    async health(_account: Account, cred: Credential): Promise<AccountHealth> {
      try {
        await botGet(cred.token, '/users/@me');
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
      // The bot stays installed; disconnecting a Relay account only stops it.
    },
  },

  publish: {
    async validate(draft: PostDraft): Promise<ValidationIssue[]> {
      const issues: ValidationIssue[] = [];
      const text = draft.content?.trim() ?? '';
      if (!text) issues.push({ field: 'content', message: 'Discord needs text to publish.' });
      if (text.length > 2000) {
        issues.push({ field: 'content', message: 'Discord messages are limited to 2000 characters.' });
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
      if (text.length > 2000) {
        return {
          status: 'pending',
          error: { code: 'platform_limitation', message: 'Discord allows 2000 characters.' },
        };
      }
      if (images.length > MAX_IMAGES) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message: `Discord supports up to ${MAX_IMAGES} images per message.`,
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
              message: 'Discord accepts JPEG, PNG, GIF or WebP images.',
            },
          };
        }
        if (!image.bytes || image.bytes.length > MAX_IMAGE_BYTES) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Discord images must be 10 MB or smaller.',
            },
          };
        }
      }

      const accountRef = String(target.options?.accountRef ?? cred.accountRef ?? '');
      const channelId = accountRef.includes(':')
        ? accountRef.slice(accountRef.indexOf(':') + 1)
        : accountRef;
      if (!channelId || channelId === 'unselected') {
        return {
          status: 'pending',
          error: { code: 'not_connected', message: 'Select a Discord channel before publishing.' },
        };
      }

      let response: Response;
      try {
        if (images.length === 0) {
          response = await fetch(`${API}/channels/${channelId}/messages`, {
            method: 'POST',
            headers: {
              authorization: `Bot ${cred.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
            signal: AbortSignal.timeout(15_000),
          });
        } else {
          const form = new FormData();
          form.append(
            'payload_json',
            JSON.stringify({
              ...(text ? { content: text } : {}),
              allowed_mentions: { parse: [] },
              attachments: images.map((image, index) => ({
                id: index,
                filename: imageFilename(image, index),
              })),
            })
          );
          images.forEach((image, index) => {
            const contentType = (image.contentType ?? '').toLowerCase();
            form.append(
              `files[${index}]`,
              new Blob([new Uint8Array(image.bytes!)], { type: contentType }),
              imageFilename(image, index)
            );
          });
          response = await fetch(`${API}/channels/${channelId}/messages`, {
            method: 'POST',
            headers: { authorization: `Bot ${cred.token}` },
            body: form,
            signal: AbortSignal.timeout(60_000),
          });
        }
      } catch (error) {
        return {
          status: 'pending',
          error: {
            code: 'provider_unavailable',
            message: `No response from Discord: ${(error as Error).message}. The post may exist — check before retrying.`,
          },
        };
      }

      if (response.status === 401) {
        return {
          status: 'pending',
          error: { code: 'auth_expired', message: 'Discord rejected the bot token. Reconnect.' },
        };
      }
      if (response.status === 403) {
        return {
          status: 'pending',
          error: {
            code: 'platform_limitation',
            message:
              images.length > 0
                ? 'The bot cannot attach files in that channel. Check the Attach Files permission.'
                : 'The bot cannot post in that channel.',
          },
        };
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        return {
          status: 'pending',
          error: {
            code: 'provider_rejected',
            message: `Discord refused the post (${response.status}). ${detail}`.trim(),
          },
        };
      }

      const message = (await response.json().catch(() => ({}))) as { id?: string };
      if (!message.id) {
        return {
          status: 'pending',
          error: { code: 'unknown_outcome', message: 'Discord accepted the post but returned no id.' },
        };
      }

      return { status: 'published', platformPostRef: message.id };
    },
  },

  inbox: {
    /** Reply to the channel the conversation belongs to. */
    async send(
      _acct: Account,
      cred: Credential,
      conv: RawConversation,
      msg: OutboundMessage
    ): Promise<SentMessage> {
      const response = await fetch(`${API}/channels/${conv.ref}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bot ${cred.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ content: msg.text, allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        throw new Error(`Discord send failed (${response.status}).`);
      }

      const data = (await response.json()) as { id?: string };
      if (!data.id) throw new Error('Discord accepted but returned no message id.');
      return { ref: data.id, status: 'sent' };
    },

    async listConversations(): Promise<{ items: RawConversation[] }> {
      return { items: [] };
    },

    async listMessages(): Promise<{ items: RawMessage[] }> {
      return { items: [] };
    },
  },

  webhook: {
    // Discord has no inbound message webhook; polling (or the Gateway worker)
    // feeds Relay.
    verify(): boolean {
      return false;
    },
    parse(raw: Buffer): NormalizedEvent[] {
      let payload: {
        guildId?: string;
        channelId?: string;
        messageId?: string;
        authorId?: string;
        authorName?: string;
        content?: string;
        createdAt?: string;
      };
      try {
        payload = JSON.parse(raw.toString('utf8')) as typeof payload;
      } catch {
        return [];
      }

      if (!payload.guildId || !payload.channelId || !payload.messageId) return [];

      return [
        {
          eventId: `dc_${payload.messageId}`,
          platform: 'discord',
          accountRef: `${payload.guildId}:${payload.channelId}`,
          kind: 'message.created',
          occurredAt: payload.createdAt ?? new Date().toISOString(),
          conversation: {
            ref: payload.channelId,
            participant: payload.authorId
              ? { name: payload.authorName ?? payload.authorId, handle: payload.authorId }
              : undefined,
          },
          message: {
            ref: payload.messageId,
            direction: 'inbound',
            text: payload.content,
            status: 'received',
          },
        },
      ];
    },
  },

  limits: { velocityPerHour: 60 },
};
