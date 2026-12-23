import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, row, rows } from '../db/client';
import { buildEvent, fanOut } from './outbound';
import type { Scope } from './scope';
import { assertProfile } from './scope';
import { NotFoundError } from './profiles';

/**
 * Inbox reads and writes.
 *
 * Webhooks write here; the API is only send and backfill. Everything is
 * account-scoped, and every write is an upsert so a re-run is safe.
 */

export interface Conversation {
  id: string;
  accountId: string;
  profileId: string;
  platform: string;
  /** The provider's thread/channel id — what a reply must be sent to. */
  platformThreadRef: string;
  participant: Record<string, unknown>;
  status: string;
  lastMessageAt: string;
  lastMessagePreview: string | null;
  unreadCount: number;
  /** Latest inbound customer message timestamp (used for WhatsApp's 24h window). */
  lastCustomerMessageAt?: string | null;
}

export interface Message {
  id: string;
  conversationId: string;
  direction: 'inbound' | 'outbound';
  status: string;
  body: string | null;
  attachments: unknown[];
  senderName: string | null;
  platformMessageRef: string | null;
  errorMessage: string | null;
  sentAt: string;
  messageType?: string | null;
  content?: Record<string, unknown> | null;
  replyToProviderId?: string | null;
}

interface ConversationRow {
  id: string;
  account_id: string;
  profile_id: string;
  platform: string;
  platform_thread_ref: string;
  participant: Record<string, unknown>;
  status: string;
  last_message_at: string;
  last_message_preview: string | null;
  unread_count: number;
  last_customer_message_at?: string | null;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  direction: string;
  status: string;
  body: string | null;
  attachments: unknown[];
  sender_name: string | null;
  platform_message_ref: string | null;
  error_message: string | null;
  sent_at: string;
  message_type?: string | null;
  content?: Record<string, unknown> | null;
  reply_to_provider_id?: string | null;
}

function toConversation(r: ConversationRow): Conversation {
  return {
    id: r.id,
    accountId: r.account_id,
    profileId: r.profile_id,
    platform: r.platform,
    platformThreadRef: r.platform_thread_ref,
    participant: r.participant ?? {},
    status: r.status,
    lastMessageAt: r.last_message_at,
    lastMessagePreview: r.last_message_preview,
    unreadCount: r.unread_count,
    lastCustomerMessageAt: r.last_customer_message_at ?? null,
  };
}

function toMessage(r: MessageRow): Message {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    direction: r.direction === 'outbound' ? 'outbound' : 'inbound',
    status: r.status,
    body: r.body,
    attachments: r.attachments ?? [],
    senderName: r.sender_name,
    platformMessageRef: r.platform_message_ref,
    errorMessage: r.error_message,
    sentAt: r.sent_at,
    messageType: r.message_type ?? null,
    content: r.content ?? null,
    replyToProviderId: r.reply_to_provider_id ?? null,
  };
}

export function bodyHash(body: string | null | undefined): Buffer | null {
  if (!body) return null;
  return crypto.createHash('sha256').update(body.trim()).digest();
}

/**
 * The single upsert both push and pull converge on. Two code paths writing the
 * same table is how guarantees rot.
 *
 * Unread is deliberately NOT incremented here: a retried event would bump it
 * again for a message that already exists. The caller increments only when the
 * message insert reports that it was genuinely new.
 */
export async function upsertConversation(input: {
  accountId: string;
  profileId: string;
  tenantId: string;
  platform: string;
  platformThreadRef: string;
  participant?: Record<string, unknown>;
  status?: string;
  lastMessageAt?: string;
  lastMessagePreview?: string | null;
  lastCustomerMessageAt?: string | null;
}): Promise<string> {
  const lastCustomer = input.lastCustomerMessageAt ?? null;
  const result = await db.execute(sql`
    INSERT INTO conversations
      (account_id, profile_id, tenant_id, platform_thread_ref, participant, status,
       last_message_at, last_message_preview, unread_count, last_customer_message_at)
    VALUES (${input.accountId}, ${input.profileId}, ${input.tenantId}, ${input.platformThreadRef},
            ${JSON.stringify(input.participant ?? {})}::jsonb,
            ${input.status ?? 'active'},
            ${input.lastMessageAt ?? new Date().toISOString()},
            ${input.lastMessagePreview ?? null},
            0,
            ${lastCustomer})
    ON CONFLICT (account_id, platform_thread_ref) DO UPDATE SET
      participant = CASE
        WHEN conversations.participant = '{}'::jsonb THEN EXCLUDED.participant
        WHEN (conversations.participant->>'name' IS NULL OR conversations.participant->>'name' = '')
             AND (EXCLUDED.participant->>'name' IS NOT NULL AND EXCLUDED.participant->>'name' <> '')
          THEN EXCLUDED.participant || conversations.participant
        WHEN (conversations.participant->>'handle' IS NULL OR conversations.participant->>'handle' = '')
             AND (EXCLUDED.participant->>'handle' IS NOT NULL AND EXCLUDED.participant->>'handle' <> '')
          THEN EXCLUDED.participant || conversations.participant
        ELSE conversations.participant
      END,
      status = EXCLUDED.status,
      last_message_at = GREATEST(conversations.last_message_at, EXCLUDED.last_message_at),
      last_message_preview = COALESCE(EXCLUDED.last_message_preview, conversations.last_message_preview),
      last_customer_message_at = CASE
        WHEN ${lastCustomer}::timestamptz IS NULL THEN conversations.last_customer_message_at
        WHEN conversations.last_customer_message_at IS NULL THEN ${lastCustomer}::timestamptz
        ELSE GREATEST(conversations.last_customer_message_at, ${lastCustomer}::timestamptz)
      END,
      updated_at = now()
    RETURNING id
  `);

  return row<{ id: string }>(result).id;
}

/**
 * Keyed on the provider message id so a lifecycle event updates in place rather
 * than inserting a second row.
 */
export async function upsertMessage(input: {
  conversationId: string;
  accountId: string;
  profileId: string;
  tenantId: string;
  platformMessageRef: string;
  direction: 'inbound' | 'outbound';
  status: string;
  body?: string | null;
  attachments?: unknown[];
  senderRef?: string | null;
  senderName?: string | null;
  sentAt?: string;
  messageType?: string | null;
  content?: Record<string, unknown> | null;
  replyToProviderId?: string | null;
  providerCreatedAt?: string | null;
}): Promise<{ id: string; inserted: boolean }> {
  const contentJson = input.content ? JSON.stringify(input.content) : null;
  const result = await db.execute(sql`
    INSERT INTO messages
      (conversation_id, account_id, profile_id, tenant_id, platform_message_ref,
       direction, status, body, body_hash, attachments, sender_ref, sender_name, sent_at,
       message_type, content, reply_to_provider_id, provider_created_at)
    VALUES (${input.conversationId}, ${input.accountId}, ${input.profileId}, ${input.tenantId},
            ${input.platformMessageRef}, ${input.direction}, ${input.status},
            ${input.body ?? null}, ${bodyHash(input.body)}, 
            ${JSON.stringify(input.attachments ?? [])}::jsonb,
            ${input.senderRef ?? null}, ${input.senderName ?? null},
            ${input.sentAt ?? new Date().toISOString()},
            ${input.messageType ?? null}, ${contentJson}::jsonb,
            ${input.replyToProviderId ?? null}, ${input.providerCreatedAt ?? null})
    ON CONFLICT (account_id, platform_message_ref)
      -- The unique index is partial, so its predicate must be repeated here or
      -- Postgres cannot infer which index the conflict target refers to.
      WHERE platform_message_ref IS NOT NULL
    DO UPDATE SET
      status = EXCLUDED.status,
      body = COALESCE(EXCLUDED.body, messages.body),
      body_hash = COALESCE(EXCLUDED.body_hash, messages.body_hash),
      attachments = CASE WHEN EXCLUDED.attachments = '[]'::jsonb
                         THEN messages.attachments ELSE EXCLUDED.attachments END,
      message_type = COALESCE(EXCLUDED.message_type, messages.message_type),
      content = COALESCE(EXCLUDED.content, messages.content),
      reply_to_provider_id = COALESCE(EXCLUDED.reply_to_provider_id, messages.reply_to_provider_id),
      provider_created_at = COALESCE(EXCLUDED.provider_created_at, messages.provider_created_at),
      error_message = NULL,
      updated_at = now()
    RETURNING id, (xmax = 0) AS inserted
  `);

  const saved = row<{ id: string; inserted: boolean }>(result);
  return { id: saved.id, inserted: Boolean(saved.inserted) };
}

export async function updateMessageStatus(
  accountId: string,
  platformMessageRef: string,
  status: string,
  error?: string | null
): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE messages
    SET status = ${status},
        error_message = ${error ?? null},
        delivered_at = CASE WHEN ${status} = 'delivered' THEN now() ELSE delivered_at END,
        read_at = CASE WHEN ${status} = 'read' THEN now() ELSE read_at END,
        updated_at = now()
    WHERE account_id = ${accountId} AND platform_message_ref = ${platformMessageRef}
  `);
  return rows<unknown>(result).length > 0;
}

export async function updateMessageText(
  accountId: string,
  platformMessageRef: string,
  body: string
): Promise<void> {
  await db.execute(sql`
    UPDATE messages
    SET body = ${body}, body_hash = ${bodyHash(body)}, updated_at = now()
    WHERE account_id = ${accountId} AND platform_message_ref = ${platformMessageRef}
  `);
}

/**
 * The outbound placeholder. It carries no provider id until the send event
 * arrives, at which point the reconciliation below absorbs it.
 */
export async function insertOutboundPlaceholder(input: {
  conversationId: string;
  accountId: string;
  profileId: string;
  tenantId: string;
  body: string;
  idempotencyKey: string;
}): Promise<string> {
  const result = await db.execute(sql`
    INSERT INTO messages
      (conversation_id, account_id, profile_id, tenant_id, direction, status,
       body, body_hash, idempotency_key, sent_at)
    VALUES (${input.conversationId}, ${input.accountId}, ${input.profileId}, ${input.tenantId},
            'outbound', 'queued', ${input.body}, ${bodyHash(input.body)},
            ${input.idempotencyKey}, now())
    RETURNING id
  `);
  return row<{ id: string }>(result).id;
}

/**
 * The provider's send event lands with a real ref. If a placeholder exists for
 * the same conversation and body, absorb it instead of creating a second row.
 */
export async function reconcilePlaceholder(input: {
  accountId: string;
  platformMessageRef: string;
  conversationId: string;
}): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE messages
    SET platform_message_ref = ${input.platformMessageRef}, status = 'sent', updated_at = now()
    FROM (
      SELECT id FROM messages
      WHERE account_id = ${input.accountId}
        AND conversation_id = ${input.conversationId}
        AND direction = 'outbound'
        AND platform_message_ref IS NULL
        AND status = 'queued'
      ORDER BY sent_at DESC
      LIMIT 1
    ) AS placeholder
    WHERE messages.id = placeholder.id
    RETURNING messages.id
  `);
  return rows<unknown>(result).length > 0;
}

/**
 * Settle a placeholder with the outcome we actually observed.
 *
 * The send path knows the row id, so it must settle that exact row — updating
 * by provider ref cannot work, because a placeholder has no ref until the send
 * succeeds. Leaving it at `queued` after a failure is worse than useless: it
 * tells the operator the message is on its way when it never left.
 */
export async function settleOutbound(input: {
  id: string;
  status: 'sent' | 'failed';
  platformMessageRef?: string | null;
  error?: string | null;
}): Promise<void> {
  await db.execute(sql`
    UPDATE messages
    SET status = ${input.status},
        platform_message_ref = COALESCE(${input.platformMessageRef ?? null}, platform_message_ref),
        error_message = ${input.error ?? null},
        updated_at = now()
    WHERE id = ${input.id}
  `);
}

/**
 * Tell the tenant's endpoints what happened to an outbound message.
 *
 * Emitted from the send paths rather than the worker because the outcome is
 * known synchronously — the caller has just been told `sent` or `failed`, and
 * the event must agree with that answer.
 */
export async function emitOutboundEvent(input: {
  tenantId: string;
  profileId: string;
  accountId: string;
  conversationId: string;
  platform: string;
  messageId: string;
  ref: string | null;
  text: string;
  status: 'sent' | 'failed';
  error?: string | null;
}): Promise<void> {
  const profile = rows<{ external_id: string }>(
    await db.execute(sql`
      SELECT external_id FROM profiles WHERE id = ${input.profileId} LIMIT 1
    `)
  )[0];

  await fanOut(
    buildEvent({
      type: input.status === 'sent' ? 'message.sent' : 'message.failed',
      tenant: { profileId: input.profileId, externalId: profile?.external_id ?? '' },
      channel: { platform: input.platform, accountId: input.accountId },
      thread: { id: input.conversationId, platform: input.platform },
      message: {
        id: input.messageId,
        ref: input.ref,
        direction: 'outbound',
        text: input.text,
        status: input.status,
        error: input.error ?? null,
      },
    }),
    input.tenantId
  ).catch((error: unknown) => {
    console.error(`[inbox] fan-out failed: ${(error as Error).message}`);
  });
}

/**
 * Whether a conversation can actually be delivered to.
 *
 * `enabled` on a destination is a pause switch, and a pause that only governs
 * one of several send paths is worse than no pause: the operator believes a
 * chat is muted while an API caller happily keeps delivering to it.
 *
 * The link needs no new column: a conversation's account is the bot, and its
 * `platform_thread_ref` is the chat id that the destination row is keyed on.
 */
export type DeliveryState = 'active' | 'paused' | 'unmanaged';

export async function conversationDeliveryState(
  scope: Scope,
  conversationId: string
): Promise<DeliveryState> {
  const telegram = rows<{ enabled: boolean }>(
    await db.execute(sql`
      SELECT d.enabled
      FROM conversations c
      JOIN accounts a ON a.id = c.account_id
      JOIN telegram_connections tc
        ON tc.bot_id = a.platform_account_ref AND tc.tenant_id = c.tenant_id
      JOIN telegram_destinations d
        ON d.connection_id = tc.id
       AND d.tenant_id = c.tenant_id
       AND d.chat_id = c.platform_thread_ref
      WHERE c.id = ${conversationId}
        AND c.tenant_id = ${scope.tenantId}
        AND a.platform = 'telegram'
      LIMIT 1
    `)
  )[0];

  if (telegram) return telegram.enabled ? 'active' : 'paused';

  // iMessage keys the same idea on a contact rather than a chat id. A paused
  // contact must block sends exactly like a paused Telegram destination.
  const imessage = rows<{ enabled: boolean }>(
    await db.execute(sql`
      SELECT d.enabled
      FROM conversations c
      JOIN accounts a ON a.id = c.account_id
      JOIN imessage_connections ic
        -- The account reference is the connection id, held as text.
        ON ic.id::text = a.platform_account_ref AND ic.tenant_id = c.tenant_id
      JOIN imessage_contacts d
        ON d.connection_id = ic.id
       AND d.tenant_id = c.tenant_id
       AND d.contact = c.platform_thread_ref
      WHERE c.id = ${conversationId}
        AND c.tenant_id = ${scope.tenantId}
        AND a.platform = 'imessage'
      LIMIT 1
    `)
  )[0];

  if (imessage) return imessage.enabled ? 'active' : 'paused';

  // No pause switch applies to this channel (Slack, WhatsApp, anything else).
  return 'unmanaged';
}

/** Throws before anything is written, so a refused send leaves no queued row. */
export async function assertConversationSendable(
  scope: Scope,
  conversationId: string
): Promise<void> {
  if ((await conversationDeliveryState(scope, conversationId)) !== 'paused') return;

  throw Object.assign(
    new Error('This chat is paused in Relay. Enable it in Channels before sending.'),
    { status: 409, code: 'destination_disabled' }
  );
}

export async function findOutgoingByBody(
  conversationId: string,
  body: string,
  withinSeconds = 300
): Promise<Message | null> {
  const result = await db.execute(sql`
    SELECT id, conversation_id, direction, status, body, attachments, sender_name,
           platform_message_ref, error_message, sent_at
    FROM messages
    WHERE conversation_id = ${conversationId}
      AND direction = 'outbound'
      AND body_hash = ${bodyHash(body)}
      AND sent_at >= now() - (${withinSeconds} || ' seconds')::interval
    ORDER BY sent_at DESC
    LIMIT 1
  `);

  const found = rows<MessageRow>(result)[0];
  return found ? toMessage(found) : null;
}

/**
 * Called only when a message is genuinely new, so a redelivered event cannot
 * inflate the badge.
 */
export async function bumpUnread(conversationId: string): Promise<void> {
  await db.execute(sql`
    UPDATE conversations
    SET unread_count = unread_count + 1, updated_at = now()
    WHERE id = ${conversationId}
  `);
}

export async function clearUnread(conversationId: string): Promise<number> {
  const result = await db.execute(sql`
    UPDATE conversations
    SET unread_count = 0, updated_at = now()
    WHERE id = ${conversationId} AND unread_count > 0
    RETURNING unread_count
  `);
  return rows<unknown>(result).length;
}

export async function listConversations(
  scope: Scope,
  profileId: string,
  limit = 50
): Promise<Conversation[]> {
  assertProfile(scope, profileId);

  const result = await db.execute(sql`
    SELECT c.id, c.account_id, c.profile_id, a.platform, c.platform_thread_ref,
           c.participant, c.status, c.last_message_at, c.last_message_preview, c.unread_count,
           c.last_customer_message_at
    FROM conversations c
    JOIN accounts a ON a.id = c.account_id
    WHERE c.profile_id = ${profileId} AND c.tenant_id = ${scope.tenantId}
    ORDER BY c.last_message_at DESC
    LIMIT ${limit}
  `);

  return rows<ConversationRow>(result).map(toConversation);
}

export async function getConversation(
  scope: Scope,
  conversationId: string
): Promise<Conversation> {
  const result = await db.execute(sql`
    SELECT c.id, c.account_id, c.profile_id, a.platform, c.platform_thread_ref,
           c.participant, c.status, c.last_message_at, c.last_message_preview, c.unread_count,
           c.last_customer_message_at
    FROM conversations c
    JOIN accounts a ON a.id = c.account_id
    WHERE c.id = ${conversationId} AND c.tenant_id = ${scope.tenantId}
    LIMIT 1
  `);

  const found = rows<ConversationRow>(result)[0];
  if (!found) throw new NotFoundError('Conversation not found.');

  const conversation = toConversation(found);
  assertProfile(scope, conversation.profileId);
  return conversation;
}

export async function listMessages(
  scope: Scope,
  conversationId: string,
  limit = 100
): Promise<Message[]> {
  await getConversation(scope, conversationId);

  const result = await db.execute(sql`
    SELECT id, conversation_id, direction, status, body, attachments, sender_name,
           platform_message_ref, error_message, sent_at, message_type, content,
           reply_to_provider_id
    FROM messages
    WHERE conversation_id = ${conversationId}
    ORDER BY sent_at ASC
    LIMIT ${limit}
  `);

  return rows<MessageRow>(result).map(toMessage);
}
