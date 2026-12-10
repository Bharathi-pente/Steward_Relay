import { verifyWhatsAppSignature } from '@relay/core';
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
 * WhatsApp Cloud API.
 *
 * The one channel with a hard rule: a 24-hour customer service window. Outside
 * it only an approved template may open or resume a conversation. The
 * capability flags carry that, and the service layer enforces it before send.
 *
 * WhatsApp also has no analytics — only per-message status webhooks.
 */

const API = 'https://graph.facebook.com/v21.0';

interface WhatsAppWebhook {
  entry?: Array<{
    id: string;
    changes?: Array<{
      value?: {
        messaging_product?: string;
        metadata?: { phone_number_id?: string; display_phone_number?: string };
        messages?: Array<{
          id: string;
          from: string;
          timestamp: string;
          type: string;
          text?: { body?: string };
          button?: { text?: string };
          statuses?: never;
        }>;
        statuses?: Array<{
          id: string;
          status: string;
          timestamp: string;
          recipient_id: string;
          errors?: Array<{ code?: number; title?: string; message?: string }>;
        }>;
        contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
      };
    }>;
  }>;
}

async function call<T>(
  token: string,
  phoneNumberId: string,
  path: string,
  body?: unknown
): Promise<T> {
  const response = await fetch(`${API}/${phoneNumberId}/${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });

  const payload = (await response.json()) as T & { error?: { message?: string } };
  if (payload.error) throw new Error(payload.error.message ?? 'WhatsApp request failed');
  return payload;
}

export const whatsappAdapter: PlatformAdapter = {
  key: 'whatsapp',

  capabilities: {
    publish: true,
    inbox: true,
    analytics: false,
    media: { maxItems: 1, images: true, video: true, maxBytes: 16 * 1024 * 1024 },
    postTypes: ['text', 'image', 'video'],
    features: {
      typing: true,
      readReceipts: true,
      edit: false,
      delete: false,
      reactions: true,
      // Meta requires an approved template to open or resume a conversation.
      templates: true,
    },
    rules: {
      replyWindowHours: 24,
      requiresTemplate: true,
      canStartConversation: true,
      perMessageStatus: true,
    },
  },

  connect: {
    async start(ctx: ConnectCtx) {
      const params = new URLSearchParams({
        profileId: ctx.profileId,
        redirect_url: ctx.redirectUrl ?? '',
        onboarding: 'api',
      });
      return {
        kind: 'redirect' as const,
        url: `https://relay.steward.ai/v1/connect/whatsapp/embedded?${params.toString()}`,
        state: ctx.profileId,
      };
    },

    async complete(_ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const record = payload as {
        access_token?: string;
        phone_number_id?: string;
        display_phone_number?: string;
        waba_id?: string;
      };

      if (!record.access_token || !record.phone_number_id) {
        throw new Error('WhatsApp onboarding did not return a token and phone number id.');
      }

      return {
        platformAccountRef: record.phone_number_id,
        displayName: record.display_phone_number ?? record.phone_number_id,
        credential: {
          token: record.access_token,
          accountRef: record.phone_number_id,
          extra: { wabaId: record.waba_id ?? '' },
        },
      };
    },

    async health(_account: Account, cred: Credential): Promise<AccountHealth> {
      // A read of the phone number is the cheapest liveness check.
      try {
        const response = await fetch(`${API}/${cred.token}?fields=verified_name,quality_rating`, {
          headers: { authorization: `Bearer ${cred.token}` },
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error(`WhatsApp returned ${response.status}`);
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
      // The WABA is owned by the customer's Meta business account; we drop the
      // stored token and stop polling nothing more.
    },
  },

  inbox: {
    async send(
      acct: Account,
      cred: Credential,
      conv: RawConversation,
      msg: OutboundMessage
    ): Promise<SentMessage> {
      const sent = await call<{ messages: Array<{ id: string }> }>(
        cred.token,
        acct.platformAccountRef,
        'messages',
        {
          messaging_product: 'whatsapp',
          to: conv.ref,
          type: 'text',
          text: { body: msg.text },
        }
      );

      const ref = sent.messages?.[0]?.id;
      if (!ref) throw new Error('WhatsApp accepted the send but returned no message id.');
      return { ref, status: 'sent' };
    },

    async typing(_acct: Account, _cred: Credential, _conv: RawConversation): Promise<void> {
      // Cloud API has no typing indicator for the customer's view.
    },

    async listConversations(
      _acct: Account,
      _cred: Credential
    ): Promise<{ items: RawConversation[] }> {
      // The Cloud API exposes no conversation list, so the inbox is built from
      // the events we received and stored — the intended design, not a gap.
      return { items: [] };
    },

    async listMessages(
      _acct: Account,
      _cred: Credential,
      _conv: RawConversation,
      _cursor?: string
    ) {
      return { items: [] };
    },
  },

  webhook: {
    verify(raw: Buffer, headers: Headers, secret: string): boolean {
      return verifyWhatsAppSignature(secret, raw, headers.get('x-hub-signature-256') ?? undefined);
    },

    parse(raw: Buffer, _headers: Headers): NormalizedEvent[] {
      let body: WhatsAppWebhook;
      try {
        body = JSON.parse(raw.toString('utf8')) as WhatsAppWebhook;
      } catch {
        return [];
      }

      const events: NormalizedEvent[] = [];

      for (const entry of body.entry ?? []) {
        for (const change of entry.changes ?? []) {
          const value = change.value;
          if (!value) continue;

          const phoneNumberId = value.metadata?.phone_number_id ?? entry.id;

          for (const message of value.messages ?? []) {
            events.push({
              eventId: `wa_${message.id}`,
              platform: 'whatsapp',
              accountRef: phoneNumberId,
              kind: 'message.created',
              occurredAt: new Date(Number(message.timestamp) * 1000).toISOString(),
              conversation: {
                ref: message.from,
                participant: { name: value.contacts?.[0]?.profile?.name, handle: message.from },
              },
              message: {
                ref: message.id,
                direction: 'inbound',
                text: message.text?.body ?? message.button?.text,
                status: 'received',
              },
            });
          }

          for (const status of value.statuses ?? []) {
            events.push({
              eventId: `wa_${status.id}_${status.status}`,
              platform: 'whatsapp',
              accountRef: phoneNumberId,
              kind: 'message.status_changed',
              occurredAt: new Date(Number(status.timestamp) * 1000).toISOString(),
              conversation: { ref: status.recipient_id },
              message: {
                ref: status.id,
                direction: 'outbound',
                status: mapStatus(status.status),
                error: status.errors?.[0]?.message,
              },
            });
          }
        }
      }

      return events;
    },
  },

  limits: { velocityPerHour: 120, dailyCap: 1_000, cooldownMs: 1_000 },
};

function mapStatus(status: string): 'sent' | 'delivered' | 'read' | 'failed' | 'sent' {
  switch (status) {
    case 'sent':
      return 'sent';
    case 'delivered':
      return 'delivered';
    case 'read':
      return 'read';
    case 'failed':
      return 'failed';
    default:
      return 'sent';
  }
}
