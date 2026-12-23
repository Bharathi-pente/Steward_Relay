import type { NormalizedEvent, PlatformKey } from '@relay/adapters';
import { resolveProfileByExternalId } from './profiles';
import {
  bumpUnread,
  clearUnread,
  reconcilePlaceholder,
  updateMessageStatus,
  updateMessageText,
  upsertConversation,
  upsertMessage,
} from './inbox';
import { listAccounts, setAccountHealth, upsertAccount } from './accounts';
import { buildEvent, fanOut } from './outbound';
import { recomputePostStatus, updateTargetStatus } from './publishing';
import {
  recordWhatsAppConsent,
  recordWhatsAppMediaMetadata,
  recordWhatsAppStatus,
} from './whatsapp';
import { sql } from 'drizzle-orm';
import { db, row, rows } from '../db/client';

/**
 * The only writer of domain tables. Ingress recorded the raw payload; this is
 * what interprets it.
 *
 * Every step is idempotent — a re-run must produce identical rows, which is why
 * each write is an upsert keyed on a provider identifier.
 */

export interface ApplyContext {
  platform: PlatformKey;
  externalId: string | null;
  accountRef: string | null;
}

export type ApplyOutcome =
  | { applied: true; events: number }
  | { applied: false; reason: string };

export async function applyEvent(
  raw: Record<string, unknown>,
  events: NormalizedEvent[]
): Promise<ApplyOutcome> {
  // Two routing paths, because providers differ.
  //
  // An aggregator-style event carries `profiles[].externalId` and routes
  // directly. A direct provider webhook (a Telegram update, a WhatsApp entry)
  // carries only an account reference, so it routes account → profile. Both
  // converge on a profile; neither ever defaults to a tenant.
  let profile: { id: string; tenantId: string } | null = null;

  const externalId = extractExternalId(raw);
  if (externalId) {
    const found = await resolveProfileByExternalId(externalId);
    if (found) profile = { id: found.id, tenantId: found.tenantId };
  }

  if (!profile) {
    const accountRef = events.find((e) => e.accountRef)?.accountRef;
    const platform = events[0]?.platform;
    if (accountRef && platform) {
      profile = await resolveProfileByAccount(platform, accountRef);
    }
  }

  if (!profile) {
    // Stored and marked unroutable — a real signal, not a silent drop.
    return {
      applied: false,
      reason: `unroutable: no externalId and no account matching the event`,
    };
  }

  let applied = 0;
  for (const event of events) {
    await applyOne(profile.id, profile.tenantId, event, raw);
    applied += 1;
  }

  return { applied: true, events: applied };
}

/** account → profile, the fallback when the provider knows nothing of tenancy. */
async function resolveProfileByAccount(
  platform: string,
  accountRef: string
): Promise<{ id: string; tenantId: string } | null> {
  const result = await db.execute(sql`
    SELECT p.id, p.tenant_id
    FROM accounts a
    JOIN profiles p ON p.id = a.profile_id
    WHERE a.platform = ${platform} AND a.platform_account_ref = ${accountRef}
    LIMIT 1
  `);
  const found = rows<{ id: string; tenant_id: string }>(result)[0];
  return found ? { id: found.id, tenantId: found.tenant_id } : null;
}

function extractExternalId(raw: Record<string, unknown>): string | null {
  const profiles = raw['profiles'];
  if (Array.isArray(profiles)) {
    for (const entry of profiles) {
      if (entry && typeof entry === 'object') {
        const external = (entry as Record<string, unknown>)['externalId'];
        if (typeof external === 'string' && external.length > 0) return external;
      }
    }
  }
  const direct = raw['externalId'];
  return typeof direct === 'string' && direct.length > 0 ? direct : null;
}

async function findAccount(
  profileId: string,
  tenantId: string,
  platform: string,
  accountRef: string
): Promise<{
  id: string;
  platform: string;
  platformAccountRef: string;
  displayName: string | null;
} | null> {
  const result = await db.execute(sql`
    SELECT id, platform, platform_account_ref, display_name
    FROM accounts
    WHERE profile_id = ${profileId} AND platform = ${platform}
      AND platform_account_ref = ${accountRef}
    LIMIT 1
  `);
  const found = rows<{
    id: string;
    platform: string;
    platform_account_ref: string;
    display_name: string | null;
  }>(result)[0];
  return found
    ? {
        id: found.id,
        platform: found.platform,
        platformAccountRef: found.platform_account_ref,
        displayName: found.display_name,
      }
    : null;
}

/**
 * A Slack conversation is a channel, so it is named after the channel account
 * ("#social"), not the sender. The message still keeps the sender for its
 * `sender_name`.
 */
function conversationParticipant(
  platform: string,
  account: { displayName: string | null } | null,
  event: NormalizedEvent
): Record<string, unknown> {
  const participant = (event.conversation?.participant ?? {}) as Record<string, unknown>;
  if ((platform === 'slack' || platform === 'discord') && account?.displayName) {
    return { ...participant, name: account.displayName, handle: event.conversation?.ref };
  }
  return participant;
}

async function applyOne(
  profileId: string,
  tenantId: string,
  event: NormalizedEvent,
  raw: Record<string, unknown>
): Promise<void> {
  // Account-scoped events carry an account reference; resolve it to our row.
  const account =
    event.accountRef && event.kind !== 'account.connected'
      ? await findAccount(profileId, tenantId, event.platform, event.accountRef)
      : null;

  switch (event.kind) {
    case 'account.connected': {
      if (!event.accountRef) return;
      await upsertAccount({
        profileId,
        tenantId,
        platform: event.platform,
        platformAccountRef: event.accountRef,
        status: 'active',
      });
      return;
    }

    case 'account.disconnected': {
      if (!account) return;
      await setAccountHealth(account.id, {
        tokenValid: false,
        canPost: false,
        canFetch: false,
        needsReconnect: true,
        issues: ['Disconnected by the platform'],
      });
      return;
    }

    case 'account.health': {
      if (!account) return;
      await setAccountHealth(account.id, {
        tokenValid: true,
        canPost: true,
        canFetch: true,
        needsReconnect: false,
        issues: [],
      });
      return;
    }

    case 'conversation.started': {
      if (!account || !event.conversation) return;
      await upsertConversation({
        accountId: account.id,
        profileId,
        tenantId,
        platform: event.platform,
        platformThreadRef: event.conversation.ref,
        participant: conversationParticipant(event.platform, account, event),
        lastMessageAt: event.occurredAt,
      });
      return;
    }

    case 'message.created': {
      if (!account || !event.conversation || !event.message) return;

      const inbound = event.message.direction === 'inbound';

      const conversationId = await upsertConversation({
        accountId: account.id,
        profileId,
        tenantId,
        platform: event.platform,
        platformThreadRef: event.conversation.ref,
        participant: conversationParticipant(event.platform, account, event),
        lastMessageAt: event.occurredAt,
        lastMessagePreview: event.message.text ?? null,
        lastCustomerMessageAt:
          inbound &&
          (event.platform === 'whatsapp' ||
            event.platform === 'facebook' ||
            event.platform === 'instagram')
            ? event.occurredAt
            : undefined,
      });

      // An outbound send event may arrive after our placeholder row already
      // exists. Absorb it rather than inserting a second message.
      if (!inbound) {
        const absorbed = await reconcilePlaceholder({
          accountId: account.id,
          platformMessageRef: event.message.ref,
          conversationId,
        });
        if (absorbed) return;
      }

      const saved = await upsertMessage({
        conversationId,
        accountId: account.id,
        profileId,
        tenantId,
        platformMessageRef: event.message.ref,
        direction: event.message.direction,
        status: event.message.status ?? (inbound ? 'received' : 'sent'),
        body: event.message.text ?? null,
        attachments: event.message.attachments ?? [],
        senderRef: event.conversation.participant?.platformUserRef ?? null,
        senderName: event.conversation.participant?.name ?? null,
        sentAt: event.occurredAt,
        messageType: event.message.messageType ?? null,
        content: event.message.content ?? null,
        replyToProviderId: event.message.replyTo ?? null,
        providerCreatedAt: event.occurredAt,
      });

      // Only a genuinely new inbound message raises the badge. A redelivered
      // event must not inflate it.
      if (inbound && saved.inserted) await bumpUnread(conversationId);

      // Bluesky is the only connector whose inbound path has no provider
      // webhook of its own, so Relay emits the customer event here. Historical
      // bootstrap messages are stored but never notify.
      if (
        inbound &&
        saved.inserted &&
        event.platform === 'bluesky' &&
        raw['historical'] !== true
      ) {
        await emitBlueskyInbound({
          profileId,
          tenantId,
          accountId: account.id,
          conversationId,
          event,
          messageId: saved.id,
        }).catch((error: unknown) => {
          console.error(
            `[apply] bluesky inbound fan-out failed: ${(error as Error).message}`
          );
        });
      }

      if (inbound && saved.inserted && event.platform === 'line') {
        await emitLineInbound({
          profileId,
          tenantId,
          accountId: account.id,
          conversationId,
          event,
          messageId: saved.id,
        }).catch((error: unknown) => {
          console.error(
            `[apply] line inbound fan-out failed: ${(error as Error).message}`
          );
        });
      }

      if (inbound && saved.inserted && event.platform === 'instagram') {
        await emitInstagramInbound({
          profileId,
          tenantId,
          accountId: account.id,
          conversationId,
          event,
          messageId: saved.id,
        }).catch((error: unknown) => {
          console.error(
            `[apply] instagram inbound fan-out failed: ${(error as Error).message}`
          );
        });
      }

      if (inbound && saved.inserted && event.platform === 'facebook') {
        await emitFacebookInbound({
          profileId,
          tenantId,
          accountId: account.id,
          conversationId,
          event,
          messageId: saved.id,
        }).catch((error: unknown) => {
          console.error(
            `[apply] facebook inbound fan-out failed: ${(error as Error).message}`
          );
        });
      }

      if (event.platform === 'whatsapp' && inbound && saved.inserted) {
        const contact = event.conversation.ref;
        await recordWhatsAppConsent(
          tenantId,
          account.id,
          contact,
          event.message.text ?? ''
        ).catch((error: unknown) => {
          console.error(`[apply] whatsapp consent failed: ${(error as Error).message}`);
        });

        for (const attachment of event.message.attachments ?? []) {
          if (attachment.providerId) {
            await recordWhatsAppMediaMetadata({
              tenantId,
              accountId: account.id,
              messageId: saved.id,
              direction: 'inbound',
              providerMediaId: attachment.providerId,
              mimeType: attachment.contentType ?? null,
            }).catch((error: unknown) => {
              console.error(`[apply] whatsapp media metadata failed: ${(error as Error).message}`);
            });
          }
        }

        await emitWhatsAppInbound({
          profileId,
          tenantId,
          accountId: account.id,
          conversationId,
          event,
          messageId: saved.id,
        }).catch((error: unknown) => {
          console.error(
            `[apply] whatsapp inbound fan-out failed: ${(error as Error).message}`
          );
        });
      }
      return;
    }

    case 'message.status_changed': {
      if (!account || !event.message) return;

      if (event.platform === 'whatsapp') {
        const status = event.message.status ?? 'unknown';
        const providerStatus =
          event.message.providerStatus ?? status;
        const conversationId = event.conversation
          ? await findConversation(account.id, event.conversation.ref)
          : null;
        await recordWhatsAppStatus({
          tenantId,
          accountId: account.id,
          conversationId,
          providerMessageId: event.message.ref,
          providerStatus,
          mappedStatus: status,
          providerTimestamp: event.occurredAt,
          error: event.message.error ?? null,
          errorCode: event.message.providerErrorCode ?? null,
          eventKey: `wa_status_${account.id}_${event.message.ref}_${providerStatus}_${event.occurredAt}`,
        });
        return;
      }

      const status = event.message.status ?? 'sent';
      await updateMessageStatus(
        account.id,
        event.message.ref,
        status,
        event.message.error ?? null
      );

      // A read receipt clears unread, exactly once per conversation.
      if (status === 'read' && event.conversation) {
        const conversation = await findConversation(
          account.id,
          event.conversation.ref
        );
        if (conversation) await clearUnread(conversation);
      }
      return;
    }

    case 'message.edited': {
      if (!account || !event.message) return;
      await updateMessageText(account.id, event.message.ref, event.message.text ?? '');
      return;
    }

    case 'message.deleted': {
      if (!account || !event.message) return;
      await updateMessageStatus(account.id, event.message.ref, 'deleted');
      return;
    }

    case 'reaction.received':
      // Stored for UI/automation later; no domain write yet.
      return;
  }
}

/**
 * Customer webhook for a Bluesky inbound message.
 *
 * The event id is derived from the account and provider message id, so an apply
 * retry dedupes in outbound_deliveries instead of sending a second webhook.
 */
async function emitBlueskyInbound(input: {
  profileId: string;
  tenantId: string;
  accountId: string;
  conversationId: string;
  event: NormalizedEvent;
  messageId: string;
}): Promise<void> {
  const profile = rows<{ external_id: string }>(
    await db.execute(sql`
      SELECT external_id FROM profiles WHERE id = ${input.profileId} LIMIT 1
    `)
  )[0];

  const base = buildEvent({
    type: 'message.received',
    tenant: {
      profileId: input.profileId,
      externalId: profile?.external_id ?? '',
    },
    channel: { platform: 'bluesky', accountId: input.accountId },
    thread: {
      id: input.conversationId,
      platform: 'bluesky',
      ref: input.event.conversation?.ref ?? null,
    },
    message: {
      id: input.messageId,
      externalId: input.event.message?.ref ?? null,
      direction: 'inbound',
      senderId: input.event.conversation?.participant?.platformUserRef ?? null,
      text: input.event.message?.text ?? '',
      status: 'received',
      sentAt: input.event.occurredAt,
    },
  });

  const event = {
    ...base,
    eventId: `evt_bluesky_${input.accountId}_${
      input.event.message?.ref ?? input.messageId
    }`,
    occurredAt: input.event.occurredAt,
  };

  await fanOut(event, input.tenantId);
}

async function emitLineInbound(input: {
  profileId: string;
  tenantId: string;
  accountId: string;
  conversationId: string;
  event: NormalizedEvent;
  messageId: string;
}): Promise<void> {
  const profile = rows<{ external_id: string }>(
    await db.execute(sql`
      SELECT external_id FROM profiles WHERE id = ${input.profileId} LIMIT 1
    `)
  )[0];

  const base = buildEvent({
    type: 'message.received',
    tenant: {
      profileId: input.profileId,
      externalId: profile?.external_id ?? '',
    },
    channel: { platform: 'line', accountId: input.accountId },
    thread: {
      id: input.conversationId,
      platform: 'line',
      ref: input.event.conversation?.ref ?? null,
    },
    message: {
      id: input.messageId,
      externalId: input.event.message?.ref ?? null,
      direction: 'inbound',
      senderId: input.event.conversation?.participant?.platformUserRef ?? null,
      text: input.event.message?.text ?? '',
      status: 'received',
      sentAt: input.event.occurredAt,
    },
  });

  const event = {
    ...base,
    eventId: `evt_line_${input.accountId}_${
      input.event.message?.ref ?? input.messageId
    }`,
    occurredAt: input.event.occurredAt,
  };

  await fanOut(event, input.tenantId);
}

async function emitInstagramInbound(input: {
  profileId: string;
  tenantId: string;
  accountId: string;
  conversationId: string;
  event: NormalizedEvent;
  messageId: string;
}): Promise<void> {
  const profile = rows<{ external_id: string }>(
    await db.execute(sql`
      SELECT external_id FROM profiles WHERE id = ${input.profileId} LIMIT 1
    `)
  )[0];

  const base = buildEvent({
    type: 'message.received',
    tenant: {
      profileId: input.profileId,
      externalId: profile?.external_id ?? '',
    },
    channel: { platform: 'instagram', accountId: input.accountId },
    thread: {
      id: input.conversationId,
      platform: 'instagram',
      ref: input.event.conversation?.ref ?? null,
    },
    message: {
      id: input.messageId,
      externalId: input.event.message?.ref ?? null,
      direction: 'inbound',
      senderId: input.event.conversation?.participant?.platformUserRef ?? null,
      text: input.event.message?.text ?? '',
      status: 'received',
      sentAt: input.event.occurredAt,
    },
  });

  const event = {
    ...base,
    eventId: `evt_instagram_${input.accountId}_${
      input.event.message?.ref ?? input.messageId
    }`,
    occurredAt: input.event.occurredAt,
  };

  await fanOut(event, input.tenantId);
}

async function emitFacebookInbound(input: {
  profileId: string;
  tenantId: string;
  accountId: string;
  conversationId: string;
  event: NormalizedEvent;
  messageId: string;
}): Promise<void> {
  const profile = rows<{ external_id: string }>(
    await db.execute(sql`
      SELECT external_id FROM profiles WHERE id = ${input.profileId} LIMIT 1
    `)
  )[0];

  const base = buildEvent({
    type: 'message.received',
    tenant: {
      profileId: input.profileId,
      externalId: profile?.external_id ?? '',
    },
    channel: { platform: 'facebook', accountId: input.accountId },
    thread: {
      id: input.conversationId,
      platform: 'facebook',
      ref: input.event.conversation?.ref ?? null,
    },
    message: {
      id: input.messageId,
      externalId: input.event.message?.ref ?? null,
      direction: 'inbound',
      senderId: input.event.conversation?.participant?.platformUserRef ?? null,
      text: input.event.message?.text ?? '',
      status: 'received',
      sentAt: input.event.occurredAt,
    },
  });

  const event = {
    ...base,
    eventId: `evt_facebook_${input.accountId}_${
      input.event.message?.ref ?? input.messageId
    }`,
    occurredAt: input.event.occurredAt,
  };

  await fanOut(event, input.tenantId);
}

async function emitWhatsAppInbound(input: {
  profileId: string;
  tenantId: string;
  accountId: string;
  conversationId: string;
  event: NormalizedEvent;
  messageId: string;
}): Promise<void> {
  const profile = rows<{ external_id: string }>(
    await db.execute(sql`
      SELECT external_id FROM profiles WHERE id = ${input.profileId} LIMIT 1
    `)
  )[0];

  const base = buildEvent({
    type: 'message.received',
    tenant: {
      profileId: input.profileId,
      externalId: profile?.external_id ?? '',
    },
    channel: { platform: 'whatsapp', accountId: input.accountId },
    thread: {
      id: input.conversationId,
      platform: 'whatsapp',
      ref: input.event.conversation?.ref ?? null,
    },
    message: {
      id: input.messageId,
      externalId: input.event.message?.ref ?? null,
      direction: 'inbound',
      senderId: input.event.conversation?.participant?.platformUserRef ?? null,
      text: input.event.message?.text ?? '',
      status: 'received',
      sentAt: input.event.occurredAt,
    },
  });

  const event = {
    ...base,
    eventId: `evt_whatsapp_${input.accountId}_${input.event.message?.ref ?? input.messageId}`,
    occurredAt: input.event.occurredAt,
  };

  await fanOut(event, input.tenantId);
}

async function findConversation(accountId: string, threadRef: string): Promise<string | null> {
  const result = await db.execute(sql`
    SELECT id FROM conversations
    WHERE account_id = ${accountId} AND platform_thread_ref = ${threadRef}
    LIMIT 1
  `);
  return rows<{ id: string }>(result)[0]?.id ?? null;
}

/**
 * Publishing outcomes. The post status is derived from the legs, so a single
 * platform failing never rolls back the others.
 */
export async function applyPostEvent(
  kind: string,
  payload: Record<string, unknown>
): Promise<boolean> {
  const post = payload['post'];
  if (!post || typeof post !== 'object') return false;

  const postRecord = post as Record<string, unknown>;
  const postId = String(postRecord['id'] ?? postRecord['_id'] ?? '');
  if (!postId) return false;

  const platforms = Array.isArray(postRecord['platforms']) ? postRecord['platforms'] : [];

  for (const leg of platforms) {
    if (!leg || typeof leg !== 'object') continue;
    const legRecord = leg as Record<string, unknown>;
    const accountRef = String(legRecord['accountId'] ?? legRecord['_id'] ?? '');
    if (!accountRef) continue;

    const account = await findAccountById(accountRef);
    if (!account) continue;

    const status =
      legRecord['status'] !== undefined
        ? String(legRecord['status'])
        : kind.endsWith('published')
          ? 'published'
          : kind.endsWith('deleted')
            ? 'deleted'
            : 'failed';

    const error = legRecord['error'];
    const errorMessage =
      error && typeof error === 'object'
        ? String((error as Record<string, unknown>)['message'] ?? '')
        : typeof error === 'string'
          ? error
          : null;

    await updateTargetStatus({
      postId,
      accountId: account,
      status: mapLegStatus(status),
      platformPostRef: legRecord['platformPostId']
        ? String(legRecord['platformPostId'])
        : null,
      platformUrl: legRecord['platformUrl'] ? String(legRecord['platformUrl']) : null,
      errorMessage,
    });
  }

  await recomputePostStatus(postId);
  return true;
}

function mapLegStatus(status: string): string {
  if (status === 'published') return 'published';
  if (status === 'deleted') return 'deleted';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'publishing') return 'publishing';
  return 'failed';
}

async function findAccountById(accountId: string): Promise<string | null> {
  const result = await db.execute(sql`
    SELECT id FROM accounts WHERE id = ${accountId} LIMIT 1
  `);
  return row<{ id: string }>(result)?.id ?? null;
}
