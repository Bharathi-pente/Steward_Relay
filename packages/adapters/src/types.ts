/**
 * The core asset. Adding a channel should be a 2–5 day job, not three weeks.
 *
 * Five rules the registry enforces:
 *   1. No provider vocabulary escapes — parse() returns our events,
 *      execute() returns our result.
 *   2. Adapters are stateless; all state lives in Postgres.
 *   3. Every adapter ships recorded fixtures, so parse() is tested offline.
 *   4. Capabilities drive UI and validation, never branches.
 *   5. Errors are translated at the boundary; an adapter never sees an
 *      HTTP status code.
 */

export type PlatformKey =
  | 'telegram'
  | 'slack'
  | 'whatsapp'
  | 'imessage'
  | 'linkedin'
  | 'discord'
  | 'bluesky'
  | 'youtube'
  | 'line'
  | 'blogger'
  | 'mastodon'
  | 'facebook'
  | 'instagram'
  | 'threads';

export interface AdapterCapabilities {
  publish: boolean;
  inbox: boolean;
  analytics: boolean;
  media: { maxItems: number; images: boolean; video: boolean; maxBytes: number };
  postTypes: Array<'text' | 'image' | 'video' | 'carousel' | 'story'>;
  features: {
    typing: boolean;
    readReceipts: boolean;
    edit: boolean;
    delete: boolean;
    reactions: boolean;
    templates: boolean;
  };
  rules: {
    /** null = no window */
    replyWindowHours: number | null;
    requiresTemplate: boolean;
    canStartConversation: boolean;
    perMessageStatus: boolean;
  };
}

export type MessageStatus =
  | 'received'
  | 'queued'
  | 'accepted'
  | 'outcome_unknown'
  | 'unknown'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'played'
  | 'held'
  | 'failed'
  | 'deleted';

/**
 * What crosses the boundary upward. `raw` is deliberately absent: adapters must
 * not smuggle a provider payload past this line.
 */
export interface NormalizedEvent {
  /** Provider event id — the dedupe key. Identical on every retry. */
  eventId: string;
  platform: PlatformKey;
  accountRef: string;
  kind:
    | 'conversation.started'
    | 'message.created'
    | 'message.status_changed'
    | 'message.edited'
    | 'message.deleted'
    | 'reaction.received'
    | 'account.connected'
    | 'account.disconnected'
    | 'account.health';
  /** Provider timestamp. Sorted on; arrival order is never trusted. */
  occurredAt: string;
  conversation?: { ref: string; participant?: Participant };
  message?: {
    ref: string;
    direction: 'inbound' | 'outbound';
    text?: string;
    attachments?: Attachment[];
    status?: MessageStatus;
    error?: string;
    messageType?: string;
    replyTo?: string;
    providerStatus?: string;
    providerErrorCode?: string;
    content?: Record<string, unknown>;
  };
}

/**
 * Never throws for a per-leg failure. One platform failing must not roll back
 * another; the post status becomes derived (`partial`).
 */
export interface PublishResult {
  status: 'published' | 'scheduled' | 'pending';
  platformPostRef?: string;
  platformUrl?: string;
  error?: { code: string; message: string };
  /** Published successfully, but a secondary action (e.g. tagging) was skipped. */
  warning?: { code: string; message: string };
}

export interface Participant {
  name?: string;
  handle?: string;
  avatarUrl?: string;
  platformUserRef?: string;
}

export interface Attachment {
  kind: 'image' | 'video' | 'audio' | 'document';
  url?: string;
  storageKey?: string;
  contentType?: string;
  bytes?: number;
  providerId?: string;
  providerType?: string;
  caption?: string;
  filename?: string;
}

export interface Credential {
  /**
   * The plaintext token, resolved from the vault by the caller immediately
   * before the adapter runs. Adapters never read the vault themselves, and the
   * value never leaves this call.
   */
  token: string;
  refreshToken?: string;
  /** Provider-side account identity: bot id, team id, phone number id. */
  accountRef?: string;
  expiresAt?: string;
  extra?: Record<string, string>;
}

export interface Account {
  id: string;
  platform: PlatformKey;
  platformAccountRef: string;
  displayName?: string;
}

export interface AccountHealth {
  tokenValid: boolean;
  canPost: boolean;
  canFetch: boolean;
  needsReconnect: boolean;
  issues: string[];
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export interface RawConversation {
  ref: string;
  participant?: Participant;
  lastMessageAt?: string;
}

export interface RawMessage {
  ref: string;
  conversationRef: string;
  direction: 'inbound' | 'outbound';
  text?: string;
  status?: MessageStatus;
  sentAt?: string;
}

export interface OutboundMessage {
  text: string;
  attachments?: Attachment[];
  type?: 'text' | 'template' | 'image' | 'video' | 'audio' | 'document' | 'interactive';
  template?: { name: string; language: string; components?: unknown[] };
  media?: { id?: string; link?: string; caption?: string; filename?: string };
  interactive?: Record<string, unknown>;
  replyTo?: string;
}

export interface SentMessage {
  ref: string;
  status: MessageStatus;
}

export interface PostDraft {
  content?: string;
}

export interface PostTarget {
  postId: string;
  accountId: string;
  platform: PlatformKey;
  /**
   * The text being published. Optional so existing adapters that ignore it keep
   * compiling; a channel that posts must read it.
   */
  content?: string;
  /** Channel-specific settings, e.g. LinkedIn visibility. */
  options?: Record<string, unknown>;
  /**
   * Optional progress persistence hook supplied by the worker. Threads uses it
   * to save container/post IDs so retries can resume or reconcile safely.
   */
  onProgress?: (state: Record<string, unknown>) => Promise<void>;
}

export interface ResolvedMedia {
  url: string;
  contentType?: string;
  /**
   * The bytes, when Relay already holds them. An adapter that must upload the
   * file (LinkedIn) reads this; one that only needs a URL can ignore it.
   */
  bytes?: Buffer;
  filename?: string;
}

export interface ValidationIssue {
  field: string;
  message: string;
}

export interface ConnectCtx {
  profileId: string;
  redirectUrl?: string;
  /** Dynamic-instance connectors (Mastodon) receive their canonical origin here. */
  instanceOrigin?: string;
  /**
   * Tenant-owned OAuth client credentials, resolved by the caller from the
   * database. Adapters fall back to their own environment when this is absent.
   */
  app?: {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    scopes?: string;
    /** Facebook Login for Business configuration ID (Instagram Unified Login). */
    configId?: string;
    /** 'instagram' | 'unified' for Instagram; unused by other connectors. */
    loginMode?: string;
    /** Operator bot token (Discord). */
    botToken?: string;
  };
}

export interface ConnectRequest {
  /** Passed through from the connect flow, e.g. an oauth app id. */
  oauthAppId?: string;
  /** PKCE challenge for dynamic-instance OAuth flows. */
  codeChallenge?: string;
  codeChallengeMethod?: string;
}

export interface ConnectedAccount {
  platformAccountRef: string;
  displayName?: string;
  credential: Credential;
}

export interface SelectionOption {
  id: string;
  label: string;
}

export interface Template {
  name: string;
  language: string;
  params?: string[];
}

/**
 * Typed errors translated at the boundary. The HTTP layer maps these to codes;
 * an adapter never knows about status codes.
 */
export class PlatformLimitation extends Error {
  readonly code = 'platform_limitation';
}

export class ProviderUnavailable extends Error {
  readonly code = 'provider_unavailable';
}

export class AuthExpired extends Error {
  readonly code = 'auth_expired';
}

export class ValidationFailed extends Error {
  readonly code = 'validation_failed';
}

export interface PlatformAdapter {
  key: PlatformKey;
  capabilities: AdapterCapabilities;

  connect: {
    start(
      ctx: ConnectCtx,
      req: ConnectRequest
    ): Promise<
      | { kind: 'redirect'; url: string; state: string }
      | { kind: 'code'; code: string; instructions: string[]; expiresAt: string }
      | { kind: 'selection'; options: SelectionOption[] }
    >;
    complete(ctx: ConnectCtx, payload: unknown): Promise<ConnectedAccount>;
    refresh?(
      account: Account,
      cred: Credential,
      app?: ConnectCtx['app']
    ): Promise<Credential>;
    health(account: Account, cred: Credential): Promise<AccountHealth>;
    disconnect(account: Account, cred: Credential): Promise<void>;
    /** Optional provider-side subscription step (e.g. WhatsApp WABA). */
    subscribe?(
      account: Account,
      cred: Credential
    ): Promise<{ subscribed: boolean }>;
  };

  publish?: {
    validate(draft: PostDraft, target: PostTarget): Promise<ValidationIssue[]>;
    execute(
      target: PostTarget,
      media: ResolvedMedia[],
      cred: Credential
    ): Promise<PublishResult>;
    /**
     * Asynchronous provider state after upload acceptance, e.g. YouTube
     * processing. Optional because most publishers are synchronous.
     */
    status?(
      acct: Account,
      cred: Credential,
      providerPostRef: string
    ): Promise<{
      uploadStatus?: string;
      processingStatus?: string;
      privacyStatus?: string;
    }>;
  };

  inbox?: {
    listConversations(
      acct: Account,
      cred: Credential,
      cursor?: string
    ): Promise<Page<RawConversation>>;
    listMessages(
      acct: Account,
      cred: Credential,
      conv: RawConversation,
      cursor?: string
    ): Promise<Page<RawMessage>>;
    /** Resolve a Messenger PSID / Instagram IGSID to a display profile. */
    lookupParticipant?(
      acct: Account,
      cred: Credential,
      participantRef: string
    ): Promise<Participant | null>;
    /**
     * Incremental provider log, when the platform exposes one. The cursor is
     * opaque and only advanced after the items are durably ingested.
     */
    sync?(
      acct: Account,
      cred: Credential,
      cursor?: string
    ): Promise<{ items: RawMessage[]; nextCursor?: string }>;
    send(
      acct: Account,
      cred: Credential,
      conv: RawConversation,
      msg: OutboundMessage,
      idemKey: string
    ): Promise<SentMessage>;
    typing?(acct: Account, cred: Credential, conv: RawConversation): Promise<void>;
    markRead?(acct: Account, cred: Credential, conv: RawConversation): Promise<number>;
    startConversation?(
      acct: Account,
      cred: Credential,
      participant: Participant,
      template?: Template
    ): Promise<RawConversation>;
    listTemplates?(
      acct: Account,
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
    }>;
  };

  webhook: {
    verify(raw: Buffer, headers: Headers, secret: string): boolean | 'challenge';
    parse(raw: Buffer, headers: Headers): NormalizedEvent[];
  };

  limits: { velocityPerHour: number; dailyCap?: number; cooldownMs?: number };
}
