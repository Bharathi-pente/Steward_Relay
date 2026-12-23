import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';
import { config } from '../config';
import { verifyWhatsAppSignature } from '../security/hmac';
import { getOAuthAppSecret } from './oauth-apps';
import { buildEvent, fanOut } from './outbound';
import type { Scope } from './scope';

/**
 * Instagram professional-account helpers: webhook account resolution, comment
 * storage/events, and the 24-hour DM reply window.
 */

export interface InstagramWebhookAccount {
  accountId: string;
  tenantId: string;
  profileId: string;
  displayName: string | null;
  username: string | null;
}

export async function resolveInstagramWebhookAccount(
  instagramUserId: string
): Promise<InstagramWebhookAccount | null> {
  const found = rows<{
    id: string;
    tenant_id: string;
    profile_id: string;
    display_name: string | null;
    username: string | null;
  }>(
    await db.execute(sql`
      SELECT id, tenant_id, profile_id, display_name, username
      FROM accounts
      WHERE platform = 'instagram'
        AND platform_account_ref = ${instagramUserId}
        AND status = 'active'
      LIMIT 1
    `)
  )[0];
  return found
    ? {
        accountId: found.id,
        tenantId: found.tenant_id,
        profileId: found.profile_id,
        displayName: found.display_name,
        username: found.username,
      }
    : null;
}

/**
 * Verify an Instagram webhook POST signature using INSTAGRAM_APP_SECRET when
 * set, or the tenant Instagram app secret stored encrypted in oauth_apps.
 */
export async function verifyInstagramWebhookSignature(
  raw: Buffer,
  signature: string | undefined
): Promise<boolean> {
  if (!signature) return false;
  for (const envSecret of [config.INSTAGRAM_APP_SECRET, config.FACEBOOK_APP_SECRET]) {
    if (envSecret && verifyWhatsAppSignature(envSecret, raw, signature)) return true;
  }
  try {
    // Unified Login reuses the Meta app secret stored for Facebook. Try both
    // the Instagram-specific row and the shared Facebook app row.
    const apps = rows<{ tenant_id: string; platform: string }>(
      await db.execute(sql`
        SELECT tenant_id, platform FROM oauth_apps
        WHERE platform IN ('instagram', 'facebook')
        LIMIT 20
      `)
    );
    for (const app of apps) {
      const secret = await getOAuthAppSecret(app.tenant_id, app.platform).catch(() => null);
      if (secret && verifyWhatsAppSignature(secret.clientSecret, raw, signature)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function saveInstagramWebhookSubscription(input: {
  accountId: string;
  tenantId: string;
  igUserId: string;
  fields: string[];
  status: 'subscribed' | 'degraded' | 'unknown';
  lastError?: string | null;
}): Promise<void> {
  const fieldArray = sql`ARRAY[${sql.join(
    input.fields.map((field) => sql`${field}`),
    sql`, `
  )}]::text[]`;
  await db.execute(sql`
    INSERT INTO instagram_webhook_subscriptions
      (account_id, tenant_id, ig_user_id, subscribed_fields, status, last_error,
       last_checked_at, updated_at)
    VALUES
      (${input.accountId}, ${input.tenantId}, ${input.igUserId}, ${fieldArray},
       ${input.status}, ${input.lastError ?? null}, now(), now())
    ON CONFLICT (account_id) DO UPDATE SET
      ig_user_id = EXCLUDED.ig_user_id,
      subscribed_fields = EXCLUDED.subscribed_fields,
      status = EXCLUDED.status,
      last_error = EXCLUDED.last_error,
      last_checked_at = now(),
      updated_at = now()
  `);
}

export async function getInstagramWebhookSubscription(
  scope: Scope,
  accountId: string
): Promise<{
  accountId: string;
  igUserId: string;
  fields: string[];
  status: string;
  lastError: string | null;
  lastCheckedAt: string | null;
} | null> {
  const found = rows<{
    account_id: string;
    ig_user_id: string;
    subscribed_fields: string[];
    status: string;
    last_error: string | null;
    last_checked_at: string | null;
  }>(
    await db.execute(sql`
      SELECT account_id, ig_user_id, subscribed_fields, status, last_error, last_checked_at
      FROM instagram_webhook_subscriptions
      WHERE account_id = ${accountId} AND tenant_id = ${scope.tenantId}
      LIMIT 1
    `)
  )[0];
  return found
    ? {
        accountId: found.account_id,
        igUserId: found.ig_user_id,
        fields: found.subscribed_fields ?? [],
        status: found.status,
        lastError: found.last_error,
        lastCheckedAt: found.last_checked_at,
      }
    : null;
}

export async function recordInstagramWebhookQuarantine(input: {
  eventKey: string;
  accountRef?: string | null;
  reason: string;
}): Promise<void> {
  await db.execute(sql`
    INSERT INTO instagram_webhook_quarantine (event_key, account_ref, reason)
    VALUES (${input.eventKey}, ${input.accountRef ?? null}, ${input.reason})
    ON CONFLICT (event_key) DO NOTHING
  `);
}

/** Standard 24-hour Instagram DM reply window for a conversation. */
export async function instagramConversationWindow(
  conversationId: string
): Promise<{ withinWindow: boolean; lastCustomerMessageAt: string | null; expiresAt: string | null }> {
  const found = rows<{ last_customer_message_at: string | null }>(
    await db.execute(sql`
      SELECT last_customer_message_at
      FROM conversations
      WHERE id = ${conversationId}
      LIMIT 1
    `)
  )[0];
  const last = found?.last_customer_message_at ?? null;
  if (!last) return { withinWindow: false, lastCustomerMessageAt: null, expiresAt: null };
  const expires = new Date(new Date(last).getTime() + 24 * 60 * 60 * 1000);
  return {
    withinWindow: expires.getTime() > Date.now(),
    lastCustomerMessageAt: last,
    expiresAt: expires.toISOString(),
  };
}

export interface InstagramCommentEvent {
  eventKey: string;
  igUserId: string;
  mediaId: string;
  commentId: string;
  parentId?: string | null;
  verb: string;
  message?: string | null;
  authorId?: string | null;
  authorUsername?: string | null;
  createdTime?: string | null;
  updatedTime?: string | null;
  eventTime?: string | null;
  permalinkUrl?: string | null;
}

function statusForCommentVerb(verb: string): {
  status: string;
  eventType: string;
  deleted: boolean;
} {
  switch (verb) {
    case 'add':
      return { status: 'visible', eventType: 'comment.received', deleted: false };
    case 'edit':
      return { status: 'edited', eventType: 'comment.updated', deleted: false };
    case 'remove':
    case 'delete':
      return { status: 'deleted', eventType: 'comment.deleted', deleted: true };
    case 'hide':
    case 'hidden':
      return { status: 'hidden', eventType: 'comment.updated', deleted: false };
    default:
      return { status: 'visible', eventType: 'comment.updated', deleted: false };
  }
}

/**
 * Persist one normalized Instagram comment change and emit a signed Relay event.
 * Comments authored by the Instagram account itself are stored but never emit
 * inbound events, preventing reply loops.
 */
export async function applyInstagramCommentEvent(
  input: InstagramCommentEvent
): Promise<{ applied: boolean; reason?: string }> {
  if (!input.igUserId || !input.commentId || !input.mediaId) {
    return { applied: false, reason: 'missing_comment_fields' };
  }
  const account = await resolveInstagramWebhookAccount(input.igUserId);
  if (!account) {
    await recordInstagramWebhookQuarantine({
      eventKey: input.eventKey,
      accountRef: input.igUserId,
      reason: 'unknown_or_inactive_account',
    });
    return { applied: false, reason: 'unknown_account' };
  }

  const pageAuthored = Boolean(input.authorId && input.authorId === input.igUserId);
  const { status, eventType, deleted } = statusForCommentVerb(input.verb);
  const message = input.message ?? null;
  const permalinkUrl =
    typeof input.permalinkUrl === 'string' && input.permalinkUrl.trim()
      ? input.permalinkUrl.trim()
      : null;
  const createdTime = input.createdTime ? new Date(input.createdTime).toISOString() : null;
  const updatedTime = input.updatedTime
    ? new Date(input.updatedTime).toISOString()
    : input.eventTime
      ? new Date(input.eventTime).toISOString()
      : null;

  const saved = rows<{ id: string }>(
    await db.execute(sql`
      INSERT INTO instagram_comments
        (tenant_id, account_id, ig_user_id, external_media_id, external_comment_id,
         parent_external_id, author_id, author_username, message, permalink_url, status,
         created_time, updated_time, last_event_at, updated_at)
      VALUES
        (${account.tenantId}, ${account.accountId}, ${input.igUserId}, ${input.mediaId},
         ${input.commentId}, ${input.parentId ?? null}, ${input.authorId ?? null},
         ${input.authorUsername ?? null}, ${message}, ${permalinkUrl}, ${status},
         ${createdTime}, ${updatedTime}, now(), now())
      ON CONFLICT (account_id, external_comment_id) DO UPDATE SET
        external_media_id = COALESCE(EXCLUDED.external_media_id, instagram_comments.external_media_id),
        parent_external_id = COALESCE(EXCLUDED.parent_external_id, instagram_comments.parent_external_id),
        author_id = COALESCE(EXCLUDED.author_id, instagram_comments.author_id),
        author_username = COALESCE(EXCLUDED.author_username, instagram_comments.author_username),
        message = CASE WHEN ${deleted} THEN instagram_comments.message
                       ELSE COALESCE(EXCLUDED.message, instagram_comments.message) END,
        permalink_url = COALESCE(EXCLUDED.permalink_url, instagram_comments.permalink_url),
        status = EXCLUDED.status,
        updated_time = COALESCE(EXCLUDED.updated_time, instagram_comments.updated_time),
        last_event_at = now(),
        updated_at = now()
      RETURNING id
    `)
  )[0];
  if (!saved) return { applied: false, reason: 'comment_not_saved' };
  if (pageAuthored) return { applied: true };

  const profile = rows<{ external_id: string }>(
    await db.execute(sql`
      SELECT external_id FROM profiles WHERE id = ${account.profileId} LIMIT 1
    `)
  )[0];

  const base = buildEvent({
    type: eventType,
    tenant: { profileId: account.profileId, externalId: profile?.external_id ?? '' },
    channel: { platform: 'instagram', accountId: account.accountId },
    post: { externalMediaId: input.mediaId },
    comment: {
      id: saved.id,
      externalId: input.commentId,
      parentId: input.parentId ?? null,
      authorId: input.authorId ?? null,
      authorName: input.authorUsername ?? null,
      message,
      status,
      visibility: 'public',
      permalinkUrl,
      createdTime,
      updatedTime,
    },
  });
  const event = {
    ...base,
    eventId: `evt_instagram_${input.eventKey.replace(/[^A-Za-z0-9_-]/g, '_')}`,
  };
  await fanOut(event, account.tenantId);
  return { applied: true };
}

export interface InstagramCommentView {
  id: string;
  accountId: string;
  accountName: string | null;
  platformAccountRef: string;
  externalMediaId: string;
  externalCommentId: string;
  parentExternalId: string | null;
  authorId: string | null;
  authorName: string | null;
  fromPage: boolean;
  message: string | null;
  status: string;
  createdTime: string | null;
  updatedTime: string | null;
  lastEventAt: string | null;
  permalinkUrl: string | null;
}

export async function listInstagramComments(
  scope: Scope,
  profileId: string,
  limit = 100
): Promise<InstagramCommentView[]> {
  const result = await db.execute(sql`
    SELECT c.id, c.account_id, a.display_name AS account_name, c.ig_user_id,
           c.external_media_id, c.external_comment_id, c.parent_external_id,
           c.author_id, c.author_username, (c.author_id = c.ig_user_id) AS from_page,
           c.message, c.status, c.created_time, c.updated_time, c.last_event_at,
           c.permalink_url
    FROM instagram_comments c
    JOIN accounts a ON a.id = c.account_id AND a.tenant_id = c.tenant_id
    WHERE c.tenant_id = ${scope.tenantId} AND a.profile_id = ${profileId}
    ORDER BY COALESCE(c.created_time, c.last_event_at) DESC
    LIMIT ${limit}
  `);
  return rows<Record<string, unknown>>(result).map((r) => ({
    id: String(r.id),
    accountId: String(r.account_id),
    accountName: (r.account_name as string | null) ?? null,
    platformAccountRef: String(r.ig_user_id),
    externalMediaId: String(r.external_media_id),
    externalCommentId: String(r.external_comment_id),
    parentExternalId: (r.parent_external_id as string | null) ?? null,
    authorId: (r.author_id as string | null) ?? null,
    authorName: (r.author_username as string | null) ?? null,
    fromPage: Boolean(r.from_page),
    message: (r.message as string | null) ?? null,
    status: String(r.status),
    createdTime: (r.created_time as string | null) ?? null,
    updatedTime: (r.updated_time as string | null) ?? null,
    lastEventAt: (r.last_event_at as string | null) ?? null,
    permalinkUrl: (r.permalink_url as string | null) ?? null,
  }));
}

export async function getInstagramComment(
  scope: Scope,
  commentId: string
): Promise<InstagramCommentView | null> {
  const result = await db.execute(sql`
    SELECT c.id, c.account_id, a.display_name AS account_name, c.ig_user_id,
           c.external_media_id, c.external_comment_id, c.parent_external_id,
           c.author_id, c.author_username, (c.author_id = c.ig_user_id) AS from_page,
           c.message, c.status, c.created_time, c.updated_time, c.last_event_at,
           c.permalink_url
    FROM instagram_comments c
    JOIN accounts a ON a.id = c.account_id AND a.tenant_id = c.tenant_id
    WHERE c.id = ${commentId} AND c.tenant_id = ${scope.tenantId}
    LIMIT 1
  `);
  const r = rows<Record<string, unknown>>(result)[0];
  if (!r) return null;
  return {
    id: String(r.id),
    accountId: String(r.account_id),
    accountName: (r.account_name as string | null) ?? null,
    platformAccountRef: String(r.ig_user_id),
    externalMediaId: String(r.external_media_id),
    externalCommentId: String(r.external_comment_id),
    parentExternalId: (r.parent_external_id as string | null) ?? null,
    authorId: (r.author_id as string | null) ?? null,
    authorName: (r.author_username as string | null) ?? null,
    fromPage: Boolean(r.from_page),
    message: (r.message as string | null) ?? null,
    status: String(r.status),
    createdTime: (r.created_time as string | null) ?? null,
    updatedTime: (r.updated_time as string | null) ?? null,
    lastEventAt: (r.last_event_at as string | null) ?? null,
    permalinkUrl: (r.permalink_url as string | null) ?? null,
  };
}
