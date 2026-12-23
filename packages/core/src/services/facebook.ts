import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';
import { config } from '../config';
import { verifyWhatsAppSignature } from '../security/hmac';
import { getOAuthAppSecret } from './oauth-apps';
import { buildEvent, fanOut } from './outbound';
import type { Scope } from './scope';

/**
 * Facebook Messenger and post-comment helpers.
 *
 * Messenger conversations/messages reuse the existing inbox tables; public
 * comments use facebook_comments so a comment author can never be treated as a
 * Messenger recipient PSID.
 */

export interface FacebookWebhookAccount {
  accountId: string;
  tenantId: string;
  profileId: string;
  displayName: string | null;
}

export async function resolveFacebookWebhookAccount(
  pageId: string
): Promise<FacebookWebhookAccount | null> {
  const found = rows<{
    id: string;
    tenant_id: string;
    profile_id: string;
    display_name: string | null;
  }>(
    await db.execute(sql`
      SELECT id, tenant_id, profile_id, display_name
      FROM accounts
      WHERE platform = 'facebook'
        AND platform_account_ref = ${pageId}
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
      }
    : null;
}

/**
 * Verify a Facebook webhook POST signature using FACEBOOK_APP_SECRET when set,
 * or the tenant Facebook app secret stored (encrypted) in oauth_apps.
 */
export async function verifyFacebookWebhookSignature(
  raw: Buffer,
  signature: string | undefined
): Promise<boolean> {
  if (!signature) return false;
  if (config.FACEBOOK_APP_SECRET && verifyWhatsAppSignature(config.FACEBOOK_APP_SECRET, raw, signature)) {
    return true;
  }
  try {
    const apps = rows<{ tenant_id: string }>(
      await db.execute(sql`
        SELECT tenant_id FROM oauth_apps WHERE platform = 'facebook' LIMIT 20
      `)
    );
    for (const app of apps) {
      const secret = await getOAuthAppSecret(app.tenant_id, 'facebook').catch(() => null);
      if (secret && verifyWhatsAppSignature(secret.clientSecret, raw, signature)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function recordFacebookWebhookQuarantine(input: {
  eventKey: string;
  pageId?: string | null;
  reason: string;
}): Promise<void> {
  await db.execute(sql`
    INSERT INTO facebook_webhook_quarantine (event_key, page_id, reason)
    VALUES (${input.eventKey}, ${input.pageId ?? null}, ${input.reason})
    ON CONFLICT (event_key) DO NOTHING
  `);
}

export async function saveFacebookPageSubscription(input: {
  accountId: string;
  tenantId: string;
  pageId: string;
  fields: string[];
  status: 'subscribed' | 'degraded' | 'unknown';
  lastError?: string | null;
}): Promise<void> {
  const fieldArray = sql`ARRAY[${sql.join(
    input.fields.map((field) => sql`${field}`),
    sql`, `
  )}]::text[]`;
  await db.execute(sql`
    INSERT INTO facebook_page_subscriptions
      (account_id, tenant_id, page_id, subscribed_fields, status, last_error, last_checked_at, updated_at)
    VALUES
      (${input.accountId}, ${input.tenantId}, ${input.pageId}, ${fieldArray},
       ${input.status}, ${input.lastError ?? null}, now(), now())
    ON CONFLICT (account_id) DO UPDATE SET
      page_id = EXCLUDED.page_id,
      subscribed_fields = EXCLUDED.subscribed_fields,
      status = EXCLUDED.status,
      last_error = EXCLUDED.last_error,
      last_checked_at = now(),
      updated_at = now()
  `);
}

export interface FacebookPageSubscriptionView {
  accountId: string;
  pageId: string;
  fields: string[];
  status: string;
  lastError: string | null;
  lastCheckedAt: string | null;
}

export async function getFacebookPageSubscription(
  scope: Scope,
  accountId: string
): Promise<FacebookPageSubscriptionView | null> {
  const found = rows<{
    account_id: string;
    page_id: string;
    subscribed_fields: string[];
    status: string;
    last_error: string | null;
    last_checked_at: string | null;
  }>(
    await db.execute(sql`
      SELECT account_id, page_id, subscribed_fields, status, last_error, last_checked_at
      FROM facebook_page_subscriptions
      WHERE account_id = ${accountId} AND tenant_id = ${scope.tenantId}
      LIMIT 1
    `)
  )[0];
  return found
    ? {
        accountId: found.account_id,
        pageId: found.page_id,
        fields: found.subscribed_fields ?? [],
        status: found.status,
        lastError: found.last_error,
        lastCheckedAt: found.last_checked_at,
      }
    : null;
}

/** Standard Messenger 24-hour customer-service window for a conversation. */
export async function facebookConversationWindow(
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

export interface FacebookCommentEvent {
  eventKey: string;
  pageId: string;
  postId: string;
  commentId: string;
  parentId?: string | null;
  verb: string;
  message?: string | null;
  authorId?: string | null;
  authorName?: string | null;
  createdTime?: string | null;
  updatedTime?: string | null;
  eventTime?: string | null;
  permalinkUrl?: string | null;
}

/**
 * Best-effort public link when a row has no Graph-provided permalink yet (for
 * example a webhook comment before the next sync fills in the exact URL).
 */
function fallbackFacebookCommentPermalink(
  pageId: string,
  postId: string,
  commentId: string
): string | null {
  if (!postId || !commentId) return null;
  const postSuffix = postId.includes('_') ? postId.slice(postId.lastIndexOf('_') + 1) : postId;
  const commentSuffix = commentId.includes('_')
    ? commentId.slice(commentId.lastIndexOf('_') + 1)
    : commentId;
  const base = pageId
    ? `https://www.facebook.com/${encodeURIComponent(pageId)}/posts/${encodeURIComponent(postSuffix)}`
    : `https://www.facebook.com/${encodeURIComponent(postId)}`;
  return `${base}?comment_id=${encodeURIComponent(commentSuffix)}`;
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
 * Persist one normalized Facebook comment change and emit a signed Relay event.
 * Page-authored comments are reconciled silently to prevent self-reply loops.
 */
export async function applyFacebookCommentEvent(
  input: FacebookCommentEvent
): Promise<{ applied: boolean; reason?: string }> {
  if (!input.pageId || !input.commentId || !input.postId) {
    return { applied: false, reason: 'missing_comment_fields' };
  }
  const account = await resolveFacebookWebhookAccount(input.pageId);
  if (!account) {
    await recordFacebookWebhookQuarantine({
      eventKey: input.eventKey,
      pageId: input.pageId,
      reason: 'unknown_or_inactive_page',
    });
    return { applied: false, reason: 'unknown_page' };
  }

  // Page-authored comments (including replies sent from Facebook itself) are
  // stored so the team can see the full thread, but they never emit an inbound
  // event — that is what prevents reply loops.
  const pageAuthored = Boolean(input.authorId && input.authorId === input.pageId);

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
      INSERT INTO facebook_comments
        (tenant_id, account_id, page_id, external_post_id, external_comment_id,
         parent_external_id, author_id, author_name, message, permalink_url, status,
         created_time, updated_time, last_event_at, updated_at)
      VALUES
        (${account.tenantId}, ${account.accountId}, ${input.pageId}, ${input.postId},
         ${input.commentId}, ${input.parentId ?? null}, ${input.authorId ?? null},
         ${input.authorName ?? null}, ${message}, ${permalinkUrl}, ${status},
         ${createdTime}, ${updatedTime}, now(), now())
      ON CONFLICT (account_id, external_comment_id) DO UPDATE SET
        external_post_id = COALESCE(EXCLUDED.external_post_id, facebook_comments.external_post_id),
        parent_external_id = COALESCE(EXCLUDED.parent_external_id, facebook_comments.parent_external_id),
        author_id = COALESCE(EXCLUDED.author_id, facebook_comments.author_id),
        author_name = COALESCE(EXCLUDED.author_name, facebook_comments.author_name),
        message = CASE WHEN ${deleted} THEN facebook_comments.message
                       ELSE COALESCE(EXCLUDED.message, facebook_comments.message) END,
        permalink_url = COALESCE(EXCLUDED.permalink_url, facebook_comments.permalink_url),
        status = EXCLUDED.status,
        updated_time = COALESCE(EXCLUDED.updated_time, facebook_comments.updated_time),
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
    channel: { platform: 'facebook', accountId: account.accountId },
    post: { externalPostId: input.postId },
    comment: {
      id: saved.id,
      externalId: input.commentId,
      parentId: input.parentId ?? null,
      authorId: input.authorId ?? null,
      authorName: input.authorName ?? null,
      message,
      status,
      visibility: 'public',
      createdTime,
      updatedTime,
    },
  });
  const event = {
    ...base,
    eventId: `evt_facebook_${input.eventKey.replace(/[^A-Za-z0-9_-]/g, '_')}`,
  };
  await fanOut(event, account.tenantId);
  return { applied: true };
}

export interface FacebookCommentImportRecord {
  postId: string;
  commentId: string;
  parentId?: string | null;
  authorId?: string | null;
  authorName?: string | null;
  message?: string | null;
  createdTime?: string | null;
  permalinkUrl?: string | null;
}

/**
 * Backfill comments read from the Graph API. Existing rows keep their status
 * (so a locally hidden/deleted comment is not resurrected by a poll) while
 * message/author fields are refreshed.
 */
export async function importFacebookComments(input: {
  tenantId: string;
  accountId: string;
  pageId: string;
  comments: FacebookCommentImportRecord[];
}): Promise<number> {
  let synced = 0;
  for (const comment of input.comments) {
    if (!comment.commentId || !comment.postId) continue;
    const parsed = comment.createdTime ? new Date(comment.createdTime) : null;
    const created =
      parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null;
    await db.execute(sql`
      INSERT INTO facebook_comments
        (tenant_id, account_id, page_id, external_post_id, external_comment_id,
         parent_external_id, author_id, author_name, message, permalink_url, status,
         created_time, updated_time, last_event_at, updated_at)
      VALUES
        (${input.tenantId}, ${input.accountId}, ${input.pageId}, ${comment.postId},
         ${comment.commentId}, ${comment.parentId ?? null}, ${comment.authorId ?? null},
         ${comment.authorName ?? null}, ${comment.message ?? null},
         ${comment.permalinkUrl ?? null}, 'visible',
         ${created}, ${created}, now(), now())
      ON CONFLICT (account_id, external_comment_id) DO UPDATE SET
        external_post_id = COALESCE(EXCLUDED.external_post_id, facebook_comments.external_post_id),
        parent_external_id = COALESCE(EXCLUDED.parent_external_id, facebook_comments.parent_external_id),
        author_id = COALESCE(EXCLUDED.author_id, facebook_comments.author_id),
        author_name = COALESCE(EXCLUDED.author_name, facebook_comments.author_name),
        message = COALESCE(EXCLUDED.message, facebook_comments.message),
        permalink_url = COALESCE(EXCLUDED.permalink_url, facebook_comments.permalink_url),
        created_time = COALESCE(facebook_comments.created_time, EXCLUDED.created_time),
        updated_time = COALESCE(EXCLUDED.updated_time, facebook_comments.updated_time),
        updated_at = now()
    `);
    synced += 1;
  }
  return synced;
}

export interface FacebookCommentView {
  id: string;
  accountId: string;
  accountName: string | null;
  pageId: string;
  externalPostId: string;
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

export async function listFacebookComments(
  scope: Scope,
  profileId: string,
  limit = 100
): Promise<FacebookCommentView[]> {
  const result = await db.execute(sql`
    SELECT c.id, c.account_id, a.display_name AS account_name, c.page_id,
           c.external_post_id, c.external_comment_id, c.parent_external_id,
           c.author_id, c.author_name, (c.author_id = c.page_id) AS from_page,
           c.message, c.status, c.created_time, c.updated_time, c.last_event_at,
           c.permalink_url
    FROM facebook_comments c
    JOIN accounts a ON a.id = c.account_id AND a.tenant_id = c.tenant_id
    WHERE c.tenant_id = ${scope.tenantId} AND a.profile_id = ${profileId}
    ORDER BY COALESCE(c.created_time, c.last_event_at) DESC
    LIMIT ${limit}
  `);
  return rows<Record<string, unknown>>(result).map((r) => {
    const pageId = String(r.page_id);
    const externalPostId = String(r.external_post_id);
    const externalCommentId = String(r.external_comment_id);
    return {
      id: String(r.id),
      accountId: String(r.account_id),
      accountName: (r.account_name as string | null) ?? null,
      pageId,
      externalPostId,
      externalCommentId,
      parentExternalId: (r.parent_external_id as string | null) ?? null,
      authorId: (r.author_id as string | null) ?? null,
      authorName: (r.author_name as string | null) ?? null,
      fromPage: Boolean(r.from_page),
      message: (r.message as string | null) ?? null,
      status: String(r.status),
      createdTime: (r.created_time as string | null) ?? null,
      updatedTime: (r.updated_time as string | null) ?? null,
      lastEventAt: (r.last_event_at as string | null) ?? null,
      permalinkUrl:
        (r.permalink_url as string | null) ??
        fallbackFacebookCommentPermalink(pageId, externalPostId, externalCommentId),
    };
  });
}

export async function getFacebookComment(
  scope: Scope,
  commentId: string
): Promise<FacebookCommentView | null> {
  const result = await db.execute(sql`
    SELECT c.id, c.account_id, a.display_name AS account_name, c.page_id,
           c.external_post_id, c.external_comment_id, c.parent_external_id,
           c.author_id, c.author_name, (c.author_id = c.page_id) AS from_page,
           c.message, c.status, c.created_time, c.updated_time, c.last_event_at,
           c.permalink_url
    FROM facebook_comments c
    JOIN accounts a ON a.id = c.account_id AND a.tenant_id = c.tenant_id
    WHERE c.id = ${commentId} AND c.tenant_id = ${scope.tenantId}
    LIMIT 1
  `);
  const r = rows<Record<string, unknown>>(result)[0];
  if (!r) return null;
  const pageId = String(r.page_id);
  const externalPostId = String(r.external_post_id);
  const externalCommentId = String(r.external_comment_id);
  return {
    id: String(r.id),
    accountId: String(r.account_id),
    accountName: (r.account_name as string | null) ?? null,
    pageId,
    externalPostId,
    externalCommentId,
    parentExternalId: (r.parent_external_id as string | null) ?? null,
    authorId: (r.author_id as string | null) ?? null,
    authorName: (r.author_name as string | null) ?? null,
    fromPage: Boolean(r.from_page),
    message: (r.message as string | null) ?? null,
    status: String(r.status),
    createdTime: (r.created_time as string | null) ?? null,
    updatedTime: (r.updated_time as string | null) ?? null,
    lastEventAt: (r.last_event_at as string | null) ?? null,
    permalinkUrl:
      (r.permalink_url as string | null) ??
      fallbackFacebookCommentPermalink(pageId, externalPostId, externalCommentId),
  };
}
