import { config, verifyWhatsAppSignature } from '@relay/core';
import {
  AuthExpired,
  PlatformLimitation,
  ProviderUnavailable,
  ValidationFailed,
  type Account,
  type AccountHealth,
  type Attachment,
  type ConnectedAccount,
  type ConnectCtx,
  type Credential,
  type MessageStatus,
  type NormalizedEvent,
  type OutboundMessage,
  type Page,
  type PlatformAdapter,
  type RawConversation,
  type RawMessage,
  type SentMessage,
} from '../types';

/**
 * WhatsApp Business Cloud API.
 *
 * Live-only connector: all provider calls use the pinned Graph version and fail
 * closed on missing config. Unit tests stub HTTP; there is no mock runtime.
 * The 24-hour customer service window is enforced by Relay before dispatch and
 * rechecked by the worker.
 */

const GRAPH_HOST = 'https://graph.facebook.com';
const VERSION = (() => {
  const value = config.WHATSAPP_GRAPH_API_VERSION ?? 'v27.0';
  if (!/^v\d+\.\d+$/.test(value)) {
    throw new Error('WHATSAPP_GRAPH_API_VERSION must look like v27.0');
  }
  return value;
})();
const API = `${GRAPH_HOST}/${VERSION}`;
const HTTP_TIMEOUT_MS = 15_000;
const MAX_TEXT = 4096;
const MAX_LISTED_PAGES = 10;

interface MetaErrorBody {
  error?: {
    message?: string;
    title?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    fbtrace_id?: string;
  };
}

interface Paged<T> {
  data?: T[];
  paging?: { cursors?: { after?: string }; next?: string };
}

interface WhatsAppPhone {
  id: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
}

interface WhatsAppTemplate {
  id?: string;
  name: string;
  language: string;
  category?: string;
  status: string;
  components?: unknown[];
}

interface WhatsAppWebhook {
  object?: string;
  entry?: Array<{
    id: string;
    changes?: Array<{
      field?: string;
      value?: {
        messaging_product?: string;
        metadata?: { phone_number_id?: string; display_phone_number?: string };
        contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
        messages?: Array<Record<string, unknown>>;
        statuses?: Array<{
          id?: string;
          status?: string;
          timestamp?: string;
          recipient_id?: string;
          errors?: Array<{ code?: number; title?: string; message?: string }>;
        }>;
      };
    }>;
  }>;
}

function assertId(value: string, label: string): string {
  const trimmed = value.trim();
  if (!/^\d{5,32}$/.test(trimmed)) {
    throw new ValidationFailed(`${label} must be a numeric Meta identifier.`);
  }
  return trimmed;
}

function sanitizeMetaError(error: NonNullable<MetaErrorBody['error']>): string {
  const parts = [error.title, error.message, error.code ? `code ${error.code}` : '']
    .filter(Boolean)
    .join(' — ');
  return parts.slice(0, 300) || 'Meta rejected the request.';
}

async function graph<T>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  query?: Record<string, string | undefined>
): Promise<T> {
  if (!token) throw new AuthExpired('WhatsApp access token is missing. Reconnect the account.');

  const url = new URL(`${API}/${path.replace(/^\//, '')}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== '') url.searchParams.set(key, value);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    throw new ProviderUnavailable(
      `WhatsApp is unreachable: ${cause?.code ?? cause?.message ?? (error as Error).message}`
    );
  }

  const payload = (await response.json().catch(() => ({}))) as T & MetaErrorBody;
  const metaError = payload.error;
  if (!response.ok || metaError) {
    if (response.status === 401 || metaError?.code === 190) {
      throw new AuthExpired('WhatsApp rejected the access token. Reconnect the account.');
    }
    const message = metaError ? sanitizeMetaError(metaError) : `Meta returned HTTP ${response.status}.`;
    if (response.status === 429 || [130429, 80007, 80006].includes(metaError?.code ?? 0)) {
      throw new ProviderUnavailable(`WhatsApp rate limit reached: ${message}`);
    }
    if (response.status === 403 || [10, 200, 299].includes(metaError?.code ?? 0)) {
      throw new PlatformLimitation(`Meta permission or asset access denied: ${message}`);
    }
    if (response.status >= 500) {
      throw new ProviderUnavailable(`WhatsApp returned HTTP ${response.status}: ${message}`);
    }
    throw new ValidationFailed(message);
  }

  return payload as T;
}

async function paged<T>(
  token: string,
  path: string,
  query: Record<string, string>
): Promise<T[]> {
  const out: T[] = [];
  let after: string | undefined;

  for (let page = 0; page < MAX_LISTED_PAGES; page += 1) {
    const result = await graph<Paged<T>>(token, 'GET', path, undefined, { ...query, after });
    out.push(...(result.data ?? []));
    const nextAfter = result.paging?.cursors?.after;
    // Follow only Meta cursor values on the same fixed path; never an arbitrary URL.
    if (!result.paging?.next || !nextAfter || nextAfter === after) break;
    after = nextAfter;
  }

  return out;
}

function mediaAttachment(type: string, payload: unknown): Attachment | null {
  if (!['image', 'video', 'audio', 'document'].includes(type)) return null;
  const media = (payload ?? {}) as { id?: string; caption?: string; filename?: string; mime_type?: string };
  return {
    kind: type as Attachment['kind'],
    providerId: media.id,
    providerType: type,
    caption: media.caption,
    filename: media.filename,
    contentType: media.mime_type,
  };
}

function mapStatus(status: string): MessageStatus {
  if (status === 'sent') return 'sent';
  if (status === 'delivered') return 'delivered';
  if (status === 'read') return 'read';
  if (status === 'failed') return 'failed';
  return 'unknown';
}

export const whatsappAdapter: PlatformAdapter = {
  key: 'whatsapp',

  capabilities: {
    // Cloud API is messaging only; it must not appear as a social publish target.
    publish: false,
    inbox: true,
    analytics: false,
    media: { maxItems: 1, images: true, video: true, maxBytes: 100 * 1024 * 1024 },
    postTypes: ['text', 'image', 'video'],
    features: {
      typing: false,
      readReceipts: true,
      edit: false,
      delete: false,
      reactions: false,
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
    async start(_ctx: ConnectCtx) {
      return {
        kind: 'code' as const,
        code: 'paste-meta-credentials',
        instructions: [
          'Open Meta Developers → your WhatsApp Business app → WhatsApp → API Setup.',
          'Copy the WABA ID, Phone Number ID and a valid access token (system-user token for production).',
          'Paste them below; Relay validates the WABA and phone number against Graph before saving.',
          'After connecting, configure the callback URL in Meta and subscribe the app to the WABA.',
        ],
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      };
    },

    async complete(_ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const input = payload as {
        label?: string;
        wabaId?: string;
        phoneNumberId?: string;
        accessToken?: string;
        businessPortfolioId?: string;
      };
      const wabaId = String(input.wabaId ?? '').trim();
      const phoneNumberId = String(input.phoneNumberId ?? '').trim();
      const accessToken = String(input.accessToken ?? '').trim();
      if (!wabaId) throw new ValidationFailed('Enter the WhatsApp Business Account (WABA) ID.');
      if (!phoneNumberId) throw new ValidationFailed('Enter the Phone Number ID.');
      if (!accessToken) throw new ValidationFailed('Enter the Meta access token.');
      const validWaba = assertId(wabaId, 'WABA ID');
      const validPhone = assertId(phoneNumberId, 'Phone Number ID');

      const phones = await paged<WhatsAppPhone>(accessToken, `${validWaba}/phone_numbers`, {
        fields: 'id,display_phone_number,verified_name',
        limit: '100',
      });
      const listed = phones.find((phone) => String(phone.id) === validPhone);
      if (!listed) {
        throw new ValidationFailed(
          'That Phone Number ID was not found under the supplied WABA. Check both IDs and token asset access.'
        );
      }

      const phone = await graph<WhatsAppPhone>(
        accessToken,
        'GET',
        encodeURIComponent(validPhone),
        undefined,
        { fields: 'id,display_phone_number,verified_name' }
      );
      const label = String(input.label ?? '').trim();
      const displayName = label || phone.verified_name || phone.display_phone_number || validPhone;

      return {
        platformAccountRef: validPhone,
        displayName,
        credential: {
          token: accessToken,
          accountRef: validPhone,
          extra: {
            wabaId: validWaba,
            phoneNumberId: validPhone,
            appId: config.WHATSAPP_APP_ID ?? '',
            displayPhone: phone.display_phone_number ?? '',
            verifiedName: phone.verified_name ?? '',
            label: displayName,
            businessPortfolioId: String(input.businessPortfolioId ?? ''),
          },
        },
      };
    },

    async health(_account: Account, cred: Credential): Promise<AccountHealth> {
      try {
        const phoneId = String(cred.extra?.phoneNumberId ?? cred.accountRef ?? '');
        if (!phoneId) throw new ValidationFailed('No phone number id stored.');
        await graph<WhatsAppPhone>(cred.token, 'GET', encodeURIComponent(phoneId), undefined, {
          fields: 'id,display_phone_number,verified_name',
        });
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
      // Never revoke shared WABA assets automatically; local credential is deleted.
    },

    async subscribe(_account: Account, cred: Credential): Promise<{ subscribed: boolean }> {
      const wabaId = String(cred.extra?.wabaId ?? '');
      if (!wabaId) throw new ValidationFailed('No WABA ID stored for this account.');
      const result = await graph<{ success?: boolean }>(
        cred.token,
        'POST',
        `${encodeURIComponent(wabaId)}/subscribed_apps`
      );
      if (result.success === false) {
        throw new ProviderUnavailable('Meta did not confirm the WABA subscription.');
      }
      return { subscribed: true };
    },
  },

  inbox: {
    async send(
      acct: Account,
      cred: Credential,
      conv: RawConversation,
      msg: OutboundMessage,
      _idemKey: string
    ): Promise<SentMessage> {
      const phoneNumberId = String(cred.extra?.phoneNumberId ?? acct.platformAccountRef);
      const to = String(conv.ref ?? '').trim();
      if (!to) throw new ValidationFailed('This WhatsApp conversation has no recipient.');

      const type = msg.type ?? (msg.template ? 'template' : 'text');
      let payload: Record<string, unknown> = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
      };

      if (msg.replyTo) {
        payload.context = { message_id: msg.replyTo };
      }

      if (type === 'text') {
        const text = msg.text.trim();
        if (!text || text.length > MAX_TEXT) {
          throw new ValidationFailed(`WhatsApp text must be 1–${MAX_TEXT} characters.`);
        }
        payload = { ...payload, type: 'text', text: { body: text, preview_url: false } };
      } else if (type === 'template') {
        if (!msg.template?.name || !msg.template?.language) {
          throw new ValidationFailed('A WhatsApp template needs a name and language.');
        }
        payload = {
          ...payload,
          type: 'template',
          template: {
            name: msg.template.name,
            language: { code: msg.template.language },
            ...(msg.template.components?.length ? { components: msg.template.components } : {}),
          },
        };
      } else if (type === 'image' || type === 'video' || type === 'audio' || type === 'document') {
        const media = msg.media;
        if (!media?.id && !media?.link) {
          throw new ValidationFailed('WhatsApp media needs a Meta media ID or HTTPS link.');
        }
        if (media.link && !/^https:\/\//i.test(media.link)) {
          throw new ValidationFailed('WhatsApp media links must use HTTPS.');
        }
        payload = {
          ...payload,
          type,
          [type]: {
            ...(media.id ? { id: media.id } : { link: media.link }),
            ...(type !== 'audio' && media.caption ? { caption: media.caption } : {}),
            ...(type === 'document' && media.filename ? { filename: media.filename } : {}),
          },
        };
      } else if (type === 'interactive') {
        if (!msg.interactive || typeof msg.interactive !== 'object') {
          throw new ValidationFailed('Interactive WhatsApp messages need an interactive payload.');
        }
        payload = { ...payload, type: 'interactive', interactive: msg.interactive };
      } else {
        throw new ValidationFailed(`Unsupported WhatsApp message type: ${String(type)}.`);
      }

      const sent = await graph<{ messages?: Array<{ id?: string }> }>(
        cred.token,
        'POST',
        `${encodeURIComponent(phoneNumberId)}/messages`,
        payload
      );
      const ref = sent.messages?.[0]?.id;
      if (!ref) {
        throw new ProviderUnavailable(
          'WhatsApp accepted the request but returned no message id; outcome is unknown.'
        );
      }
      return { ref, status: 'sent' };
    },

    async listConversations(): Promise<Page<RawConversation>> {
      return { items: [] };
    },

    async listMessages(): Promise<Page<RawMessage>> {
      return { items: [] };
    },

    async listTemplates(
      _acct: Account,
      cred: Credential
    ): Promise<{
      items: Array<{
        providerTemplateId?: string;
        name: string;
        language: string;
        category?: string;
        status: string;
        components?: unknown[];
      }>;
    }> {
      const wabaId = String(cred.extra?.wabaId ?? '');
      if (!wabaId) throw new ValidationFailed('No WABA ID stored for this account.');
      const templates = await paged<WhatsAppTemplate>(
        cred.token,
        `${encodeURIComponent(wabaId)}/message_templates`,
        { fields: 'id,name,language,category,status,components', limit: '100' }
      );
      return {
        items: templates.map((template) => ({
          providerTemplateId: template.id,
          name: template.name,
          language: template.language,
          category: template.category,
          status: template.status,
          components: template.components ?? [],
        })),
      };
    },
  },

  webhook: {
    verify(raw: Buffer, headers: Headers, secret: string): boolean {
      return verifyWhatsAppSignature(
        secret,
        raw,
        headers.get('x-hub-signature-256') ?? undefined
      );
    },

    parse(raw: Buffer, _headers: Headers): NormalizedEvent[] {
      let body: WhatsAppWebhook;
      try {
        body = JSON.parse(raw.toString('utf8')) as WhatsAppWebhook;
      } catch {
        return [];
      }
      if (!body || typeof body !== 'object' || !Array.isArray(body.entry)) return [];

      const events: NormalizedEvent[] = [];

      for (const entry of body.entry) {
        for (const change of entry.changes ?? []) {
          const value = change.value;
          if (!value) continue;
          const phoneNumberId = String(value.metadata?.phone_number_id ?? entry.id ?? '');
          if (!phoneNumberId) continue;

          const contacts = new Map<string, string>();
          for (const contact of value.contacts ?? []) {
            if (contact.wa_id && contact.profile?.name) {
              contacts.set(contact.wa_id, contact.profile.name);
            }
          }

          for (const message of value.messages ?? []) {
            const id = typeof message['id'] === 'string' ? message['id'] : '';
            const from = typeof message['from'] === 'string' ? message['from'] : '';
            if (!id || !from) continue;
            const type = typeof message['type'] === 'string' ? message['type'] : 'unknown';
            const timestamp = Number(message['timestamp']);
            const occurredAt = new Date(
              Number.isFinite(timestamp) && timestamp > 0 ? timestamp * 1000 : Date.now()
            ).toISOString();

            let text: string | undefined;
            const attachments: Attachment[] = [];
            const content: Record<string, unknown> = { type };

            if (type === 'text') {
              const payload = (message['text'] ?? {}) as { body?: string };
              text = payload.body;
              content.text = text;
            } else if (type === 'button') {
              const payload = (message['button'] ?? {}) as { text?: string };
              text = payload.text;
              content.text = text;
            } else if (type === 'interactive') {
              const interactive = (message['interactive'] ?? {}) as Record<string, unknown>;
              const reply =
                (interactive['button_reply'] as { title?: string; id?: string } | undefined) ??
                (interactive['list_reply'] as { title?: string; id?: string } | undefined);
              text = reply?.title ?? (typeof interactive['body'] === 'object' ? (interactive['body'] as { text?: string }).text : undefined);
              content.interactive = interactive;
            } else if (type === 'location') {
              const location = (message['location'] ?? {}) as Record<string, unknown>;
              text = typeof location['name'] === 'string' ? location['name'] : '[location]';
              content.location = location;
            } else {
              const media = mediaAttachment(type, message[type]);
              if (media) attachments.push(media);
              const caption = (message[type] as { caption?: string } | undefined)?.caption;
              text = caption;
              if (media) content.media = media;
              else content.payload = message[type];
            }

            const replyTo =
              typeof (message['context'] as { id?: unknown } | undefined)?.id === 'string'
                ? String((message['context'] as { id: string }).id)
                : undefined;

            events.push({
              eventId: `wa_${id}`,
              platform: 'whatsapp',
              accountRef: phoneNumberId,
              kind: 'message.created',
              occurredAt,
              conversation: {
                ref: from,
                participant: {
                  name: contacts.get(from),
                  handle: from,
                  platformUserRef: from,
                },
              },
              message: {
                ref: id,
                direction: 'inbound',
                text,
                attachments,
                status: 'received',
                messageType: type,
                replyTo,
                content,
              },
            });
          }

          for (const status of value.statuses ?? []) {
            const id = typeof status.id === 'string' ? status.id : '';
            const providerStatus = typeof status.status === 'string' ? status.status : '';
            if (!id || !providerStatus) continue;
            const timestamp = Number(status.timestamp);
            const occurredAt = new Date(
              Number.isFinite(timestamp) && timestamp > 0 ? timestamp * 1000 : Date.now()
            ).toISOString();
            const firstError = status.errors?.[0];
            const errorText = firstError?.message ?? firstError?.title;

            events.push({
              eventId: `wa_${id}_${providerStatus}_${status.timestamp ?? ''}`,
              platform: 'whatsapp',
              accountRef: phoneNumberId,
              kind: 'message.status_changed',
              occurredAt,
              conversation: status.recipient_id ? { ref: status.recipient_id } : undefined,
              message: {
                ref: id,
                direction: 'outbound',
                status: mapStatus(providerStatus),
                error: errorText,
                providerStatus,
                providerErrorCode: firstError?.code !== undefined ? String(firstError.code) : undefined,
                content: firstError ? { error: firstError } : undefined,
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
