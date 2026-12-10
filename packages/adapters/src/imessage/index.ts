import crypto from 'node:crypto';
import {
  AuthExpired,
  PlatformLimitation,
  ProviderUnavailable,
  ValidationFailed,
  type Credential,
  type Account,
  type AdapterCapabilities,
  type ConnectedAccount,
  type ConnectCtx,
  type ConnectRequest,
  type NormalizedEvent,
  type OutboundMessage,
  type PlatformAdapter,
  type RawConversation,
  type RawMessage,
  type SentMessage,
} from '../types';

/**
 * iMessage through LoopMessage.
 *
 * Two provider facts shape everything here:
 *
 *   1. The API key is sent as a **raw** `Authorization` header — no Bearer.
 *   2. There is no "who am I" call, so a key cannot be validated at rest. It is
 *      proven by the first send, and the card says so rather than faking a
 *      check.
 *
 * The sandbox also cannot start a conversation: the contact must have messaged
 * first, and the reply window is 24 hours. Both are advertised in capabilities
 * so no caller has to know them.
 */

const BASE = 'https://a.loopmessage.com';
const SEND_PATH = '/api/v1/message/send/';

async function isDeliverableUrlGuard(): Promise<void> {
  // Fixed origin: there is no user-supplied URL anywhere in this adapter, so
  // there is nothing to SSRF. Kept as a comment rather than dead code.
  await Promise.resolve();
}

async function call<T>(apiKey: string, path: string, body: unknown): Promise<T> {
  await isDeliverableUrlGuard();

  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: apiKey },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    // Transport failure: the outcome is genuinely unknown to us.
    throw new ProviderUnavailable(
      `LoopMessage is unreachable: ${(error as Error).message}`
    );
  }

  const text = await response.text();
  let payload: Record<string, unknown> = {};
  try {
    payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new ProviderUnavailable('LoopMessage returned a non-JSON response.');
  }

  if (response.ok) return payload as T;

  const message =
    String(payload['message'] ?? payload['error'] ?? '') ||
    `LoopMessage rejected the request (${response.status}).`;

  if (response.status === 401 || response.status === 403) {
    throw new AuthExpired(message);
  }

  if (response.status >= 500) {
    throw new ProviderUnavailable(message);
  }

  // The sandbox's most common refusal is a closed conversation window. That is
  // a platform rule, not a bug, and the caller must be able to tell them apart.
  if (/conversation|window|inactive|not allowed|sandbox|contact/i.test(message)) {
    throw new PlatformLimitation(message);
  }

  throw new ValidationFailed(message);
}

/** Constant-time compare of the raw Authorization header against our secret. */
function secretMatches(expected: string, received: string | null | undefined): boolean {
  if (!received) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(received, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

interface LoopMessagePayload {
  event?: string;
  webhook_id?: string;
  message_id?: string;
  contact?: string;
  text?: string;
  channel?: string;
  error?: string;
  created_at?: string | number;
}

function occurredAt(value: string | number | undefined): string {
  if (typeof value === 'number') return new Date(value * 1000).toISOString();
  if (typeof value === 'string' && value) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

export const imessageAdapter: PlatformAdapter = {
  key: 'imessage',

  capabilities: {
    publish: false,
    inbox: true,
    analytics: false,
    // Text only in this slice; advertising media would put controls in the UI
    // that cannot work.
    media: { maxItems: 0, images: false, video: false, maxBytes: 0 },
    postTypes: ['text'],
    features: {
      typing: false,
      // LoopMessage reports delivered/failed, not read.
      readReceipts: false,
      edit: false,
      delete: false,
      reactions: false,
      templates: false,
    },
    rules: {
      replyWindowHours: 24,
      requiresTemplate: false,
      // The sandbox cannot open a conversation; the contact must write first.
      canStartConversation: false,
      perMessageStatus: true,
    },
  },

  connect: {
    async start(_ctx: ConnectCtx, _req: ConnectRequest) {
      return {
        kind: 'code' as const,
        code: 'paste-api-key',
        instructions: [
          'Open dashboard.loopmessage.com → Default organization → API → Settings.',
          'Copy the organisation API key.',
          'Generate a webhook secret and use the same value in Relay and in the sandbox webhook header.',
          'Paste both into Relay. The key is encrypted and never shown again.',
        ],
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      };
    },

    async complete(_ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const apiKey = String((payload as { apiKey?: string })?.apiKey ?? '').trim();
      if (apiKey.length < 8) throw new ValidationFailed('That does not look like an API key.');

      // No identity endpoint exists, so the reference is stable but opaque.
      const reference = `lm_${crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16)}`;

      return {
        platformAccountRef: reference,
        displayName: 'LoopMessage sandbox',
        credential: { token: apiKey, accountRef: reference },
      };
    },

    async health(_account: Account, cred: Credential) {
      // There is no safe read-only call to probe. Reporting "healthy" without
      // evidence would be a lie, so this only checks that a key is present.
      const present = Boolean(cred.token);
      return {
        tokenValid: present,
        canPost: present,
        canFetch: present,
        needsReconnect: !present,
        issues: present ? ['No provider handshake exists; the first send confirms the key.'] : ['No API key stored.'],
      };
    },

    async disconnect() {
      // Nothing to revoke remotely: the sandbox is configured in the dashboard.
    },
  },

  inbox: {
    async send(
      _acct: Account,
      cred: Credential,
      conv: RawConversation,
      msg: OutboundMessage
    ): Promise<SentMessage> {
      const result = await call<{ message_id?: string }>(cred.token, SEND_PATH, {
        contact: conv.ref,
        text: msg.text,
      });

      const ref = result.message_id ? String(result.message_id) : '';
      if (!ref) {
        // Accepted with no id: we cannot reconcile this later.
        throw new ProviderUnavailable('LoopMessage accepted the request without a message id.');
      }

      // "queued" is honest: acceptance is not delivery.
      return { ref, status: 'queued' };
    },

    async listConversations() {
      return { items: [] };
    },

    async listMessages(): Promise<{ items: RawMessage[] }> {
      // LoopMessage pushes conversation state by webhook; there is no list call
      // in the sandbox surface we rely on.
      return { items: [] };
    },
  },

  webhook: {
    verify(raw: Buffer, headers: Headers, secret: string): boolean {
      // LoopMessage sends the configured value verbatim as the Authorization
      // header. The body is not signed, so the secret is the whole check.
      return secretMatches(secret, headers.get('authorization'));
    },

    parse(raw: Buffer, _headers: Headers): NormalizedEvent[] {
      let payload: LoopMessagePayload;
      try {
        payload = JSON.parse(raw.toString('utf8')) as LoopMessagePayload;
      } catch {
        return [];
      }

      const eventId = payload.webhook_id;
      const contact = payload.contact;
      const messageRef = payload.message_id;

      if (!eventId || !messageRef) return [];

      const base = {
        eventId,
        platform: 'imessage' as const,
        occurredAt: occurredAt(payload.created_at),
      };

      switch (payload.event) {
        case 'message_inbound':
          return [
            {
              ...base,
              accountRef: '',
              kind: 'message.created',
              conversation: {
                ref: contact ?? messageRef,
                participant: { handle: contact ?? messageRef },
              },
              message: {
                ref: messageRef,
                direction: 'inbound',
                text: payload.text,
                status: 'received',
              },
            },
          ];

        case 'message_delivered':
          return [
            {
              ...base,
              accountRef: '',
              kind: 'message.status_changed',
              conversation: { ref: contact ?? messageRef },
              message: { ref: messageRef, direction: 'outbound', status: 'delivered' },
            },
          ];

        case 'message_failed':
          return [
            {
              ...base,
              accountRef: '',
              kind: 'message.status_changed',
              conversation: { ref: contact ?? messageRef },
              message: {
                ref: messageRef,
                direction: 'outbound',
                status: 'failed',
                error: payload.error,
              },
            },
          ];

        default:
          // Authentic but unsupported: acknowledge without inventing an event.
          return [];
      }
    },
  },

  limits: { velocityPerHour: 60 },
};
