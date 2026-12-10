import { verifySlackSignature } from '@relay/core';
import type {
  Account,
  AccountHealth,
  Credential,
  ConnectCtx,
  ConnectedAccount,
  NormalizedEvent,
  OutboundMessage,
  PlatformAdapter,
  RawConversation,
  SentMessage,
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
  };
  team_id?: string;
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
      const params = new URLSearchParams({
        client_id: process.env.SLACK_CLIENT_ID ?? '',
        scope: 'chat:write,channels:history,im:history,im:read,im:write,users:read',
        redirect_uri: ctx.redirectUrl ?? '',
        state: ctx.profileId,
      });

      return {
        kind: 'redirect' as const,
        url: `https://slack.com/oauth/v2/authorize?${params.toString()}`,
        state: ctx.profileId,
      };
    },

    async complete(_ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const record = payload as { access_token?: string; team?: { id?: string; name?: string } };
      const token = record.access_token;
      if (!token) throw new Error('Slack did not return an access token.');

      return {
        platformAccountRef: record.team?.id ?? 'unknown',
        displayName: record.team?.name ?? 'Slack workspace',
        credential: { token, accountRef: record.team?.id },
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

      // Only messages carry content; other event types are acknowledged and
      // ignored rather than turned into fake normalized events.
      if (event.type !== 'message' || !event.channel || !event.ts) return [];

      const threadRef = event.channel;
      const inbound = !event.bot_id;

      return [
        {
          eventId: body.event_id ?? '',
          platform: 'slack',
          accountRef: body.team_id ?? threadRef,
          kind: 'message.created',
          occurredAt: new Date((body.event_time ?? Date.now() / 1000) * 1000).toISOString(),
          conversation: { ref: threadRef },
          message: {
            ref: event.ts,
            direction: inbound ? 'inbound' : 'outbound',
            text: event.text,
            status: inbound ? 'received' : 'sent',
          },
        },
      ];
    },
  },

  limits: { velocityPerHour: 60, cooldownMs: 1_000 },
};
