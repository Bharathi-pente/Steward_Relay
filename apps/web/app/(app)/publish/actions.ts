'use server';

import { revalidatePath } from 'next/cache';
import {
  assertAccountsOwned,
  createPost,
  enqueue,
  findDuplicateTarget,
  hashContent,
  lookup,
  QUEUE_NAMES,
  store,
  storeUpload,
  storeVideoUpload,
} from '@relay/core';
import { requireSession } from '@/lib/session';

export interface PublishResult {
  ok: boolean;
  status?: string;
  existingPostId?: string;
  message?: string;
}

type PostMode = 'now' | 'queue' | 'time' | 'draft';

interface SubmitInput {
  content: string;
  accountIds: string[];
  mode: PostMode;
  scheduledFor?: string;
  timezone?: string;
  visibility?: string | null;
  options?: Record<string, unknown>;
  mediaAssetIds?: string[];
  hasVideo?: boolean;
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif']);
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const VIDEO_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);

function failure(error: unknown): PublishResult {
  return {
    ok: false,
    message: error instanceof Error ? error.message : 'Publish failed.',
  };
}

/**
 * Store an attached image (if any) and return its asset ids. Server actions
 * receive a File inside FormData, so no upload route is needed for the UI.
 */
async function storeFormImage(formData: FormData): Promise<string[]> {
  const file = formData.get('image');
  if (!(file instanceof File) || file.size === 0) return [];

  const contentType = (file.type || '').toLowerCase();
  if (!IMAGE_TYPES.has(contentType)) {
    throw new Error('Attach a JPEG, PNG or GIF image.');
  }
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error('Images must be 8 MB or smaller.');
  }

  const session = await requireSession();
  const asset = await storeUpload({
    tenantId: session.scope.tenantId,
    profileId: session.profileId ?? null,
    filename: file.name,
    contentType,
    bytes: Buffer.from(await file.arrayBuffer()),
  });

  return [asset.id];
}

/** Store the YouTube video attached to the composer. */
async function storeFormVideo(formData: FormData): Promise<string[]> {
  const file = formData.get('video');
  if (!(file instanceof File) || file.size === 0) return [];

  const contentType = (file.type || '').toLowerCase();
  if (!VIDEO_TYPES.has(contentType)) {
    throw new Error('Attach an MP4, MOV or WebM video.');
  }
  if (file.size > MAX_VIDEO_BYTES) {
    throw new Error('Videos must be 50 MB or smaller for this POC.');
  }

  const session = await requireSession();
  const asset = await storeVideoUpload({
    tenantId: session.scope.tenantId,
    profileId: session.profileId ?? null,
    filename: file.name,
    contentType,
    bytes: Buffer.from(await file.arrayBuffer()),
  });

  return [asset.id];
}

/**
 * The one publish path, shared by the generic composer and the LinkedIn card.
 *
 * Mirrors POST /v1/posts exactly, including the three idempotency layers — the
 * UI must not have a weaker contract than the API it wraps.
 */
async function submitPost(input: SubmitInput): Promise<PublishResult> {
  const session = await requireSession();
  if (!session.profileId) return { ok: false, message: 'No profile yet.' };

  try {
    const accounts = await assertAccountsOwned(session.scope, session.profileId, input.accountIds);

    if (accounts.some((account) => account.platform === 'linkedin') && input.content.length > 3000) {
      return {
        ok: false,
        message: 'LinkedIn allows 3000 characters. Shorten the post or deselect LinkedIn.',
      };
    }
    if (accounts.some((account) => account.platform === 'bluesky') && [...input.content].length > 300) {
      return {
        ok: false,
        message: 'Bluesky allows 300 characters. Shorten the post or deselect Bluesky.',
      };
    }
    const youtube = accounts.filter((account) => account.platform === 'youtube');
    if (youtube.length > 0) {
      const title = String(input.options?.title ?? '').trim();
      const privacy = String(input.options?.privacyStatus ?? 'private');
      const categoryId = String(input.options?.categoryId ?? '28');

      if (!input.hasVideo) {
        return { ok: false, message: 'YouTube needs an MP4, MOV or WebM video.' };
      }
      if (!title) return { ok: false, message: 'YouTube needs a title.' };
      if (title.length > 100) {
        return { ok: false, message: 'YouTube titles are limited to 100 characters.' };
      }
      if (input.content.length > 5000) {
        return { ok: false, message: 'YouTube descriptions are limited to 5000 characters.' };
      }
      if (!['private', 'unlisted', 'public'].includes(privacy)) {
        return { ok: false, message: 'Choose a valid YouTube privacy setting.' };
      }
      if (!/^\d+$/.test(categoryId)) {
        return { ok: false, message: 'YouTube category must be a numeric category id.' };
      }
    }

    if (
      !input.hasVideo &&
      !input.content &&
      (input.mediaAssetIds?.length ?? 0) > 0 &&
      accounts.some((account) => account.platform !== 'linkedin' && account.platform !== 'bluesky')
    ) {
      return { ok: false, message: 'Add text for channels that do not support image-only posts.' };
    }

    // Media ids are part of the fingerprint: two image-only posts are not the
    // same post just because both have empty text.
    // Only add the options fingerprint when there are options, so the 24h
    // duplicate guard keeps its existing meaning for ordinary text/image posts.
    const optionsFingerprint = Object.keys(input.options ?? {}).length
      ? JSON.stringify(input.options)
      : null;

    const contentHash = hashContent([
      input.content,
      ...(input.mediaAssetIds ?? []),
      ...(optionsFingerprint ? [optionsFingerprint] : []),
    ]);

    // Layer 1: the same key replays rather than creating a second post.
    const scopeKey = `posts-ui:${session.scope.tenantId}`;
    const key = `ui_${session.profileId}_${contentHash.toString('hex').slice(0, 16)}`;

    const replay = await lookup(scopeKey, key);
    if (replay.replayed) {
      return { ok: true, status: 'replayed' };
    }

    // Layer 3: identical content to the same account within 24h is success
    // with a link, never a silent double-post.
    for (const account of accounts) {
      const duplicate = await findDuplicateTarget(account.id, contentHash);
      if (duplicate) {
        return {
          ok: true,
          status: 'duplicate',
          existingPostId: duplicate.postId,
          message: 'This exact content was already posted or scheduled.',
        };
      }
    }

    const post = await createPost({
      scope: session.scope,
      profileId: session.profileId,
      tenantId: session.scope.tenantId,
      content: input.content,
      contentHash,
      mode: input.mode,
      scheduledFor: input.scheduledFor,
      timezone: input.timezone,
      visibility: input.visibility ?? null,
      options: input.options ?? {},
      mediaAssetIds: input.mediaAssetIds ?? [],
      platforms: accounts.map((a) => ({ accountId: a.id, platform: a.platform })),
    });

    await store(scopeKey, key, contentHash, { statusCode: 201, body: { id: post.id } });

    // Dispatch through the queue, not inline — the request path only records intent.
    if (input.mode === 'now') await enqueue(QUEUE_NAMES.dispatchPost, post.id);

    revalidatePath('/publish');
    return { ok: true, status: post.status };
  } catch (error) {
    return failure(error);
  }
}

export async function publishPost(formData: FormData): Promise<PublishResult> {
  const kind = String(formData.get('kind') ?? 'message');
  const content = String(formData.get('content') ?? '').trim();
  const accountIds = formData.getAll('accountIds').map(String).filter(Boolean);
  const mode = String(formData.get('mode') ?? 'now') as PostMode;
  const scheduledFor = String(formData.get('scheduledFor') ?? '') || undefined;
  const timezone = String(formData.get('timezone') ?? '') || undefined;
  const visibility = String(formData.get('visibility') ?? 'CONNECTIONS') === 'PUBLIC'
    ? 'PUBLIC'
    : 'CONNECTIONS';

  const options: Record<string, unknown> =
    kind === 'youtube'
      ? {
          title: String(formData.get('youtubeTitle') ?? '').trim(),
          privacyStatus: String(formData.get('privacyStatus') ?? 'private'),
          categoryId: String(formData.get('categoryId') ?? '28'),
          selfDeclaredMadeForKids: formData.get('madeForKids') === 'on',
        }
      : {};

  if (accountIds.length === 0) {
    return { ok: false, message: 'Select at least one connected account.' };
  }

  let mediaAssetIds: string[] = [];
  try {
    mediaAssetIds =
      kind === 'youtube' ? await storeFormVideo(formData) : await storeFormImage(formData);
  } catch (error) {
    return failure(error);
  }

  if (!content && mediaAssetIds.length === 0) {
    return {
      ok: false,
      message: kind === 'youtube' ? 'Attach an MP4, MOV or WebM video.' : 'Add text or an image.',
    };
  }
  if (mode === 'time' && (!scheduledFor || !timezone)) {
    return { ok: false, message: 'An exact-time post needs both a date and a timezone.' };
  }

  return submitPost({
    content,
    accountIds,
    mode,
    scheduledFor,
    timezone,
    visibility,
    options,
    mediaAssetIds,
    hasVideo: kind === 'youtube' && mediaAssetIds.length > 0,
  });
}

/**
 * YouTube video composer.
 *
 * A dedicated path because YouTube needs a video, a title and platform options,
 * none of which belong in the text composer. Upload stays asynchronous in the
 * worker; this action only records intent.
 */
export async function publishYouTube(formData: FormData): Promise<PublishResult> {
  const title = String(formData.get('youtubeTitle') ?? '').trim();
  const description = String(formData.get('content') ?? '').trim();
  const privacyStatus = String(formData.get('privacyStatus') ?? 'private');
  const categoryId = String(formData.get('categoryId') ?? '28').trim();
  const madeForKids = formData.get('madeForKids') === 'on';
  const accountIds = formData.getAll('accountIds').map(String).filter(Boolean);

  if (accountIds.length === 0) {
    return { ok: false, message: 'Connect a YouTube channel in Channels first.' };
  }
  if (!title) return { ok: false, message: 'YouTube needs a title.' };
  if (title.length > 100) {
    return { ok: false, message: 'YouTube titles are limited to 100 characters.' };
  }
  if (description.length > 5000) {
    return { ok: false, message: 'YouTube descriptions are limited to 5000 characters.' };
  }
  if (!['private', 'unlisted', 'public'].includes(privacyStatus)) {
    return { ok: false, message: 'Choose a valid YouTube privacy setting.' };
  }
  if (!/^\d+$/.test(categoryId)) {
    return { ok: false, message: 'YouTube category must be a numeric category id.' };
  }

  let mediaAssetIds: string[] = [];
  try {
    mediaAssetIds = await storeFormVideo(formData);
  } catch (error) {
    return failure(error);
  }
  if (mediaAssetIds.length === 0) {
    return { ok: false, message: 'Attach an MP4, MOV or WebM video.' };
  }

  return submitPost({
    content: description,
    accountIds,
    mode: 'now',
    options: {
      title,
      privacyStatus,
      categoryId,
      selfDeclaredMadeForKids: madeForKids,
    },
    mediaAssetIds,
    hasVideo: true,
  });
}
