import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';
import {
  AuthExpired,
  PlatformLimitation,
  ProviderUnavailable,
  ValidationFailed,
  type Account,
  type AccountHealth,
  type ConnectedAccount,
  type ConnectCtx,
  type Credential,
  type NormalizedEvent,
  type OutboundMessage,
  type Page,
  type PlatformAdapter,
  type RawConversation,
  type RawMessage,
  type SentMessage,
} from '../types';

/**
 * LINE Messaging API (Official Account bot).
 *
 * Text-only MVP: connect a channel with its channel access token, receive
 * signed webhook text messages, and push text replies through the existing
 * conversation send path. LINE IDs are opaque strings; never parse or invent
 * them.
 */

const API_BASE = process.env.LINE_API_BASE_URL ?? 'https://api.line.me';
const HTTP_TIMEOUT_MS = 15_000;
const MAX_TEXT = 5000;
const SIGNATURE_RE = /^[A-Za-z0-9+/]{43}=$/;

interface LineBotInfo {
  userId?: string;
  basicId?: string;
  displayName?: string;
  premiumId?: string;
  pictureUrl?: string;
}

interface LineEvent {
  type?: string;
  mode?: string;
  timestamp?: number;
  webhookEventId?: string;
  source?: { type?: string; userId?: string; groupId?: string; roomId?: string };
  message?: { type?: string; id?: string; text?: string };
}

interface LineEnvelope {
  destination?: unknown;
  events?: unknown;
}

interface LineErrorBody {
  message?: string;
}

interface LineResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}

/**
 * Some routers return a LINE edge IP that is unreachable from the host. When
 * LINE_DNS_SERVERS is set (comma-separated resolvers), only LINE API hostnames
 * resolve through those servers; every other request keeps the OS resolver.
 */
const LINE_DNS_SERVERS = (process.env.LINE_DNS_SERVERS ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);

function isLineHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'line.me' || host.endsWith('.line.me');
}

const lineTransport = (() => {
  if (LINE_DNS_SERVERS.length === 0 || process.env.NODE_ENV === 'test') return null;

  const resolver = new dns.promises.Resolver();
  resolver.setServers(LINE_DNS_SERVERS);
  const cache = new Map<string, { ips: string[]; expiresAt: number }>();

  async function resolve(hostname: string): Promise<string[]> {
    const cached = cache.get(hostname);
    if (cached && cached.expiresAt > Date.now()) return cached.ips;
    const ips = await resolver.resolve4(hostname);
    if (ips.length === 0) throw new Error(`No IPv4 address for ${hostname}`);
    cache.set(hostname, { ips, expiresAt: Date.now() + 5 * 60_000 });
    return ips;
  }

  const lookup = (
    hostname: string,
    options: { all?: boolean } | undefined,
    callback: (error: NodeJS.ErrnoException | null, ...args: unknown[]) => void
  ): void => {
    if (!isLineHost(hostname)) {
      dns.lookup(hostname, options as dns.LookupAllOptions, callback as never);
      return;
    }
    resolve(hostname).then(
      (ips) => {
        if (options?.all) {
          callback(null, ips.map((address) => ({ address, family: 4 })));
        } else {
          callback(null, ips[0]!, 4);
        }
      },
      () => {
        // Fall back to the OS resolver rather than failing outright.
        dns.lookup(hostname, options as dns.LookupAllOptions, callback as never);
      }
    );
  };

  const agent = new Agent({ connect: { lookup: lookup as never } });
  return { agent };
})();

async function lineFetch(
  path: string,
  token: string,
  init: RequestInit = {}
): Promise<LineResponse> {
  const url = `${API_BASE}${path}`;
  const request = {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.headers as Record<string, string> | undefined),
    },
    redirect: 'error' as const,
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  };

  try {
    if (lineTransport && isLineHost(new URL(url).hostname)) {
      const response = await undiciFetch(url, {
        ...request,
        dispatcher: lineTransport.agent,
      } as unknown as Parameters<typeof undiciFetch>[1]);
      return response as unknown as LineResponse;
    }
    return (await fetch(url, request)) as unknown as LineResponse;
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    const detailText = cause?.code ?? cause?.message ?? (error as Error).message;
    throw new ProviderUnavailable(`LINE is unreachable: ${detailText}`);
  }
}

async function botInfo(token: string): Promise<LineBotInfo> {
  const response = await lineFetch('/v2/bot/info', token);
  if (response.status === 401) {
    throw new AuthExpired('LINE rejected the channel access token.');
  }
  if (!response.ok) {
    throw new ProviderUnavailable(`LINE bot info failed (${response.status}).`);
  }
  return (await response.json()) as LineBotInfo;
}

function detail(response: LineResponse, body: unknown): string {
  const text = (body as LineErrorBody | null)?.message ?? '';
  return text.slice(0, 200) || `HTTP ${response.status}`;
}

/** LINE requires a UUID retry key. Derive it deterministically from the send idempotency key. */
export function retryKeyFor(idemKey: string): string {
  const bytes = Buffer.from(createHash('sha256').update(idemKey).digest().subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function verifyLineSignature(
  raw: Buffer,
  signature: string | undefined,
  secret: string
): boolean {
  if (!signature || !SIGNATURE_RE.test(signature) || !secret) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  const actual = Buffer.from(signature, 'base64');
  return actual.length === expected.length && timingSafeEqual(expected, actual);
}

export const lineAdapter: PlatformAdapter = {
  key: 'line',

  capabilities: {
    publish: false,
    inbox: true,
    analytics: false,
    media: { maxItems: 0, images: false, video: false, maxBytes: 0 },
    postTypes: ['text'],
    features: {
      typing: false,
      readReceipts: false,
      edit: false,
      delete: false,
      reactions: false,
      templates: false,
    },
    rules: {
      replyWindowHours: null,
      requiresTemplate: false,
      canStartConversation: false,
      perMessageStatus: false,
    },
  },

  connect: {
    async start(_ctx: ConnectCtx, _req) {
      return {
        kind: 'code' as const,
        code: 'paste-line-credentials',
        instructions: [
          'Open LINE Developers Console for your Messaging API channel.',
          'Copy the Channel ID and Channel secret from Basic settings.',
          'Issue a long-lived Channel access token under Messaging API.',
          'Paste all three below. Relay validates the token with /v2/bot/info.',
          'Then copy the webhook URL shown after connecting into LINE → Messaging API → Webhook URL and click Verify.',
        ],
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      };
    },

    async complete(_ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const input = payload as {
        channelId?: string;
        channelSecret?: string;
        channelAccessToken?: string;
      };
      const channelId = String(input.channelId ?? '').trim();
      const channelSecret = String(input.channelSecret ?? '').trim();
      const token = String(input.channelAccessToken ?? '').trim();

      if (!channelId) throw new ValidationFailed('Enter the LINE Channel ID.');
      if (!channelSecret) throw new ValidationFailed('Enter the LINE Channel secret.');
      if (!token) throw new ValidationFailed('Enter the LINE Channel access token.');

      let info: LineBotInfo;
      try {
        info = await botInfo(token);
      } catch (error) {
        if (error instanceof AuthExpired) {
          throw new ValidationFailed(
            'LINE rejected that Channel access token. Issue a long-lived token and try again.'
          );
        }
        throw error;
      }
      if (!info.userId) {
        throw new ValidationFailed('LINE did not return a bot user ID for this token.');
      }

      const displayName = info.displayName?.trim() || info.basicId?.trim() || `LINE ${info.userId}`;

      return {
        platformAccountRef: info.userId,
        displayName,
        credential: {
          token,
          accountRef: info.userId,
          extra: {
            channelId,
            channelSecret,
            basicId: info.basicId ?? '',
            displayName,
          },
        },
      };
    },

    async health(_account: Account, cred: Credential): Promise<AccountHealth> {
      try {
        await botInfo(cred.token);
        return {
          tokenValid: true,
          canPost: false,
          canFetch: true,
          needsReconnect: false,
          issues: [],
        };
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
      // LINE has no server-side session to end; the local credential is deleted.
    },
  },

  inbox: {
    async send(
      _acct: Account,
      cred: Credential,
      conv: RawConversation,
      msg: OutboundMessage,
      idemKey: string
    ): Promise<SentMessage> {
      if (msg.attachments && msg.attachments.length > 0) {
        throw new ValidationFailed('LINE text replies only in this version.');
      }

      const text = msg.text.trim();
      if (!text || text.length > MAX_TEXT) {
        throw new ValidationFailed(`LINE text must be 1–${MAX_TEXT} characters.`);
      }
      if (!conv.ref) {
        throw new ValidationFailed('This LINE conversation has no recipient ID.');
      }

      const retryKey = retryKeyFor(idemKey);
      const response = await lineFetch('/v2/bot/message/push', cred.token, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-line-retry-key': retryKey,
        },
        body: JSON.stringify({
          to: conv.ref,
          messages: [{ type: 'text', text }],
        }),
      });

      if (response.status === 401) {
        throw new AuthExpired('LINE rejected the channel access token. Reconnect the channel.');
      }

      if (response.status === 409) {
        const accepted = response.headers.get('x-line-accepted-request-id');
        if (accepted) {
          return { ref: accepted, status: 'sent' };
        }
        const body = await response.json().catch(() => null);
        throw new ValidationFailed(`LINE rejected the retry key: ${detail(response, body)}`);
      }

      if (!response.ok) {
        const body = await response.json().catch(() => null);
        if (response.status === 400) {
          throw new ValidationFailed(`LINE rejected the message: ${detail(response, body)}`);
        }
        if (response.status === 403 || response.status === 404) {
          throw new PlatformLimitation(`LINE refused the recipient: ${detail(response, body)}`);
        }
        if (response.status === 429) {
          throw new ProviderUnavailable('LINE rate limit or monthly quota reached.');
        }
        throw new ProviderUnavailable(`LINE returned HTTP ${response.status}.`);
      }

      const requestId =
        response.headers.get('x-line-request-id') ??
        response.headers.get('x-line-accepted-request-id') ??
        retryKey;
      return { ref: requestId, status: 'sent' };
    },

    async listConversations(): Promise<Page<RawConversation>> {
      // LINE exposes no bot conversation history API; Relay stores what it received.
      return { items: [] };
    },

    async listMessages(): Promise<Page<RawMessage>> {
      return { items: [] };
    },
  },

  webhook: {
    verify(raw: Buffer, headers: Headers, secret: string): boolean {
      return verifyLineSignature(raw, headers.get('x-line-signature') ?? undefined, secret);
    },

    parse(raw: Buffer, _headers: Headers): NormalizedEvent[] {
      let envelope: LineEnvelope;
      try {
        envelope = JSON.parse(raw.toString('utf8')) as LineEnvelope;
      } catch {
        return [];
      }

      const destination = typeof envelope.destination === 'string' ? envelope.destination : '';
      const list = Array.isArray(envelope.events) ? envelope.events : [];
      if (!destination || list.length === 0) return [];

      const events: NormalizedEvent[] = [];
      for (const value of list) {
        if (!value || typeof value !== 'object') continue;
        const event = value as LineEvent;

        // Standby events must never trigger replies or unread state.
        if (event.mode && event.mode !== 'active') continue;
        if (event.type !== 'message') continue;
        // MVP: direct user text messages only. Groups/rooms and media are later phases.
        if (event.source?.type !== 'user' || !event.source.userId) continue;
        if (event.message?.type !== 'text' || !event.message.id || !event.message.text) continue;
        if (!event.webhookEventId) continue;

        const userId = event.source.userId;
        events.push({
          eventId: `line_${event.webhookEventId}`,
          platform: 'line',
          accountRef: destination,
          kind: 'message.created',
          occurredAt: new Date(
            typeof event.timestamp === 'number' ? event.timestamp : Date.now()
          ).toISOString(),
          conversation: {
            ref: userId,
            participant: { handle: userId, platformUserRef: userId },
          },
          message: {
            ref: event.message.id,
            direction: 'inbound',
            text: event.message.text,
            status: 'received',
          },
        });
      }

      return events;
    },
  },

  limits: { velocityPerHour: 60 },
};
