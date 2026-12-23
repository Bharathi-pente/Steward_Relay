import { sql } from 'drizzle-orm';
import { db, row, rows } from '../db/client';
import type { Scope } from './scope';
import { assertProfile } from './scope';
import { ConflictError, NotFoundError, hashContent } from './profiles';
import { assertAccountsOwned } from './accounts';
import { assertMediaOwned, promoteAssets } from './media';

/**
 * Publishing.
 *
 * One post header, N independent legs. A leg that fails never rolls back the
 * others; the post status is DERIVED from the legs.
 */

export type PostMode = 'now' | 'queue' | 'time' | 'draft';

export interface PostView {
  id: string;
  profileId: string;
  content: string | null;
  status: string;
  /** Channel-level audience for this post, e.g. LinkedIn PUBLIC/CONNECTIONS. */
  visibility: string | null;
  /** Platform-specific metadata, e.g. YouTube title/privacy/category. */
  options: Record<string, unknown>;
  scheduledFor: string | null;
  timezone: string | null;
  publishedAt: string | null;
  errorMessage: string | null;
  targets: PostTargetView[];
  media: PostMediaView[];
}

export interface PostTargetView {
  accountId: string;
  platform: string;
  status: string;
  platformUrl: string | null;
  errorMessage: string | null;
  warningCode: string | null;
  warningMessage: string | null;
  attempts: number;
  /** YouTube asynchronous state; null for other channels. */
  processingStatus: string | null;
  uploadStatus: string | null;
}

export interface PostMediaView {
  id: string;
  contentType: string;
  kind: string;
  url: string | null;
}

/**
 * Layer 3 of idempotency, per ACCOUNT: the same text is legitimate for two
 * different customers, so this can never be scoped to the profile.
 */
export async function findDuplicateTarget(
  accountId: string,
  contentHash: Buffer
): Promise<{ postId: string } | null> {
  const result = await db.execute(sql`
    SELECT pt.post_id
    FROM post_targets pt
    JOIN posts p ON p.id = pt.post_id
    WHERE pt.account_id = ${accountId}
      AND pt.content_hash = ${contentHash}
      AND p.created_at > now() - interval '24 hours'
      AND p.status <> 'cancelled'
    LIMIT 1
  `);

  // No match is the normal case, so read the array directly. `row()` throws a
  // 404 when empty, which made the first publish fail with "Not found".
  const found = rows<{ post_id: string }>(result)[0];
  return found ? { postId: found.post_id } : null;
}

export async function createPost(input: {
  scope: Scope;
  profileId: string;
  tenantId: string;
  content?: string;
  contentHash: Buffer;
  mode: PostMode;
  scheduledFor?: string;
  timezone?: string;
  /** Optional audience; channels that do not support one ignore it. */
  visibility?: string | null;
  /** Platform-specific metadata, e.g. YouTube title/privacy/category. */
  options?: Record<string, unknown>;
  mediaAssetIds?: string[];
  platforms: Array<{ accountId: string; platform: string }>;
}): Promise<PostView> {
  assertProfile(input.scope, input.profileId);

  if (input.platforms.length === 0) {
    throw new ConflictError('Select at least one connected account.');
  }
  const mediaAssetIds = input.mediaAssetIds ?? [];
  if (!input.content?.trim() && mediaAssetIds.length === 0) {
    throw new ConflictError('Add text or an image to the post.');
  }
  if (input.mode === 'time' && (!input.scheduledFor || !input.timezone)) {
    throw new ConflictError('An exact-time post needs both scheduledFor and timezone.');
  }

  // Ownership was validated by the caller before anything is dispatched.
  const accounts = input.platforms;

  const contentHash = input.contentHash;

  // A duplicate is success-with-a-link, not an error.
  for (const account of accounts) {
    const duplicate = await findDuplicateTarget(account.accountId, contentHash);
    if (duplicate) {
      return getPost(input.scope, duplicate.postId);
    }
  }

  if (mediaAssetIds.length > 0) {
    await assertMediaOwned(input.scope, mediaAssetIds);
  }

  const status =
    input.mode === 'draft'
      ? 'draft'
      : input.mode === 'now'
        ? 'pending'
        : 'scheduled';

  const created = await db.execute(sql`
    INSERT INTO posts (profile_id, tenant_id, content, content_hash, status,
                       scheduled_for, timezone, queue_id, visibility, options)
    VALUES (${input.profileId}, ${input.tenantId}, ${input.content ?? null}, ${contentHash},
            ${status}, ${input.scheduledFor ?? null}, ${input.timezone ?? null},
            ${input.mode === 'queue' ? await nextQueueId(input.profileId) : null},
            ${input.visibility ?? null},
            ${JSON.stringify(input.options ?? {})}::jsonb)
    RETURNING id
  `);
  const postId = row<{ id: string }>(created).id;

  for (const target of accounts) {
    await db.execute(sql`
      INSERT INTO post_targets (post_id, account_id, platform, status, content_hash)
      VALUES (${postId}, ${target.accountId}, ${target.platform}, 'pending', ${contentHash})
      ON CONFLICT (post_id, account_id) DO NOTHING
    `);
  }

  for (let position = 0; position < mediaAssetIds.length; position += 1) {
    await db.execute(sql`
      INSERT INTO post_media (post_id, asset_id, position)
      VALUES (${postId}, ${mediaAssetIds[position]}, ${position})
      ON CONFLICT (post_id, asset_id) DO NOTHING
    `);
  }
  if (mediaAssetIds.length > 0) await promoteAssets(input.scope, mediaAssetIds);

  return getPost(input.scope, postId);
}

/**
 * After a Bluesky reconnect, revive recent posts that only failed because the
 * stored session could not be refreshed. The app password is deliberately not
 * kept, so a rejected refresh token needs a fresh login; the content itself is
 * still valid.
 */
export async function retryBlueskyAuthFailures(accountId: string): Promise<string[]> {
  const result = await db.execute(sql`
    UPDATE post_targets pt
    SET status = 'pending',
        attempts = 0,
        error_message = NULL,
        warning_code = NULL,
        warning_message = NULL,
        next_attempt_at = NULL,
        updated_at = now()
    FROM posts p
    WHERE pt.post_id = p.id
      AND pt.account_id = ${accountId}
      AND pt.platform = 'bluesky'
      AND p.status IN ('partial', 'publishing')
      AND pt.status IN ('failed', 'pending')
      AND p.created_at > now() - interval '24 hours'
      AND (
        pt.error_message IS NULL
        OR pt.error_message ILIKE '%token%'
        OR pt.error_message ILIKE '%session%'
        OR pt.error_message ILIKE '%unreachable%'
      )
    RETURNING pt.post_id
  `);

  return [...new Set(rows<{ post_id: string }>(result).map((r) => r.post_id))];
}

async function nextQueueId(profileId: string): Promise<string | null> {
  const result = await db.execute(sql`
    SELECT id FROM queues WHERE profile_id = ${profileId} AND is_default = true LIMIT 1
  `);
  return rows<{ id: string }>(result)[0]?.id ?? null;
}

interface PostRow {
  id: string;
  profile_id: string;
  content: string | null;
  status: string;
  visibility: string | null;
  options: Record<string, unknown> | null;
  scheduled_for: string | null;
  timezone: string | null;
  published_at: string | null;
  error_message: string | null;
}

interface TargetRow {
  account_id: string;
  platform: string;
  status: string;
  platform_url: string | null;
  error_message: string | null;
  warning_code: string | null;
  warning_message: string | null;
  attempts: number;
  processing_status: string | null;
  upload_status: string | null;
}

export async function getPost(scope: Scope, postId: string): Promise<PostView> {
  const result = await db.execute(sql`
    SELECT id, profile_id, content, status, visibility, options, scheduled_for, timezone,
           published_at, error_message
    FROM posts
    WHERE id = ${postId} AND tenant_id = ${scope.tenantId}
    LIMIT 1
  `);

  const post = rows<PostRow>(result)[0];
  if (!post) throw new NotFoundError('Post not found.');

  assertProfile(scope, post.profile_id);

  const targets = await db.execute(sql`
    SELECT pt.account_id, pt.platform, pt.status, pt.platform_url, pt.error_message,
           pt.warning_code, pt.warning_message, pt.attempts, yv.processing_status, yv.upload_status
    FROM post_targets pt
    LEFT JOIN youtube_videos yv
      ON yv.post_id = pt.post_id AND yv.account_id = pt.account_id
    WHERE pt.post_id = ${postId}
    ORDER BY pt.platform
  `);

  const mediaResult = await db.execute(sql`
    SELECT pm.asset_id, ma.content_type, ma.kind, ma.public_url
    FROM post_media pm
    JOIN media_assets ma ON ma.id = pm.asset_id
    WHERE pm.post_id = ${postId}
    ORDER BY pm.position
  `);

  return {
    id: post.id,
    profileId: post.profile_id,
    content: post.content,
    status: post.status,
    visibility: post.visibility,
    options: post.options ?? {},
    scheduledFor: post.scheduled_for,
    timezone: post.timezone,
    publishedAt: post.published_at,
    errorMessage: post.error_message,
    media: rows<{
      asset_id: string;
      content_type: string;
      kind: string;
      public_url: string | null;
    }>(mediaResult).map((m) => ({
      id: m.asset_id,
      contentType: m.content_type,
      kind: m.kind,
      url: m.public_url,
    })),
    targets: rows<TargetRow>(targets).map((t) => ({
      accountId: t.account_id,
      platform: t.platform,
      status: t.status,
      platformUrl: t.platform_url,
      errorMessage: t.error_message,
      warningCode: t.warning_code,
      warningMessage: t.warning_message,
      attempts: t.attempts,
      processingStatus: t.processing_status,
      uploadStatus: t.upload_status,
    })),
  };
}

export async function listPosts(scope: Scope, profileId: string): Promise<PostView[]> {
  assertProfile(scope, profileId);

  const result = await db.execute(sql`
    SELECT id FROM posts
    WHERE profile_id = ${profileId} AND tenant_id = ${scope.tenantId}
    ORDER BY created_at DESC LIMIT 50
  `);

  return Promise.all(rows<{ id: string }>(result).map((r) => getPost(scope, r.id)));
}

/**
 * Post status is derived, never written by the UI. All legs ok → published;
 * some → partial; none → failed.
 */
export async function recomputePostStatus(postId: string): Promise<string> {
  const result = await db.execute(sql`
    SELECT
      count(*)::int AS total,
      count(*) FILTER (WHERE status = 'published')::int AS ok,
      count(*) FILTER (WHERE status = 'failed')::int AS failed,
      count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
      count(*) FILTER (WHERE status = 'deleted')::int AS deleted
    FROM post_targets WHERE post_id = ${postId}
  `);

  const counts = rows<{ total: number; ok: number; failed: number; cancelled: number; deleted: number }>(
    result
  )[0];
  if (!counts || counts.total === 0) return 'pending';

  let status: string;
  if (counts.ok === counts.total) status = 'published';
  else if (counts.failed === counts.total) status = 'failed';
  else if (counts.cancelled === counts.total) status = 'cancelled';
  else if (counts.ok > 0) status = 'partial';
  else status = 'publishing';

  await db.execute(sql`
    UPDATE posts
    SET status = ${status},
        published_at = CASE WHEN ${status} IN ('published', 'partial') THEN now() ELSE published_at END,
        updated_at = now()
    WHERE id = ${postId}
  `);

  return status;
}

export async function updateTargetStatus(input: {
  postId: string;
  accountId: string;
  status: string;
  platformPostRef?: string | null;
  platformUrl?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  warningCode?: string | null;
  warningMessage?: string | null;
  nextAttemptAt?: string | null;
}): Promise<void> {
  await db.execute(sql`
    UPDATE post_targets
    SET status = ${input.status},
        platform_post_ref = COALESCE(${input.platformPostRef ?? null}, platform_post_ref),
        platform_url = COALESCE(${input.platformUrl ?? null}, platform_url),
        error_code = ${input.errorCode ?? null},
        error_message = ${input.errorMessage ?? null},
        warning_code = ${input.warningCode ?? null},
        warning_message = ${input.warningMessage ?? null},
        next_attempt_at = ${input.nextAttemptAt ?? null},
        attempts = attempts + 1,
        published_at = CASE WHEN ${input.status} = 'published' THEN now() ELSE published_at END,
        updated_at = now()
    WHERE post_id = ${input.postId} AND account_id = ${input.accountId}
  `);
}

export interface DueLeg {
  postId: string;
  accountId: string;
  platform: string;
  /** The account's provider reference, e.g. "team:channel" / "guild:channel". */
  accountRef: string;
  content: string | null;
  /** Audience for channels that support one; null means the channel default. */
  visibility: string | null;
  /** Platform-specific post metadata. */
  options: Record<string, unknown>;
  scheduledFor: string | null;
  timezone: string | null;
  attempts: number;
}

/** The scheduler's only scan. */
export async function claimDueLegs(limit = 20): Promise<DueLeg[]> {
  const result = await db.execute(sql`
    WITH due AS (
      SELECT pt.post_id, pt.account_id
      FROM post_targets pt
      JOIN posts p ON p.id = pt.post_id
      WHERE pt.status = 'pending'
        AND pt.attempts < 5
        -- A pending leg can live on a post that is already publishing (all
        -- legs pending) or partial (some published). Those are retryable;
        -- otherwise a transient failure strands the leg forever.
        AND p.status IN ('pending', 'scheduled', 'publishing', 'partial')
        AND (p.scheduled_for IS NULL OR p.scheduled_for <= now())
        AND (pt.next_attempt_at IS NULL OR pt.next_attempt_at <= now())
      ORDER BY p.scheduled_for NULLS FIRST
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE post_targets pt
    SET status = 'publishing', updated_at = now()
    FROM due
    WHERE pt.post_id = due.post_id AND pt.account_id = due.account_id
    RETURNING pt.post_id, pt.account_id, pt.platform, pt.attempts,
              (SELECT content FROM posts WHERE id = pt.post_id) AS content,
              (SELECT visibility FROM posts WHERE id = pt.post_id) AS visibility,
              (SELECT options FROM posts WHERE id = pt.post_id) AS options,
              (SELECT scheduled_for FROM posts WHERE id = pt.post_id) AS scheduled_for,
              (SELECT timezone FROM posts WHERE id = pt.post_id) AS timezone,
              (SELECT platform_account_ref FROM accounts WHERE id = pt.account_id) AS account_ref
  `);

  return rows<{
    post_id: string;
    account_id: string;
    platform: string;
    account_ref: string;
    content: string | null;
    visibility: string | null;
    options: Record<string, unknown> | null;
    scheduled_for: string | null;
    timezone: string | null;
    attempts: number;
  }>(result).map((r) => ({
    postId: r.post_id,
    accountId: r.account_id,
    platform: r.platform,
    accountRef: r.account_ref,
    content: r.content,
    visibility: r.visibility,
    options: r.options ?? {},
    scheduledFor: r.scheduled_for,
    timezone: r.timezone,
    attempts: r.attempts,
  }));
}

export async function cancelPost(scope: Scope, postId: string): Promise<PostView> {
  await getPost(scope, postId);

  await db.execute(sql`
    UPDATE post_targets SET status = 'cancelled', updated_at = now()
    WHERE post_id = ${postId} AND status IN ('pending', 'publishing')
  `);
  await db.execute(sql`
    UPDATE posts SET status = 'cancelled', updated_at = now() WHERE id = ${postId}
  `);

  return getPost(scope, postId);
}

/** Queue slots are data, never hard-coded in the scheduler. */
export async function nextQueueSlot(profileId: string): Promise<string | null> {
  const result = await db.execute(sql`
    SELECT (now() + interval '1 hour')::timestamptz AS next_slot
    FROM queues WHERE profile_id = ${profileId} AND is_default = true LIMIT 1
  `);
  return rows<{ next_slot: string }>(result)[0]?.next_slot ?? null;
}
