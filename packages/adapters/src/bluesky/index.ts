import {
  AuthExpired,
  PlatformLimitation,
  ProviderUnavailable,
  ValidationFailed,
  type Account,
  type AccountHealth,
  type AdapterCapabilities,
  type ConnectedAccount,
  type ConnectCtx,
  type ConnectRequest,
  type Credential,
  type NormalizedEvent,
  type OutboundMessage,
  type Participant,
  type PlatformAdapter,
  type PostDraft,
  type PostTarget,
  type PublishResult,
  type RawConversation,
  type RawMessage,
  type ResolvedMedia,
  type SentMessage,
  type ValidationIssue,
} from '../types';

/**
 * Bluesky over the AT Protocol.
 *
 * V1 is an app-password connection: the operator pastes a handle and an app
 * password, Relay opens a session and keeps the access/refresh JWTs sealed. The
 * account's DID is the stable identity; the handle is only a label.
 *
 * Publishing writes an `app.bsky.feed.post` record to the account repository.
 * DMs go through the chat service with the `atproto-proxy` header and are read
 * by polling — Bluesky has no private-DM webhook.
 */

const CHAT_PROXY = 'did:web:api.bsky.chat#bsky_chat';

const PUBLIC_API = process.env.BLUESKY_PUBLIC_API ?? 'https://public.api.bsky.app';
const DEFAULT_PDS = process.env.BLUESKY_DEFAULT_PDS ?? 'https://bsky.social';
const HTTP_TIMEOUT_MS = Number(process.env.BLUESKY_HTTP_TIMEOUT_MS ?? 15_000);

const POST_GRAPHEME_LIMIT = 300;
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif']);

interface Session {
  did: string;
  handle: string;
  accessJwt: string;
  refreshJwt: string;
}

interface BlobRef {
  $type: 'blob';
  ref: { $link: string };
  mimeType: string;
  size: number;
}

interface Profile {
  did: string;
  handle: string;
  displayName?: string;
}

interface ChatMember {
  did?: string;
  handle?: string;
  displayName?: string;
}

interface ChatConvo {
  id: string;
  members?: ChatMember[];
  lastMessage?: { sentAt?: string; text?: string };
}

interface ChatMessage {
  id: string;
  text?: string;
  sentAt?: string;
  sender?: { did?: string };
}

interface ChatLog {
  $type?: string;
  convoId?: string;
  conversationId?: string;
  convo?: { id?: string };
  message?: ChatMessage;
  id?: string;
  text?: string;
  sentAt?: string;
  sender?: { did?: string };
}

function safeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ValidationFailed('Bluesky returned an invalid host.');
  }

  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new ValidationFailed('The Bluesky host is not a safe HTTPS origin.');
  }

  const host = url.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.localhost') ||
    host.startsWith('[fc') ||
    host.startsWith('[fd') ||
    host.startsWith('[fe80') ||
    /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
  ) {
    throw new ValidationFailed('The Bluesky host resolved to a private address.');
  }

  return url.origin;
}

async function publicProfile(did: string): Promise<Profile | null> {
  try {
    return await xrpc<Profile>(PUBLIC_API, 'app.bsky.actor.getProfile', {
      params: new URLSearchParams({ actor: did }),
    });
  } catch {
    return null;
  }
}

async function resolveIdentity(input: string): Promise<{ did: string; handle: string }> {
  const value = input.trim().toLowerCase();
  if (!value) throw new ValidationFailed('Enter a Bluesky handle.');

  if (value.startsWith('did:')) {
    return { did: value, handle: value };
  }

  if (!/^[a-z0-9.-]+$/.test(value) || !value.includes('.')) {
    throw new ValidationFailed('Enter a valid Bluesky handle, such as name.bsky.social.');
  }

  let response: Response;
  try {
    response = await fetch(
      `${PUBLIC_API}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(value)}`,
      { redirect: 'error', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) }
    );
  } catch (error) {
    throw new ProviderUnavailable(`Bluesky is unreachable: ${(error as Error).message}`);
  }

  if (!response.ok) {
    throw new ValidationFailed('Bluesky could not resolve that handle.');
  }

  const payload = (await response.json().catch(() => null)) as { did?: string } | null;
  if (!payload?.did) {
    throw new ValidationFailed('Bluesky returned no account id for that handle.');
  }

  return { did: payload.did, handle: value };
}

async function resolvePds(did: string, handle?: string): Promise<string> {
  try {
    const documentUrl = did.startsWith('did:plc:')
      ? `https://plc.directory/${did}`
      : did.startsWith('did:web:')
        ? `https://${did.slice('did:web:'.length)}/.well-known/did.json`
        : '';

    if (documentUrl) {
      const response = await fetch(documentUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });

      if (response.ok) {
        const document = (await response.json().catch(() => null)) as
          | { service?: Array<{ id?: string; serviceEndpoint?: string }> }
          | null;
        const endpoint = document?.service?.find((service) =>
          service.id?.endsWith('#atproto_pds')
        )?.serviceEndpoint;

        if (typeof endpoint === 'string') return safeOrigin(endpoint);
      }
    }
  } catch {
    // Fall through to the configured default for Bluesky-hosted accounts.
  }

  if (process.env.BLUESKY_DEFAULT_PDS || (handle ?? '').toLowerCase().endsWith('.bsky.social')) {
    return safeOrigin(process.env.BLUESKY_DEFAULT_PDS ?? DEFAULT_PDS);
  }

  throw new ProviderUnavailable('Could not resolve the Bluesky host for this account.');
}

async function pdsFor(cred: Credential, fallbackDid?: string): Promise<string> {
  const cached = cred.extra?.pds;
  if (cached) return safeOrigin(cached);

  const did = cred.accountRef ?? fallbackDid;
  if (!did) throw new ValidationFailed('This Bluesky account has no identity stored.');
  return resolvePds(did, cred.extra?.handle);
}

async function xrpc<T>(
  pds: string,
  method: string,
  opts: {
    httpMethod?: 'GET' | 'POST';
    token?: string;
    chat?: boolean;
    params?: URLSearchParams;
    json?: unknown;
    binary?: Buffer;
    mime?: string;
  } = {}
): Promise<T> {
  const url = new URL(`/xrpc/${method}`, pds);
  if (opts.params) url.search = opts.params.toString();

  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.chat) headers['atproto-proxy'] = CHAT_PROXY;
  if (opts.json !== undefined) headers['content-type'] = 'application/json';
  if (opts.binary) headers['content-type'] = opts.mime ?? 'application/octet-stream';

  let response: Response;
  try {
    response = await fetch(url, {
      method: opts.httpMethod ?? 'GET',
      headers,
      body:
        opts.binary !== undefined
          ? new Uint8Array(opts.binary)
          : opts.json !== undefined
            ? JSON.stringify(opts.json)
            : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error) {
    throw new ProviderUnavailable(`Bluesky is unreachable: ${(error as Error).message}`);
  }

  const text = await response.text().catch(() => '');

  if (!response.ok) {
    let detail = '';
    try {
      const parsed = JSON.parse(text) as { message?: string; error?: string };
      detail = parsed.message ?? parsed.error ?? '';
    } catch {
      detail = text.slice(0, 300);
    }

    const message = detail || `Bluesky rejected the request (${response.status}).`;
    if (response.status === 401) throw new AuthExpired(message);
    if (response.status === 403) throw new PlatformLimitation(message);
    if (response.status === 429 || response.status >= 500) throw new ProviderUnavailable(message);
    throw new ValidationFailed(message);
  }

  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ProviderUnavailable('Bluesky returned a non-JSON response.');
  }
}

function failure(error: unknown): { code: string; message: string } {
  if (error instanceof AuthExpired) return { code: 'auth_expired', message: error.message };
  if (error instanceof PlatformLimitation) {
    return { code: 'platform_limitation', message: error.message };
  }
  if (error instanceof ValidationFailed) return { code: 'validation_failed', message: error.message };
  if (error instanceof ProviderUnavailable) {
    return { code: 'provider_unavailable', message: error.message };
  }
  return {
    code: 'provider_rejected',
    message: error instanceof Error ? error.message : 'Bluesky request failed.',
  };
}

function graphemeCount(text: string): number {
  try {
    return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].length;
  } catch {
    return Array.from(text).length;
  }
}

export const blueskyAdapter: PlatformAdapter = {
  key: 'bluesky',

  capabilities: {
    publish: true,
    inbox: true,
    analytics: false,
    media: {
      maxItems: MAX_IMAGES,
      images: true,
      video: false,
      maxBytes: MAX_IMAGE_BYTES,
    },
    postTypes: ['text', 'image'],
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
      canStartConversation: true,
      perMessageStatus: false,
    },
  } satisfies AdapterCapabilities,

  connect: {
    async start(_ctx: ConnectCtx, _req: ConnectRequest) {
      return {
        kind: 'code' as const,
        code: 'app-password',
        instructions: [
          'Open bsky.app → Settings → App passwords.',
          'Create an app password named Relay (enable direct-message access if you need DMs).',
          'Paste the handle and the app password here. Never use the account password.',
        ],
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      };
    },

    async complete(_ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount> {
      const input = payload as {
        handle?: string;
        appPassword?: string;
        enableMessaging?: boolean;
      };

      const handle = String(input.handle ?? '').trim();
      const appPassword = String(input.appPassword ?? '').trim();
      if (!handle || !appPassword) {
        throw new ValidationFailed('Enter the Bluesky handle and app password.');
      }

      const identity = await resolveIdentity(handle);
      const pds = await resolvePds(identity.did, identity.handle);

      let session: Session;
      try {
        session = await xrpc<Session>(pds, 'com.atproto.server.createSession', {
          httpMethod: 'POST',
          json: { identifier: identity.handle, password: appPassword },
        });
      } catch (error) {
        if (error instanceof AuthExpired) {
          throw new ValidationFailed('Bluesky rejected that handle or app password.');
        }
        throw error;
      }

      if (!session.accessJwt || !session.refreshJwt || !session.did) {
        throw new AuthExpired('Bluesky did not return a usable session.');
      }

      const profile = await publicProfile(session.did);
      const resolvedHandle = session.handle || identity.handle;

      return {
        platformAccountRef: session.did,
        displayName: profile?.displayName?.trim() || resolvedHandle,
        credential: {
          token: session.accessJwt,
          refreshToken: session.refreshJwt,
          accountRef: session.did,
          extra: {
            did: session.did,
            handle: resolvedHandle,
            pds,
            enableMessaging: input.enableMessaging ? 'true' : 'false',
          },
        },
      };
    },

    async refresh(account: Account, cred: Credential): Promise<Credential> {
      if (!cred.refreshToken) {
        throw new AuthExpired('This Bluesky session cannot be refreshed. Reconnect the account.');
      }

      const pds = await pdsFor(cred, account.platformAccountRef);
      const session = await xrpc<Session>(pds, 'com.atproto.server.refreshSession', {
        httpMethod: 'POST',
        token: cred.refreshToken,
      });

      if (!session.accessJwt) {
        throw new AuthExpired('Bluesky refused the refresh token. Reconnect the account.');
      }

      return {
        ...cred,
        token: session.accessJwt,
        refreshToken: session.refreshJwt ?? cred.refreshToken,
        accountRef: session.did ?? cred.accountRef,
        extra: {
          ...cred.extra,
          ...(session.did ? { did: session.did } : {}),
          ...(session.handle ? { handle: session.handle } : {}),
        },
      };
    },

    async health(account: Account, cred: Credential): Promise<AccountHealth> {
      try {
        const pds = await pdsFor(cred, account.platformAccountRef);
        await xrpc(pds, 'com.atproto.server.getSession', { token: cred.token });
        return {
          tokenValid: true,
          canPost: true,
          canFetch: cred.extra?.enableMessaging === 'true',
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

    async disconnect(account: Account, cred: Credential) {
      if (!cred.refreshToken) return;
      try {
        const pds = await pdsFor(cred, account.platformAccountRef);
        await xrpc(pds, 'com.atproto.server.deleteSession', {
          httpMethod: 'POST',
          token: cred.refreshToken,
        });
      } catch {
        // Remote revocation is best effort; local delete still stops Relay.
      }
    },
  },

  publish: {
    async validate(draft: PostDraft): Promise<ValidationIssue[]> {
      const issues: ValidationIssue[] = [];
      const text = draft.content ?? '';
      if (graphemeCount(text) > POST_GRAPHEME_LIMIT) {
        issues.push({
          field: 'content',
          message: `Bluesky allows ${POST_GRAPHEME_LIMIT} characters.`,
        });
      }
      return issues;
    },

    async execute(
      target: PostTarget,
      media: ResolvedMedia[],
      cred: Credential
    ): Promise<PublishResult> {
      const text = target.content?.trim() ?? '';
      const images = (media ?? [])
        .filter(
          (item) =>
            Boolean(item.bytes && item.bytes.length > 0) &&
            (item.contentType ?? '').toLowerCase().startsWith('image/')
        )
        .slice(0, MAX_IMAGES);

      if (!text && images.length === 0) {
        return {
          status: 'pending',
          error: { code: 'validation_failed', message: 'Bluesky needs text or an image.' },
        };
      }

      if (graphemeCount(text) > POST_GRAPHEME_LIMIT) {
        return {
          status: 'pending',
          error: {
            code: 'validation_failed',
            message: `Bluesky allows ${POST_GRAPHEME_LIMIT} characters.`,
          },
        };
      }

      const did = cred.accountRef ?? '';
      if (!did) {
        return {
          status: 'pending',
          error: { code: 'not_connected', message: 'Reconnect this Bluesky account.' },
        };
      }

      let pds: string;
      try {
        pds = await pdsFor(cred, did);
      } catch (error) {
        return { status: 'pending', error: failure(error) };
      }

      const embeds: Array<{ alt: string; image: BlobRef }> = [];

      for (const image of images) {
        const contentType = (image.contentType ?? '').toLowerCase();
        if (!IMAGE_TYPES.has(contentType)) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Bluesky accepts JPEG, PNG or GIF images.',
            },
          };
        }
        if (!image.bytes || image.bytes.length > MAX_IMAGE_BYTES) {
          return {
            status: 'pending',
            error: {
              code: 'platform_limitation',
              message: 'Bluesky accepts images up to 2 MB.',
            },
          };
        }

        try {
          const uploaded = await xrpc<{ blob: BlobRef }>(
            pds,
            'com.atproto.repo.uploadBlob',
            {
              httpMethod: 'POST',
              token: cred.token,
              binary: image.bytes,
              mime: contentType,
            }
          );

          if (!uploaded.blob) {
            return {
              status: 'pending',
              error: {
                code: 'provider_unavailable',
                message: 'Bluesky did not return an image blob.',
              },
            };
          }

          embeds.push({
            alt: (image.filename ?? 'Relay image').slice(0, 2000),
            image: uploaded.blob,
          });
        } catch (error) {
          return { status: 'pending', error: failure(error) };
        }
      }

      const record = {
        $type: 'app.bsky.feed.post',
        text,
        createdAt: new Date().toISOString(),
        ...(embeds.length
          ? { embed: { $type: 'app.bsky.embed.images', images: embeds } }
          : {}),
      };

      let created: { uri?: string; cid?: string };
      try {
        created = await xrpc<{ uri?: string; cid?: string }>(
          pds,
          'com.atproto.repo.createRecord',
          {
            httpMethod: 'POST',
            token: cred.token,
            json: {
              repo: did,
              collection: 'app.bsky.feed.post',
              record,
            },
          }
        );
      } catch (error) {
        return { status: 'pending', error: failure(error) };
      }

      if (!created.uri) {
        return {
          status: 'pending',
          error: {
            code: 'unknown_outcome',
            message: 'Bluesky accepted the post without a URI; verify before retrying.',
          },
        };
      }

      const rkey = created.uri.split('/').pop() ?? '';
      const handle = cred.extra?.handle ?? did;

      return {
        status: 'published',
        platformPostRef: created.uri,
        platformUrl: `https://bsky.app/profile/${encodeURIComponent(handle)}/post/${rkey}`,
      };
    },
  },

  inbox: {
    async listConversations(
      account: Account,
      cred: Credential
    ): Promise<{ items: RawConversation[]; nextCursor?: string }> {
      const pds = await pdsFor(cred, account.platformAccountRef);
      const me = cred.accountRef ?? account.platformAccountRef;

      const result = await xrpc<{ convos?: ChatConvo[]; cursor?: string }>(
        pds,
        'chat.bsky.convo.listConvos',
        {
          token: cred.token,
          chat: true,
          params: new URLSearchParams({ limit: '50' }),
        }
      );

      return {
        items: (result.convos ?? []).map((convo) => {
          const other = (convo.members ?? []).find((member) => member.did !== me);
          return {
            ref: convo.id,
            participant: {
              name: other?.displayName || other?.handle || other?.did,
              handle: other?.handle || other?.did,
              platformUserRef: other?.did,
            },
            lastMessageAt: convo.lastMessage?.sentAt,
          };
        }),
        nextCursor: result.cursor,
      };
    },

    async listMessages(
      account: Account,
      cred: Credential,
      conv: RawConversation,
      cursor?: string
    ): Promise<{ items: RawMessage[]; nextCursor?: string }> {
      const pds = await pdsFor(cred, account.platformAccountRef);
      const me = cred.accountRef ?? account.platformAccountRef;
      const params = new URLSearchParams({ convoId: conv.ref, limit: '50' });
      if (cursor) params.set('cursor', cursor);

      const result = await xrpc<{ messages?: ChatMessage[]; cursor?: string }>(
        pds,
        'chat.bsky.convo.getMessages',
        { token: cred.token, chat: true, params }
      );

      return {
        items: (result.messages ?? []).map((message) => {
          const direction = message.sender?.did === me ? 'outbound' : 'inbound';
          return {
            ref: message.id,
            conversationRef: conv.ref,
            direction,
            text: message.text,
            status: direction === 'outbound' ? 'sent' : 'received',
            sentAt: message.sentAt,
          };
        }),
        nextCursor: result.cursor,
      };
    },

    async startConversation(
      account: Account,
      cred: Credential,
      participant: Participant
    ): Promise<RawConversation> {
      const pds = await pdsFor(cred, account.platformAccountRef);
      const input = participant.platformUserRef?.startsWith('did:')
        ? participant.platformUserRef
        : participant.handle ?? participant.platformUserRef ?? '';

      if (!input) {
        throw new ValidationFailed('A Bluesky recipient DID or handle is required.');
      }

      const identity = await resolveIdentity(input);
      const params = new URLSearchParams();
      params.append('members', identity.did);

      const result = await xrpc<{ convo?: { id?: string; members?: ChatMember[] } }>(
        pds,
        'chat.bsky.convo.getConvoForMembers',
        { token: cred.token, chat: true, params }
      );

      if (!result.convo?.id) {
        throw new ProviderUnavailable('Bluesky did not return a conversation.');
      }

      const members = result.convo.members ?? [];
      if (members.length > 0 && !members.some((member) => member.did === identity.did)) {
        throw new PlatformLimitation('Bluesky did not include that recipient in the conversation.');
      }

      // A DID recipient has no label of its own; use the public profile when
      // available so Inbox names the person rather than the DID.
      const profile = await publicProfile(identity.did);

      return {
        ref: result.convo.id,
        participant: {
          name: participant.name ?? profile?.displayName ?? profile?.handle ?? identity.handle,
          handle: profile?.handle ?? identity.handle,
          platformUserRef: identity.did,
        },
      };
    },

    async sync(
      account: Account,
      cred: Credential,
      cursor?: string
    ): Promise<{ items: RawMessage[]; nextCursor?: string }> {
      const pds = await pdsFor(cred, account.platformAccountRef);
      const me = cred.accountRef ?? account.platformAccountRef;
      const params = new URLSearchParams();
      if (cursor) params.set('cursor', cursor);

      const result = await xrpc<{ logs?: ChatLog[]; cursor?: string }>(
        pds,
        'chat.bsky.convo.getLog',
        { token: cred.token, chat: true, params }
      );

      // A missing logs array means this PDS does not implement the log; the
      // worker falls back to the conversation-history poll.
      if (!Array.isArray(result.logs)) {
        throw new ValidationFailed('Bluesky returned no chat log to sync.');
      }

      const items: RawMessage[] = [];

      for (const log of result.logs) {
        const type = String(log.$type ?? '');
        if (!type.endsWith('#logCreateMessage')) continue;

        const conversationRef = String(
          log.convoId ?? log.conversationId ?? log.convo?.id ?? ''
        );
        const fallback = log.id
          ? { id: log.id, text: log.text, sentAt: log.sentAt, sender: log.sender }
          : undefined;
        const message = log.message ?? fallback;

        if (!conversationRef || !message?.id) continue;

        const direction = message.sender?.did === me ? 'outbound' : 'inbound';
        items.push({
          ref: message.id,
          conversationRef,
          direction,
          text: message.text,
          status: direction === 'outbound' ? 'sent' : 'received',
          sentAt: message.sentAt,
        });
      }

      return { items, nextCursor: result.cursor };
    },

    async send(
      account: Account,
      cred: Credential,
      conv: RawConversation,
      message: OutboundMessage
    ): Promise<SentMessage> {
      const pds = await pdsFor(cred, account.platformAccountRef);
      const result = await xrpc<{ id?: string }>(pds, 'chat.bsky.convo.sendMessage', {
        httpMethod: 'POST',
        token: cred.token,
        chat: true,
        json: { convoId: conv.ref, message: { text: message.text } },
      });

      if (!result.id) {
        throw new ProviderUnavailable('Bluesky accepted the message without an id.');
      }

      return { ref: result.id, status: 'sent' };
    },
  },

  webhook: {
    verify(): boolean {
      return false;
    },

    parse(raw: Buffer): NormalizedEvent[] {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      } catch {
        return [];
      }

      if (payload['type'] !== 'bluesky.dm') return [];

      const accountRef = String(payload['accountRef'] ?? '');
      const conversationRef = String(payload['conversationRef'] ?? '');
      const message = (payload['message'] ?? {}) as Record<string, unknown>;
      const messageRef = String(message['ref'] ?? '');

      if (!accountRef || !conversationRef || !messageRef) return [];

      const participant = (payload['participant'] ?? {}) as Record<string, string>;
      const direction = message['direction'] === 'outbound' ? 'outbound' : 'inbound';

      return [
        {
          eventId: `bluesky_${conversationRef}_${messageRef}`,
          platform: 'bluesky',
          accountRef,
          kind: 'message.created',
          occurredAt:
            typeof message['sentAt'] === 'string'
              ? message['sentAt']
              : new Date().toISOString(),
          conversation: {
            ref: conversationRef,
            participant: {
              name: participant['name'],
              handle: participant['handle'],
              platformUserRef: participant['platformUserRef'],
            },
          },
          message: {
            ref: messageRef,
            direction,
            text: typeof message['text'] === 'string' ? message['text'] : undefined,
            status: direction === 'inbound' ? 'received' : 'sent',
          },
        },
      ];
    },
  },

  limits: { velocityPerHour: 100 },
};
