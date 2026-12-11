import crypto from 'node:crypto';
import { verifySlackSignature } from '@relay/core';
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
  type SentMessage,
  type ValidationIssue,
} from '../types';

/**
 * Slack Web API.
 *
 * Connect is an OAuth v2 install per workspace, then a channel picker. Webhooks
 * come from the Events API, which demands an answer inside three seconds — one
 * more reason ingress only records.
 *
 * Slack forwards DMs and @mentions, not plain channel chatter. The capability
 * flags say so.
 */

const API = 'https://slack.com/api';
const OAUTH = 'https://slack.com/oauth/v2';
const DEFAULT_SCOPES =
  'chat:write,channels:read,channels:history,app_mentions:read,im:history,im:write,users:read';

interface SlackEventBody {
  type: string;
  challenge?: string;
  event_id?: string;
  event_time?: number;
  event?: {
    type: string;
    channel?: string;
    channel_type?: string;
    user?: string;
    text?: string;
    ts?: string;
    thread_ts?: string;
    bot_id?: string;
    subtype?: string;
  };
  team_id?: string;
}

interface SlackAppConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string;
}

/** Tenant app wins; env is the fallback for a centrally configured deployment. */
function appConfigFrom(ctx: ConnectCtx): SlackAppConfig {
  const clientId = ctx.app?.clientId ?? process.env.SLACK_CLIENT_ID;
  const clientSecret = ctx.app?.clientSecret ?? process.env.SLACK_CLIENT_SECRET;
  const redirectUri = ctx.app?.redirectUri ?? process.env.SLACK_REDIRECT_URI;
  const scopes = ctx.app?.scopes ?? process.env.SLACK_SCOPES ?? DEFAULT_SCOPES;

  if (!clientId || !clientSecret || !redirectUri) {
    throw new ValidationFailed(
      'Slack app credentials are not set. Add them in Channels → Slack, or configure SLACK_CLIENT_ID/SECRET/REDIRECT_URI.'
    );
  }
  return { clientId, clientSecret, redirectUri, scopes };
}

async function call<T>(token: string, method: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=utf-8',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });

  const payload = (await response.json()) as { ok: boolean; error?: string } & Record<string, unknown>;
  if (!payload.ok) throw new Error(payload.error ?? `Slack ${method} failed`);
  return payload as T;
}

export const slackAdapter: PlatformAdapter = {
  key: 'slack',

  capabilities: {
    publish: true,
    inbox: true,
    analytics: false,
    media: { maxItems: 10, images: true, video: false, maxBytes: 20 * 1024 * 1024 },
    postTypes: ['text', 'image'],
    features: {
      typing: true,
      readReceipts: true,
      edit: false,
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
    async start(ctx: ConnectCtx) {
      const app = appConfigFrom(ctx);
      // A fresh, single-use state per attempt; the route stores its hash.
      const state = crypto.randomBytes(32).toString('hex');

      const params = new URLSearchParams({
        client_id: app.clientId,
        scope: app.scopes,
        redirect_uri: app.redirectUri,
        state,
      });

      return {
        kind: 'redirect' as const,
        url: `${OAUTH}/authorize?${params.toString()}`,
        state,
      };
    },

    async complete(ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const code = String((payload as { code?: string })?.code ?? '').trim();
      if (!code) throw new ValidationFailed('Slack returned no authorization code.');

      const app = appConfigFrom(ctx);
      const body = new URLSearchParams({
        client_id: app.clientId,
        client_secret: app.clientSecret,
        code,
        redirect_uri: app.redirectUri,
      });

      // Token exchange lives under /api, not /oauth/v2 (which is only the
      // authorize endpoint). Getting this wrong yields a non-JSON response.
      const response = await fetch(`${API}/oauth.v2.access`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(15_000),
      });

      const text = await response.text();
      let data: {
        ok?: boolean;
        error?: string;
        access_token?: string;
        team?: { id?: string; name?: string };
        bot_user_id?: string;
      };
      try {
        data = JSON.parse(text) as typeof data;
      } catch {
        data = {};
      }

      if (!response.ok || !data.ok) {
        const reason = data.error ?? `HTTP ${response.status}: ${text.slice(0, 140)}`;
        throw new AuthExpired(reason);
      }

      const token = data.access_token;
      if (!token) throw new AuthExpired('Slack returned no bot token.');

      const teamId = String(data.team?.id ?? 'unknown');
      return {
        platformAccountRef: teamId,
        displayName: data.team?.name ?? 'Slack workspace',
        credential: { token, accountRef: teamId },
      };
    },

    async health(_account: Account, cred: Credential): Promise<AccountHealth> {
      try {
        await call(cred.token, 'auth.test');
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
      // Slack grants are revoked by the user in their own app settings; there
      // is no server-side revoke endpoint we may call with a bot token.
    },
  },

  publish: {
    async validate(draft: PostDraft): Promise<ValidationIssue[]> {
      const issues: ValidationIssue[] = [];
      const text = draft.content?.trim() ?? '';
      if (!text) issues.push({ field: 'content', message: 'Slack needs text to publish.' });
      if (text.length > 4000) {
        issues.push({ field: 'content', message: 'Slack messages are limited to 4000 characters.' });
      }
      return issues;
    },

    async execute(
      target: PostTarget,
      _media,
      cred: Credential
    ): Promise<PublishResult> {
      const text = target.content?.trim() ?? '';
      if (!text) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Nothing to publish.' },
        };
      }

      // Account ref is "<teamId>:<channelId>"; send to the channel half.
      const accountRef = String(target.options?.accountRef ?? cred.accountRef ?? '');
      const channel = accountRef.includes(':')
        ? accountRef.slice(accountRef.indexOf(':') + 1)
        : accountRef;

      if (!channel || channel === 'unselected') {
        return {
          status: 'pending',
          error: { code: 'not_connected', message: 'Select a Slack channel before publishing.' },
        };
      }

      let response: Response;
      try {
        response = await fetch(`${API}/chat.postMessage`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${cred.token}`,
            'content-type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({
            channel,
            text,
            unfurl_links: false,
            unfurl_media: false,
          }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (error) {
        return {
          status: 'pending',
          error: {
            code: 'provider_unavailable',
            message: `No response from Slack: ${(error as Error).message}. The post may exist — check before retrying.`,
          },
        };
      }

      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        ts?: string;
      };

      if (!response.ok) {
        return {
          status: 'pending',
          error: {
            code: response.status === 401 ? 'auth_expired' : 'provider_rejected',
            message: `Slack refused the post (${response.status}).`,
          },
        };
      }

      // Slack answers HTTP 200 with ok:false, so the body is the verdict.
      if (!payload.ok || !payload.ts) {
        return {
          status: 'pending',
          error: {
            code: 'provider_rejected',
            message: `Slack rejected the post: ${payload.error ?? 'unknown error'}.`,
          },
        };
      }

      return { status: 'published', platformPostRef: payload.ts };
    },
  },

  inbox: {
    async send(
      _acct: Account,
      cred: Credential,
      conv: RawConversation,
      msg: OutboundMessage
    ): Promise<SentMessage> {
      const sent = await call<{ ts: string }>(cred.token, 'chat.postMessage', {
        channel: conv.ref,
        text: msg.text,
      });
      return { ref: sent.ts, status: 'sent' };
    },

    async listConversations(acct: Account, cred: Credential): Promise<{ items: RawConversation[] }> {
      const result = await call<{ channels: Array<{ id: string; name: string }> }>(
        cred.token,
        'conversations.list',
        { limit: 100, exclude_archived: true }
      );

      return {
        items: result.channels.map((channel) => ({
          ref: channel.id,
          participant: { name: channel.name, handle: channel.name },
        })),
      };
    },

    async listMessages(
      _acct: Account,
      cred: Credential,
      conv: RawConversation,
      cursor?: string
    ) {
      const result = await call<{
        messages: Array<{ ts: string; text?: string; user?: string }>;
      }>(cred.token, 'conversations.history', { channel: conv.ref, limit: 100, cursor });

      return {
        items: result.messages.map((message) => ({
          ref: message.ts,
          conversationRef: conv.ref,
          direction: 'inbound',
          text: message.text,
        })),
      };
    },
  },

  webhook: {
    verify(raw: Buffer, headers: Headers, secret: string): boolean {
      return verifySlackSignature(
        secret,
        raw,
        headers.get('x-slack-request-timestamp') ?? undefined,
        headers.get('x-slack-signature') ?? undefined
      );
    },

    parse(raw: Buffer, _headers: Headers): NormalizedEvent[] {
      let body: SlackEventBody;
      try {
        body = JSON.parse(raw.toString('utf8')) as SlackEventBody;
      } catch {
        return [];
      }

      const event = body.event;
      if (!event || !body.event_id) return [];

      // app_mention and message carry content; other events are acknowledged
      // and ignored rather than turned into fake normalized events.
      if (event.type !== 'message' && event.type !== 'app_mention') return [];
      if (!event.channel || !event.ts) return [];
      // Never ingest another bot's (or our own) message — that is a reply loop.
      if (event.bot_id) return [];
      // Ignore joins/leaves/channel-topic and other non-message subtypes.
      if (event.subtype) return [];

      // The account is "<team>:<channel>", matching the selected channel
      // account. The conversation is keyed by the channel (not a thread ts), so
      // a reply can be sent back to the channel id.
      const teamId = body.team_id ?? 'unknown';
      const threadRef = event.channel;

      return [
        {
          eventId: body.event_id ?? '',
          platform: 'slack',
          accountRef: `${teamId}:${event.channel}`,
          kind: 'message.created',
          occurredAt: new Date((body.event_time ?? Date.now() / 1000) * 1000).toISOString(),
          conversation: {
            ref: threadRef,
            participant: event.user ? { name: event.user, handle: event.user } : undefined,
          },
          message: {
            ref: event.ts,
            direction: 'inbound',
            text: event.text,
            status: 'received',
          },
        },
      ];
    },
  },

  limits: { velocityPerHour: 60, cooldownMs: 1_000 },
};
