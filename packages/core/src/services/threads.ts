import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';
import type { Scope } from './scope';
import { assertProfile } from './scope';
import { NotFoundError } from './profiles';

/**
 * Threads connector state and public replies.
 *
 * Publish state is keyed by post + account so worker retries can resume the
 * same container or reconcile a lost publish response. Public replies live in
 * their own table and are never mixed with Messenger conversations.
 */

export interface ThreadsPublishState {
  postId: string;
  accountId: string;
  stage: string;
  containerId: string | null;
  childIds: string[];
  providerPostId: string | null;
  permalink: string | null;
  lastError: string | null;
  updatedAt: string;
}

export async function getThreadsPublishState(
  postId: string,
  accountId: string
): Promise<ThreadsPublishState | null> {
  const result = await db.execute(sql`
    SELECT post_id, account_id, stage, container_id, child_ids, provider_post_id,
           permalink, last_error, updated_at
    FROM threads_publish_state
    WHERE post_id = ${postId} AND account_id = ${accountId}
    LIMIT 1
  `);
  const found = rows<Record<string, unknown>>(result)[0];
  if (!found) return null;
  return {
    postId: String(found.post_id),
    accountId: String(found.account_id),
    stage: String(found.stage),
    containerId: found.container_id ? String(found.container_id) : null,
    childIds: Array.isArray(found.child_ids) ? found.child_ids.map(String) : [],
    providerPostId: found.provider_post_id ? String(found.provider_post_id) : null,
    permalink: found.permalink ? String(found.permalink) : null,
    lastError: found.last_error ? String(found.last_error) : null,
    updatedAt: new Date(String(found.updated_at)).toISOString(),
  };
}

export async function saveThreadsPublishState(input: {
  postId: string;
  accountId: string;
  stage?: string;
  containerId?: string | null;
  childIds?: string[];
  providerPostId?: string | null;
  permalink?: string | null;
  lastError?: string | null;
}): Promise<void> {
  const existing = await getThreadsPublishState(input.postId, input.accountId);
  const stage = input.stage ?? existing?.stage ?? 'created';
  const containerId =
    input.containerId !== undefined ? input.containerId : existing?.containerId ?? null;
  const childIds = input.childIds !== undefined ? input.childIds : existing?.childIds ?? [];
  const providerPostId =
    input.providerPostId !== undefined
      ? input.providerPostId
      : existing?.providerPostId ?? null;
  const permalink =
    input.permalink !== undefined ? input.permalink : existing?.permalink ?? null;
  const lastError =
    input.lastError !== undefined ? input.lastError : existing?.lastError ?? null;

  await db.execute(sql`
    INSERT INTO threads_publish_state
      (post_id, account_id, stage, container_id, child_ids, provider_post_id, permalink, last_error)
    VALUES (${input.postId}, ${input.accountId}, ${stage}, ${containerId},
            ${JSON.stringify(childIds)}::jsonb, ${providerPostId}, ${permalink}, ${lastError})
    ON CONFLICT (post_id, account_id) DO UPDATE SET
      stage = EXCLUDED.stage,
      container_id = EXCLUDED.container_id,
      child_ids = EXCLUDED.child_ids,
      provider_post_id = EXCLUDED.provider_post_id,
      permalink = EXCLUDED.permalink,
      last_error = EXCLUDED.last_error,
      updated_at = now()
  `);
}

export interface ThreadsReplyView {
  id: string;
  accountId: string;
  accountName: string | null;
  accountUsername: string | null;
  rootPostId: string;
  parentReplyId: string | null;
  providerReplyId: string;
  authorId: string | null;
  authorUsername: string | null;
  text: string | null;
  permalink: string | null;
  createdTime: string | null;
  direction: string;
  createdAt: string;
}

export async function upsertThreadsReply(input: {
  tenantId: string;
  accountId: string;
  rootPostId: string;
  parentReplyId?: string | null;
  providerReplyId: string;
  authorId?: string | null;
  authorUsername?: string | null;
  text?: string | null;
  permalink?: string | null;
  createdTime?: string | null;
  direction?: 'inbound' | 'outbound';
}): Promise<string> {
  const result = await db.execute(sql`
    INSERT INTO threads_replies
      (tenant_id, account_id, root_post_id, parent_reply_id, provider_reply_id,
       author_id, author_username, text, permalink, created_time, direction)
    VALUES (
      ${input.tenantId}, ${input.accountId}, ${input.rootPostId}, ${input.parentReplyId ?? null},
      ${input.providerReplyId}, ${input.authorId ?? null}, ${input.authorUsername ?? null},
      ${input.text ?? null}, ${input.permalink ?? null},
      ${input.createdTime ?? null}, ${input.direction ?? 'inbound'}
    )
    ON CONFLICT (account_id, provider_reply_id) DO UPDATE SET
      root_post_id = EXCLUDED.root_post_id,
      parent_reply_id = COALESCE(EXCLUDED.parent_reply_id, threads_replies.parent_reply_id),
      author_id = COALESCE(EXCLUDED.author_id, threads_replies.author_id),
      author_username = COALESCE(EXCLUDED.author_username, threads_replies.author_username),
      text = COALESCE(EXCLUDED.text, threads_replies.text),
      permalink = COALESCE(EXCLUDED.permalink, threads_replies.permalink),
      created_time = COALESCE(EXCLUDED.created_time, threads_replies.created_time),
      direction = EXCLUDED.direction,
      updated_at = now()
    RETURNING id
  `);
  return String(rows<{ id: string }>(result)[0]?.id ?? '');
}

export async function listThreadsReplies(scope: Scope, limit = 200): Promise<ThreadsReplyView[]> {
  const result = await db.execute(sql`
    SELECT tr.id, tr.account_id, a.display_name, a.username, tr.root_post_id,
           tr.parent_reply_id, tr.provider_reply_id, tr.author_id, tr.author_username,
           tr.text, tr.permalink, tr.created_time, tr.direction, tr.created_at
    FROM threads_replies tr
    JOIN accounts a ON a.id = tr.account_id
    WHERE tr.tenant_id = ${scope.tenantId}
    ORDER BY tr.created_time DESC NULLS LAST, tr.created_at DESC
    LIMIT ${limit}
  `);
  return rows<Record<string, unknown>>(result).map((row) => ({
    id: String(row.id),
    accountId: String(row.account_id),
    accountName: row.display_name ? String(row.display_name) : null,
    accountUsername: row.username ? String(row.username) : null,
    rootPostId: String(row.root_post_id),
    parentReplyId: row.parent_reply_id ? String(row.parent_reply_id) : null,
    providerReplyId: String(row.provider_reply_id),
    authorId: row.author_id ? String(row.author_id) : null,
    authorUsername: row.author_username ? String(row.author_username) : null,
    text: row.text ? String(row.text) : null,
    permalink: row.permalink ? String(row.permalink) : null,
    createdTime: row.created_time ? new Date(String(row.created_time)).toISOString() : null,
    direction: String(row.direction),
    createdAt: new Date(String(row.created_at)).toISOString(),
  }));
}

export async function getThreadsReply(
  scope: Scope,
  replyId: string
): Promise<ThreadsReplyView | null> {
  const result = await db.execute(sql`
    SELECT tr.id, tr.account_id, a.display_name, a.username, tr.root_post_id,
           tr.parent_reply_id, tr.provider_reply_id, tr.author_id, tr.author_username,
           tr.text, tr.permalink, tr.created_time, tr.direction, tr.created_at
    FROM threads_replies tr
    JOIN accounts a ON a.id = tr.account_id
    WHERE tr.id = ${replyId} AND tr.tenant_id = ${scope.tenantId}
    LIMIT 1
  `);
  const row = rows<Record<string, unknown>>(result)[0];
  if (!row) return null;
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    accountName: row.display_name ? String(row.display_name) : null,
    accountUsername: row.username ? String(row.username) : null,
    rootPostId: String(row.root_post_id),
    parentReplyId: row.parent_reply_id ? String(row.parent_reply_id) : null,
    providerReplyId: String(row.provider_reply_id),
    authorId: row.author_id ? String(row.author_id) : null,
    authorUsername: row.author_username ? String(row.author_username) : null,
    text: row.text ? String(row.text) : null,
    permalink: row.permalink ? String(row.permalink) : null,
    createdTime: row.created_time ? new Date(String(row.created_time)).toISOString() : null,
    direction: String(row.direction),
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

export async function listThreadsReplyTargets(scope: Scope, profileId: string): Promise<
  Array<{ accountId: string; platformAccountRef: string; rootPostId: string }>
> {
  assertProfile(scope, profileId);
  const result = await db.execute(sql`
    SELECT DISTINCT pt.account_id, a.platform_account_ref, pt.platform_post_ref AS root_post_id
    FROM post_targets pt
    JOIN accounts a ON a.id = pt.account_id
    WHERE pt.platform = 'threads'
      AND pt.status = 'published'
      AND pt.platform_post_ref IS NOT NULL
      AND a.tenant_id = ${scope.tenantId}
      AND a.profile_id = ${profileId}
      AND a.status = 'active'
    ORDER BY pt.account_id, pt.platform_post_ref
  `);
  return rows<Record<string, unknown>>(result).map((row) => ({
    accountId: String(row.account_id),
    platformAccountRef: String(row.platform_account_ref),
    rootPostId: String(row.root_post_id),
  }));
}

void NotFoundError;
