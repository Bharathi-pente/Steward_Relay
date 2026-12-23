'use server';

import { revalidatePath } from 'next/cache';
import {
  assertAccountsOwned,
  createPost,
  enqueue,
  findDuplicateTarget,
  getAsset,
  hashContent,
  lookup,
  QUEUE_NAMES,
  store,
  storeDocumentUpload,
  storeUpload,
  storeVideoUpload,
} from '@relay/core';
import { resolve, sanitizeBloggerHtml } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { validateFacebookTagOptions } from '@/lib/facebook-tags';
import {
  FACEBOOK_VIDEO_BYTES,
  FACEBOOK_VIDEO_TITLE_LIMIT,
  facebookVideoContentType,
  validateFacebookVideoOptions,
} from '@/lib/facebook-video';
import { zonedDateTimeToUtc } from '@/lib/schedule';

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

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const LINKEDIN_IMAGE_BYTES = 8 * 1024 * 1024;
const INSTAGRAM_IMAGE_BYTES = 8 * 1024 * 1024;
const INSTAGRAM_VIDEO_BYTES = 50 * 1024 * 1024;
const INSTAGRAM_MAX_IMAGES = 10;
const INSTAGRAM_CAPTION_LIMIT = 2200;
const THREADS_TEXT_LIMIT = 500;
const THREADS_MAX_MEDIA = 20;
const THREADS_IMAGE_BYTES = 8 * 1024 * 1024;
const THREADS_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_MEDIA_BYTES = 50 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif']);
const CHANNEL_LABELS: Record<string, string> = {
  linkedin: 'LinkedIn',
  bluesky: 'Bluesky',
  telegram: 'Telegram',
  slack: 'Slack',
  discord: 'Discord',
  youtube: 'YouTube',
  whatsapp: 'WhatsApp',
  imessage: 'iMessage',
  line: 'LINE',
  instagram: 'Instagram',
  threads: 'Threads',
};
const BLOGGER_TITLE_LIMIT = 200;
const BLOGGER_LABEL_LIMIT = 20;
const BLOGGER_LABEL_CHAR_LIMIT = 200;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const VIDEO_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);

function failure(error: unknown): PublishResult {
  return {
    ok: false,
    message: error instanceof Error ? error.message : 'Publish failed.',
  };
}

/**
 * Store attached media (images or one LinkedIn PDF) and return asset ids.
 * Server actions receive File objects inside FormData, so no upload route is
 * needed for the UI.
 */
async function storeFormMedia(formData: FormData, kind: string): Promise<string[]> {
  const files = formData
    .getAll('image')
    .filter((value): value is File => value instanceof File && value.size > 0);
  if (files.length === 0) return [];

  const pdfs = files.filter((file) => (file.type || '').toLowerCase() === 'application/pdf');
  if (pdfs.length > 0) {
    if (kind !== 'linkedin') {
      throw new Error('PDF carousels are only supported for LinkedIn posts.');
    }
    if (files.length > 1) {
      throw new Error('Attach either images or one PDF carousel, not both.');
    }
    const pdf = pdfs[0]!;
    if (pdf.size > MAX_PDF_BYTES) {
      throw new Error('PDF carousels must be 50 MB or smaller for this POC.');
    }
    const session = await requireSession();
    const asset = await storeDocumentUpload({
      tenantId: session.scope.tenantId,
      profileId: session.profileId ?? null,
      filename: pdf.name,
      contentType: 'application/pdf',
      bytes: Buffer.from(await pdf.arrayBuffer()),
    });
    return [asset.id];
  }

  const maxFiles = kind === 'instagram' ? INSTAGRAM_MAX_IMAGES : 20;
  if (files.length > maxFiles) {
    throw new Error(
      kind === 'instagram'
        ? `Instagram supports up to ${INSTAGRAM_MAX_IMAGES} images per post.`
        : 'Attach up to 20 images.'
    );
  }
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > MAX_TOTAL_MEDIA_BYTES) {
    throw new Error('Attachments can total at most 50 MB for this POC.');
  }
  const maxImageBytes =
    kind === 'linkedin'
      ? LINKEDIN_IMAGE_BYTES
      : kind === 'instagram'
        ? INSTAGRAM_IMAGE_BYTES
        : MAX_IMAGE_BYTES;

  const session = await requireSession();
  const ids: string[] = [];
  for (const file of files) {
    const contentType = (file.type || '').toLowerCase();
    if (kind === 'instagram') {
      if (contentType !== 'image/jpeg' && contentType !== 'image/jpg') {
        throw new Error('Instagram accepts JPEG images only.');
      }
    } else if (!IMAGE_TYPES.has(contentType)) {
      throw new Error('Attach JPEG, PNG or GIF images.');
    }
    if (file.size > maxImageBytes) {
      throw new Error(
        kind === 'instagram'
          ? 'Instagram images must be 8 MB or smaller.'
          : `Images must be ${Math.round(maxImageBytes / (1024 * 1024))} MB or smaller.`
      );
    }
    const asset = await storeUpload({
      tenantId: session.scope.tenantId,
      profileId: session.profileId ?? null,
      filename: file.name,
      contentType,
      bytes: Buffer.from(await file.arrayBuffer()),
    });
    ids.push(asset.id);
  }
  return ids;
}

/** Store an optional YouTube custom thumbnail (JPEG/PNG, up to 2 MB). */
async function storeFormThumbnail(formData: FormData): Promise<string[]> {
  const file = formData.get('thumbnail');
  if (!(file instanceof File) || file.size === 0) return [];

  const contentType = (file.type || '').toLowerCase();
  if (!['image/jpeg', 'image/png'].includes(contentType)) {
    throw new Error('YouTube thumbnails must be JPEG or PNG.');
  }
  if (file.size > 2 * 1024 * 1024) {
    throw new Error('YouTube thumbnails must be 2 MB or smaller.');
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
    const bloggerAccounts = accounts.filter((account) => account.platform === 'blogger');
    if (bloggerAccounts.length > 0) {
      if (bloggerAccounts.length !== accounts.length) {
        return { ok: false, message: 'Publish Blogger articles separately from other channels.' };
      }
      const title = String(input.options?.title ?? '').trim();
      const labels = Array.isArray(input.options?.labels)
        ? (input.options.labels as unknown[]).map((label) => String(label).trim()).filter(Boolean)
        : [];
      if (!title) return { ok: false, message: 'Blogger needs a title.' };
      if (title.length > BLOGGER_TITLE_LIMIT) {
        return { ok: false, message: `Blogger titles are limited to ${BLOGGER_TITLE_LIMIT} characters.` };
      }
      if (!input.content.trim()) return { ok: false, message: 'Blogger needs article content.' };
      if (!sanitizeBloggerHtml(input.content)) {
        return { ok: false, message: 'Blogger article content is empty after removing unsafe HTML.' };
      }
      if (labels.length > BLOGGER_LABEL_LIMIT) {
        return { ok: false, message: `Blogger allows up to ${BLOGGER_LABEL_LIMIT} labels.` };
      }
      if (labels.some((label) => label.length > BLOGGER_LABEL_CHAR_LIMIT)) {
        return {
          ok: false,
          message: `Each Blogger label is limited to ${BLOGGER_LABEL_CHAR_LIMIT} characters.`,
        };
      }
    }
    const mastodonAccounts = accounts.filter((account) => account.platform === 'mastodon');
    if (mastodonAccounts.length > 0) {
      if (mastodonAccounts.length !== accounts.length) {
        return { ok: false, message: 'Publish Mastodon posts separately from other channels.' };
      }
      const visibility = String(input.options?.visibility ?? 'public');
      if (!['public', 'unlisted', 'private'].includes(visibility)) {
        return {
          ok: false,
          message: 'Mastodon visibility must be public, unlisted or private.',
        };
      }
      const spoilerText = String(input.options?.spoilerText ?? '');
      if (spoilerText.length > 500) {
        return { ok: false, message: 'Mastodon content warnings are limited to 500 characters.' };
      }
      if (!input.content.trim()) {
        return { ok: false, message: 'Mastodon needs text to publish.' };
      }
      for (const account of mastodonAccounts) {
        const caps = account.capabilities as { mastodon?: { maxCharacters?: number } };
        const maxCharacters = Number(caps.mastodon?.maxCharacters ?? 500) || 500;
        if ([...input.content].length > maxCharacters) {
          return {
            ok: false,
            message: `${account.displayName ?? 'This Mastodon instance'} allows ${maxCharacters} characters.`,
          };
        }
      }
    }
    const facebookAccounts = accounts.filter((account) => account.platform === 'facebook');
    if (facebookAccounts.length > 0) {
      if (facebookAccounts.length !== accounts.length) {
        return { ok: false, message: 'Publish Facebook Page posts separately from other channels.' };
      }
      const link = String(input.options?.link ?? '').trim();
      if (link) {
        try {
          const url = new URL(link);
          if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('scheme');
        } catch {
          return { ok: false, message: 'Enter a valid http or https link for Facebook.' };
        }
      }
      if ([...input.content].length > 63206) {
        return { ok: false, message: 'Facebook posts are limited to 63206 characters.' };
      }
      if (!input.content.trim() && (input.mediaAssetIds?.length ?? 0) === 0) {
        return { ok: false, message: 'Facebook needs text, a link or images to publish.' };
      }
      if (link && (input.mediaAssetIds?.length ?? 0) > 0) {
        return {
          ok: false,
          message: 'Facebook link posts cannot include video or image attachments.',
        };
      }
      if (input.hasVideo) {
        const ids = input.mediaAssetIds ?? [];
        if (ids.length !== 1) {
          return { ok: false, message: 'Facebook video posts need exactly one MP4 or MOV video.' };
        }
        const asset = await getAsset(session.scope, ids[0]!);
        const type = facebookVideoContentType({ type: asset.contentType });
        if (asset.kind !== 'video' || !type) {
          return { ok: false, message: 'Facebook accepts MP4 or MOV videos only.' };
        }
        if (asset.bytes > FACEBOOK_VIDEO_BYTES) {
          return { ok: false, message: 'Facebook videos must be 50 MB or smaller for this POC.' };
        }
        if (input.options?.facebookTags !== undefined || input.options?.placeId !== undefined) {
          const hasTags =
            typeof input.options?.facebookTags === 'string'
              ? input.options.facebookTags.trim().length > 0
              : Array.isArray(input.options?.facebookTags) && input.options.facebookTags.length > 0;
          const hasPlace = String(input.options?.placeId ?? '').trim().length > 0;
          if (hasTags || hasPlace) {
            return {
              ok: false,
              message: 'People tags and Location are not supported on Facebook video posts.',
            };
          }
        }
        const videoOptions = validateFacebookVideoOptions(input.options);
        if (!videoOptions.ok) {
          return { ok: false, message: videoOptions.error ?? 'Invalid Facebook video options.' };
        }
      } else {
        const tagCheck = validateFacebookTagOptions({
          tags: input.options?.facebookTags,
          placeId: input.options?.placeId,
          hasImages: (input.mediaAssetIds?.length ?? 0) > 0,
        });
        if (!tagCheck.ok) {
          return { ok: false, message: tagCheck.error ?? 'Invalid Facebook tag options.' };
        }
      }
    }
    const instagramAccounts = accounts.filter((account) => account.platform === 'instagram');
    if (instagramAccounts.length > 0) {
      if (instagramAccounts.length !== accounts.length) {
        return { ok: false, message: 'Publish Instagram posts separately from other channels.' };
      }
      if ([...input.content].length > INSTAGRAM_CAPTION_LIMIT) {
        return {
          ok: false,
          message: `Instagram captions are limited to ${INSTAGRAM_CAPTION_LIMIT} characters.`,
        };
      }
      const ids = input.mediaAssetIds ?? [];
      if (ids.length === 0) {
        return {
          ok: false,
          message: 'Instagram needs JPEG images or one MP4/MOV Reel video to publish.',
        };
      }
      if (input.hasVideo) {
        if (ids.length !== 1) {
          return { ok: false, message: 'Attach one MP4 or MOV video per Instagram Reel.' };
        }
        const asset = await getAsset(session.scope, ids[0]!);
        const type = (asset.contentType ?? '').toLowerCase();
        if (
          asset.kind !== 'video' ||
          (type !== 'video/mp4' && type !== 'video/quicktime')
        ) {
          return { ok: false, message: 'Instagram Reels accept MP4 or MOV video only.' };
        }
        if (asset.bytes > INSTAGRAM_VIDEO_BYTES) {
          return {
            ok: false,
            message: 'Instagram Reels videos must be 50 MB or smaller for this POC.',
          };
        }
      } else {
        if (ids.length > INSTAGRAM_MAX_IMAGES) {
          return {
            ok: false,
            message: `Instagram supports up to ${INSTAGRAM_MAX_IMAGES} images per post.`,
          };
        }
        for (const id of ids) {
          const asset = await getAsset(session.scope, id);
          const type = (asset.contentType ?? '').toLowerCase();
          if (asset.kind !== 'image' || (type !== 'image/jpeg' && type !== 'image/jpg')) {
            return { ok: false, message: 'Instagram accepts JPEG images only.' };
          }
          if (asset.bytes > INSTAGRAM_IMAGE_BYTES) {
            return { ok: false, message: 'Instagram images must be 8 MB or smaller.' };
          }
        }
      }
    }

    const threadsAccounts = accounts.filter((account) => account.platform === 'threads');
    if (threadsAccounts.length > 0) {
      if (threadsAccounts.length !== accounts.length) {
        return { ok: false, message: 'Publish Threads posts separately from other channels.' };
      }
      if ([...input.content].length > THREADS_TEXT_LIMIT) {
        return {
          ok: false,
          message: `Threads posts are limited to ${THREADS_TEXT_LIMIT} characters.`,
        };
      }
      const ids = input.mediaAssetIds ?? [];
      if (ids.length === 0 && !input.content.trim()) {
        return { ok: false, message: 'Threads needs text or media to publish.' };
      }
      if (ids.length > THREADS_MAX_MEDIA) {
        return {
          ok: false,
          message: `Threads allows up to ${THREADS_MAX_MEDIA} media items per post.`,
        };
      }
      let videoCount = 0;
      if (ids.length > 0) {
        const assets = [];
        for (const id of ids) assets.push(await getAsset(session.scope, id));
        for (const asset of assets) {
          const type = (asset.contentType ?? '').toLowerCase();
          if (asset.kind === 'image' && (type === 'image/jpeg' || type === 'image/jpg' || type === 'image/png')) {
            if (asset.bytes > THREADS_IMAGE_BYTES) {
              return { ok: false, message: 'Threads images must be 8 MB or smaller.' };
            }
            continue;
          }
          if (asset.kind === 'video' && (type === 'video/mp4' || type === 'video/quicktime')) {
            videoCount += 1;
            if (asset.bytes > THREADS_VIDEO_BYTES) {
              return { ok: false, message: 'Threads videos must be 50 MB or smaller for this POC.' };
            }
            continue;
          }
          return {
            ok: false,
            message: 'Threads accepts JPEG/PNG images or MP4/MOV video only (no PDFs).',
          };
        }
        if (videoCount > 1) {
          return { ok: false, message: 'Threads supports one video per post in Relay.' };
        }
        if (videoCount === 1 && assets.length > 1) {
          return {
            ok: false,
            message: 'Threads carousels support images only in Relay; publish a video by itself.',
          };
        }
      }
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
      const tags = Array.isArray(input.options?.tags)
        ? (input.options.tags as unknown[]).map((tag) => String(tag))
        : [];
      if (tags.reduce((sum, tag) => sum + tag.length, 0) > 500) {
        return { ok: false, message: 'YouTube tags are limited to 500 characters in total.' };
      }
      const playlistMode = String(input.options?.playlistMode ?? 'none');
      const playlistTitle = String(input.options?.playlistTitle ?? '').trim();
      const playlistId = String(input.options?.playlistId ?? '').trim();
      const playlistPrivacy = String(input.options?.playlistPrivacyStatus ?? 'private');
      if (playlistMode === 'new') {
        if (!playlistTitle) return { ok: false, message: 'A new playlist needs a title.' };
        if (playlistTitle.length > 150) {
          return { ok: false, message: 'Playlist titles are limited to 150 characters.' };
        }
        if (!['private', 'unlisted', 'public'].includes(playlistPrivacy)) {
          return { ok: false, message: 'Choose a valid playlist privacy setting.' };
        }
      }
      if (playlistMode === 'existing' && !/^[A-Za-z0-9_-]{8,64}$/.test(playlistId)) {
        return { ok: false, message: 'Enter a valid YouTube playlist ID.' };
      }
      const license = String(input.options?.license ?? 'youtube');
      if (!['youtube', 'creativeCommon'].includes(license)) {
        return { ok: false, message: 'YouTube license must be standard or Creative Commons.' };
      }
      const publishAt = String(input.options?.publishAt ?? '').trim();
      if (publishAt && (Number.isNaN(new Date(publishAt).getTime()) || privacy !== 'private')) {
        return { ok: false, message: 'Scheduled YouTube videos must be private with a valid time.' };
      }
      const localizations = input.options?.localizations;
      if (
        localizations &&
        typeof localizations === 'object' &&
        Object.keys(localizations as Record<string, unknown>).length > 0 &&
        !String(input.options?.defaultLanguage ?? '').trim()
      ) {
        return { ok: false, message: 'Set a default language when adding localized metadata.' };
      }
    }

    if (!input.hasVideo && (input.mediaAssetIds?.length ?? 0) > 0) {
      const assets = [];
      for (const assetId of input.mediaAssetIds ?? []) {
        assets.push(await getAsset(session.scope, assetId));
      }
      const images = assets.filter((asset) =>
        (asset.contentType ?? '').toLowerCase().startsWith('image/')
      );
      const documents = assets.filter((asset) => asset.kind === 'document');

      if (documents.length > 0) {
        if (documents.length > 1) {
          return { ok: false, message: 'Attach one PDF carousel per post.' };
        }
        if (images.length > 0) {
          return { ok: false, message: 'Attach either images or one PDF carousel, not both.' };
        }
        if (accounts.some((account) => account.platform !== 'linkedin')) {
          return { ok: false, message: 'PDF carousels are only supported for LinkedIn.' };
        }
      }

      if (images.length > 0) {
        for (const account of accounts) {
          const media = resolve(account.platform).capabilities.media;
          const label = CHANNEL_LABELS[account.platform] ?? account.platform;
          if (!media.images || media.maxItems <= 0) continue;
          if (images.length > media.maxItems) {
            return {
              ok: false,
              message: `${label} allows up to ${media.maxItems} image${media.maxItems === 1 ? '' : 's'} per post.`,
            };
          }
          const maxBytes =
            account.platform === 'linkedin' ? LINKEDIN_IMAGE_BYTES : media.maxBytes;
          if (images.some((asset) => asset.bytes > maxBytes)) {
            return {
              ok: false,
              message: `${label} images must be ${Math.round(maxBytes / (1024 * 1024))} MB or smaller.`,
            };
          }
        }

        if (
          !input.content &&
          accounts.some((account) => {
            const media = resolve(account.platform).capabilities.media;
            return !media.images || media.maxItems <= 0;
          })
        ) {
          return {
            ok: false,
            message: 'Add text for channels that do not support image-only posts.',
          };
        }
      }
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
      kind === 'youtube' ? await storeFormVideo(formData) : await storeFormMedia(formData, kind);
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

const MAX_FACEBOOK_PDF_BYTES = 20 * 1024 * 1024;
const MAX_FACEBOOK_PDF_PAGES = 10;

/** Render a PDF into JPEG page images and store them as Facebook media assets. */
async function storeFacebookPdf(file: File): Promise<string[]> {
  if (file.size > MAX_FACEBOOK_PDF_BYTES) {
    throw new Error('Facebook PDFs must be 20 MB or smaller.');
  }
  const session = await requireSession();
  const buffer = Buffer.from(await file.arrayBuffer());
  const dataUrl = `data:application/pdf;base64,${buffer.toString('base64')}`;

  const { pdf } = await import('pdf-to-img');
  let document: Awaited<ReturnType<typeof pdf>>;
  try {
    document = await pdf(dataUrl, { scale: 1.5, format: 'jpg' });
  } catch (error) {
    throw new Error(
      `Could not read this PDF: ${(error as Error).message || 'invalid or encrypted PDF'}.`
    );
  }

  try {
    if (document.length === 0) throw new Error('The PDF has no pages.');
    if (document.length > MAX_FACEBOOK_PDF_PAGES) {
      throw new Error(
        `This PDF has ${document.length} pages. Facebook Page carousel posts support up to ${MAX_FACEBOOK_PDF_PAGES} page images; shorten the PDF or split it.`
      );
    }

    const ids: string[] = [];
    let pageNumber = 0;
    for await (const image of document) {
      pageNumber += 1;
      if (pageNumber > MAX_FACEBOOK_PDF_PAGES) break;
      if (image.length > 10 * 1024 * 1024) {
        throw new Error(`PDF page ${pageNumber} rendered larger than 10 MB.`);
      }
      const asset = await storeUpload({
        tenantId: session.scope.tenantId,
        profileId: session.profileId ?? null,
        filename: `facebook-carousel-page-${pageNumber}.jpg`,
        contentType: 'image/jpeg',
        bytes: Buffer.from(image),
      });
      ids.push(asset.id);
    }
    if (ids.length === 0) throw new Error('The PDF produced no page images.');
    return ids;
  } finally {
    try {
      document.destroy();
    } catch {
      // ignore cleanup failures
    }
  }
}

/** Facebook Page composer: message, optional link, images or PDF-to-carousel. */
export async function publishFacebook(formData: FormData): Promise<PublishResult> {
  const content = String(formData.get('content') ?? '').trim();
  const link = String(formData.get('link') ?? '').trim();
  const accountIds = formData.getAll('accountIds').map(String).filter(Boolean);
  const modeRaw = String(formData.get('mode') ?? 'now');
  const mode: PostMode =
    modeRaw === 'time' ? 'time' : modeRaw === 'draft' ? 'draft' : 'now';
  const scheduledFor = String(formData.get('scheduledFor') ?? '') || undefined;
  const timezone = String(formData.get('timezone') ?? '') || undefined;

  if (accountIds.length === 0) {
    return { ok: false, message: 'Select at least one Facebook Page.' };
  }
  if ([...content].length > 63206) {
    return { ok: false, message: 'Facebook posts are limited to 63206 characters.' };
  }
  if (link) {
    try {
      const url = new URL(link);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('scheme');
    } catch {
      return { ok: false, message: 'Enter a valid http or https link for Facebook.' };
    }
  }

  let scheduledIso = scheduledFor;
  if (mode === 'time') {
    if (!scheduledFor || !timezone) {
      return { ok: false, message: 'Scheduled posts need both a date and a timezone.' };
    }
    const converted = zonedDateTimeToUtc(scheduledFor, timezone);
    if (!converted) {
      return {
        ok: false,
        message: 'Enter a valid schedule date/time and timezone (for example Asia/Kolkata).',
      };
    }
    if (new Date(converted).getTime() <= Date.now()) {
      return { ok: false, message: 'The scheduled time must be in the future.' };
    }
    scheduledIso = converted;
  }

  const files = formData
    .getAll('image')
    .filter((value): value is File => value instanceof File && value.size > 0);
  const videoFiles = formData
    .getAll('video')
    .filter((value): value is File => value instanceof File && value.size > 0);
  const pdfFiles = files.filter(
    (file) =>
      (file.type || '').toLowerCase() === 'application/pdf' ||
      file.name.toLowerCase().endsWith('.pdf')
  );

  if (videoFiles.length > 1) {
    return { ok: false, message: 'Attach one MP4 or MOV video per Facebook post.' };
  }
  if (videoFiles.length === 1 && files.length > 0) {
    return { ok: false, message: 'Attach either one video OR images/PDF, not both.' };
  }
  const hasVideo = videoFiles.length === 1;
  if (hasVideo && link) {
    return { ok: false, message: 'Facebook video posts cannot include a link.' };
  }

  const rawVideoType = String(formData.get('facebookVideoType') ?? 'video').trim().toLowerCase() || 'video';
  if (hasVideo && rawVideoType !== 'video' && rawVideoType !== 'reel') {
    return { ok: false, message: 'Choose Page video or Reel for Facebook video posts.' };
  }
  const videoType = rawVideoType === 'reel' ? 'reel' : 'video';
  const videoTitle = hasVideo ? String(formData.get('facebookVideoTitle') ?? '').trim() : '';
  if ([...videoTitle].length > FACEBOOK_VIDEO_TITLE_LIMIT) {
    return {
      ok: false,
      message: `Facebook video titles must be ${FACEBOOK_VIDEO_TITLE_LIMIT} characters or fewer.`,
    };
  }
  const videoAiGenerated =
    hasVideo && videoType === 'reel' && formData.get('facebookAiGenerated') === 'on';

  let mediaAssetIds: string[] = [];
  try {
    if (hasVideo) {
      const video = videoFiles[0]!;
      const contentType = facebookVideoContentType(video);
      if (!contentType) throw new Error('Facebook accepts MP4 or MOV videos only.');
      if (video.size > FACEBOOK_VIDEO_BYTES) {
        throw new Error('Facebook videos must be 50 MB or smaller for this POC.');
      }
      const session = await requireSession();
      const asset = await storeVideoUpload({
        tenantId: session.scope.tenantId,
        profileId: session.profileId ?? null,
        filename: video.name,
        contentType,
        bytes: Buffer.from(await video.arrayBuffer()),
      });
      mediaAssetIds = [asset.id];
    } else if (pdfFiles.length > 0) {
      if (files.length > 1) {
        throw new Error('Attach either one PDF or images, not both.');
      }
      mediaAssetIds = await storeFacebookPdf(pdfFiles[0]!);
    } else {
      mediaAssetIds = await storeFormMedia(formData, 'facebook');
    }
  } catch (error) {
    return failure(error);
  }

  if (!content && mediaAssetIds.length === 0 && !link) {
    return { ok: false, message: 'Facebook needs text, a link, images or a video to publish.' };
  }
  if (link && mediaAssetIds.length > 0) {
    return { ok: false, message: 'Facebook link posts cannot include video or image attachments.' };
  }

  const placeIdRaw = String(formData.get('placeId') ?? '').trim();
  const facebookTagsRaw = String(formData.get('facebookTags') ?? '');
  const tagCheck = validateFacebookTagOptions({
    tags: facebookTagsRaw,
    placeId: placeIdRaw,
    hasImages: !hasVideo && mediaAssetIds.length > 0,
  });
  if (!tagCheck.ok) {
    return { ok: false, message: tagCheck.error ?? 'Invalid Facebook tag options.' };
  }
  if (hasVideo && (tagCheck.tags.length > 0 || tagCheck.placeId)) {
    return {
      ok: false,
      message: 'People tags and Location are not supported on Facebook video posts.',
    };
  }

  const options: Record<string, unknown> = {};
  if (hasVideo) {
    options.videoType = videoType;
    if (videoTitle) options.title = videoTitle;
    if (videoAiGenerated) options.isAiGenerated = true;
  } else {
    if (link) options.link = link;
    if (tagCheck.placeId) options.placeId = tagCheck.placeId;
    if (tagCheck.tags.length > 0) options.facebookTags = tagCheck.tags;
  }

  return submitPost({
    content,
    accountIds,
    mode,
    scheduledFor: mode === 'time' ? scheduledIso : undefined,
    timezone: mode === 'time' ? timezone : undefined,
    options,
    mediaAssetIds,
    hasVideo,
  });
}

/**
 * Instagram composer: caption + 1–10 JPEG images. One image is a feed photo;
 * two or more become a carousel. Posts now or via Relay's scheduler.
 */
export async function publishInstagram(formData: FormData): Promise<PublishResult> {
  const content = String(formData.get('content') ?? '').trim();
  const accountIds = formData.getAll('accountIds').map(String).filter(Boolean);
  const modeRaw = String(formData.get('mode') ?? 'now');
  const mode: PostMode = modeRaw === 'time' ? 'time' : 'now';
  const scheduledFor = String(formData.get('scheduledFor') ?? '') || undefined;
  const timezone = String(formData.get('timezone') ?? '') || undefined;

  if (accountIds.length === 0) {
    return { ok: false, message: 'Select at least one Instagram account.' };
  }
  if ([...content].length > INSTAGRAM_CAPTION_LIMIT) {
    return {
      ok: false,
      message: `Instagram captions are limited to ${INSTAGRAM_CAPTION_LIMIT} characters.`,
    };
  }

  let scheduledIso = scheduledFor;
  if (mode === 'time') {
    if (!scheduledFor || !timezone) {
      return { ok: false, message: 'Scheduled posts need both a date and a timezone.' };
    }
    const converted = zonedDateTimeToUtc(scheduledFor, timezone);
    if (!converted) {
      return {
        ok: false,
        message: 'Enter a valid schedule date/time and timezone (for example Asia/Kolkata).',
      };
    }
    if (new Date(converted).getTime() <= Date.now()) {
      return { ok: false, message: 'The scheduled time must be in the future.' };
    }
    scheduledIso = converted;
  }

  const imageFiles = formData
    .getAll('image')
    .filter((value): value is File => value instanceof File && value.size > 0);
  const videoFiles = formData
    .getAll('video')
    .filter((value): value is File => value instanceof File && value.size > 0);
  if (imageFiles.length > 0 && videoFiles.length > 0) {
    return {
      ok: false,
      message: 'Attach either images/carousel or one Reel video, not both.',
    };
  }
  if (videoFiles.length > 1) {
    return { ok: false, message: 'Attach one MP4 or MOV video per Instagram Reel.' };
  }

  let mediaAssetIds: string[] = [];
  let hasVideo = false;
  try {
    if (videoFiles.length === 1) {
      const video = videoFiles[0]!;
      const type = (video.type || '').toLowerCase();
      if (type !== 'video/mp4' && type !== 'video/quicktime') {
        return { ok: false, message: 'Instagram Reels accept MP4 or MOV video only.' };
      }
      if (video.size > INSTAGRAM_VIDEO_BYTES) {
        return {
          ok: false,
          message: 'Instagram Reels videos must be 50 MB or smaller for this POC.',
        };
      }
      mediaAssetIds = await storeFormVideo(formData);
      hasVideo = true;
    } else {
      mediaAssetIds = await storeFormMedia(formData, 'instagram');
    }
  } catch (error) {
    return failure(error);
  }
  if (mediaAssetIds.length === 0) {
    return {
      ok: false,
      message: 'Instagram needs at least one JPEG image or one MP4/MOV Reel video.',
    };
  }
  if (!hasVideo && mediaAssetIds.length > INSTAGRAM_MAX_IMAGES) {
    return {
      ok: false,
      message: `Instagram supports up to ${INSTAGRAM_MAX_IMAGES} images per post.`,
    };
  }

  return submitPost({
    content,
    accountIds,
    mode,
    scheduledFor: mode === 'time' ? scheduledIso : undefined,
    timezone: mode === 'time' ? timezone : undefined,
    options: {},
    mediaAssetIds,
    hasVideo,
  });
}

/** Threads composer: text + ordered images (carousel) or one MP4/MOV video. */
export async function publishThreads(formData: FormData): Promise<PublishResult> {
  const content = String(formData.get('content') ?? '').trim();
  const accountIds = formData.getAll('accountIds').map(String).filter(Boolean);
  const modeRaw = String(formData.get('mode') ?? 'now');
  const mode: PostMode =
    modeRaw === 'time' ? 'time' : modeRaw === 'draft' ? 'draft' : 'now';
  const scheduledFor = String(formData.get('scheduledFor') ?? '') || undefined;
  const timezone = String(formData.get('timezone') ?? '') || undefined;

  if (accountIds.length === 0) {
    return { ok: false, message: 'Select at least one Threads profile.' };
  }
  if ([...content].length > THREADS_TEXT_LIMIT) {
    return {
      ok: false,
      message: `Threads posts are limited to ${THREADS_TEXT_LIMIT} characters.`,
    };
  }

  let scheduledIso = scheduledFor;
  if (mode === 'time') {
    if (!scheduledFor || !timezone) {
      return { ok: false, message: 'Scheduled posts need both a date and a timezone.' };
    }
    const converted = zonedDateTimeToUtc(scheduledFor, timezone);
    if (!converted) {
      return {
        ok: false,
        message: 'Enter a valid schedule date/time and timezone (for example Asia/Kolkata).',
      };
    }
    if (new Date(converted).getTime() <= Date.now()) {
      return { ok: false, message: 'The scheduled time must be in the future.' };
    }
    scheduledIso = converted;
  }

  const files = formData
    .getAll('media')
    .filter((value): value is File => value instanceof File && value.size > 0);
  if (files.length > THREADS_MAX_MEDIA) {
    return {
      ok: false,
      message: `Threads allows up to ${THREADS_MAX_MEDIA} media items per post.`,
    };
  }
  if (files.length === 0 && !content) {
    return { ok: false, message: 'Threads needs text or media to publish.' };
  }
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL_MEDIA_BYTES) {
    return { ok: false, message: 'Threads attachments can total at most 50 MB for this POC.' };
  }

  let videoCount = 0;
  for (const file of files) {
    const type = (file.type || '').toLowerCase();
    const name = file.name.toLowerCase();
    const isImage =
      type === 'image/jpeg' ||
      type === 'image/jpg' ||
      type === 'image/png' ||
      (!type && /\.(jpe?g|png)$/.test(name));
    const isVideo =
      type === 'video/mp4' ||
      type === 'video/quicktime' ||
      (!type && /\.(mp4|mov)$/.test(name));
    if (!isImage && !isVideo) {
      return {
        ok: false,
        message: 'Threads accepts JPEG/PNG images or MP4/MOV video only (no PDFs).',
      };
    }
    if (isImage && file.size > THREADS_IMAGE_BYTES) {
      return { ok: false, message: 'Threads images must be 8 MB or smaller.' };
    }
    if (isVideo) {
      videoCount += 1;
      if (file.size > THREADS_VIDEO_BYTES) {
        return { ok: false, message: 'Threads videos must be 50 MB or smaller for this POC.' };
      }
    }
  }
  if (videoCount > 1) {
    return { ok: false, message: 'Threads supports one video per post in Relay.' };
  }
  if (videoCount === 1 && files.length > 1) {
    return {
      ok: false,
      message: 'Threads carousels support images only in Relay; attach one video by itself.',
    };
  }

  let mediaAssetIds: string[] = [];
  try {
    const session = await requireSession();
    for (const file of files) {
      const type = (file.type || '').toLowerCase();
      const name = file.name.toLowerCase();
      const isVideo =
        type === 'video/mp4' ||
        type === 'video/quicktime' ||
        (!type && /\.(mp4|mov)$/.test(name));
      const bytes = Buffer.from(await file.arrayBuffer());
      if (isVideo) {
        const normalizedType =
          type === 'video/mp4' || type === 'video/quicktime'
            ? type
            : name.endsWith('.mov')
              ? 'video/quicktime'
              : 'video/mp4';
        const asset = await storeVideoUpload({
          tenantId: session.scope.tenantId,
          profileId: session.profileId ?? null,
          filename: file.name,
          contentType: normalizedType,
          bytes,
        });
        mediaAssetIds.push(asset.id);
      } else {
        const normalizedType =
          type === 'image/png' || name.endsWith('.png') ? 'image/png' : 'image/jpeg';
        const asset = await storeUpload({
          tenantId: session.scope.tenantId,
          profileId: session.profileId ?? null,
          filename: file.name,
          contentType: normalizedType,
          bytes,
        });
        mediaAssetIds.push(asset.id);
      }
    }
  } catch (error) {
    return failure(error);
  }

  return submitPost({
    content,
    accountIds,
    mode,
    scheduledFor: mode === 'time' ? scheduledIso : undefined,
    timezone: mode === 'time' ? timezone : undefined,
    options: {},
    mediaAssetIds,
    hasVideo: videoCount > 0,
  });
}

/** Mastodon composer: visibility, content warning and images with alt text. */
export async function publishMastodon(formData: FormData): Promise<PublishResult> {
  const content = String(formData.get('content') ?? '').trim();
  const rawVisibility = String(formData.get('visibility') ?? 'public');
  const visibility = ['public', 'unlisted', 'private'].includes(rawVisibility) ? rawVisibility : '';
  const spoilerText = String(formData.get('spoilerText') ?? '').trim();
  const sensitive = formData.get('sensitive') === 'on';
  const accountIds = formData.getAll('accountIds').map(String).filter(Boolean);
  const modeRaw = String(formData.get('mode') ?? 'now');
  const mode: PostMode = modeRaw === 'time' ? 'time' : 'now';
  const scheduledFor = String(formData.get('scheduledFor') ?? '') || undefined;
  const timezone = String(formData.get('timezone') ?? '') || undefined;

  if (accountIds.length === 0) {
    return { ok: false, message: 'Select at least one Mastodon account.' };
  }
  if (!content) return { ok: false, message: 'Mastodon needs text to publish.' };
  if (!visibility) {
    return { ok: false, message: 'Mastodon visibility must be public, unlisted or private.' };
  }
  if (spoilerText.length > 500) {
    return { ok: false, message: 'Mastodon content warnings are limited to 500 characters.' };
  }
  if (mode === 'time' && (!scheduledFor || !timezone)) {
    return { ok: false, message: 'Scheduled posts need both a date and a timezone.' };
  }

  let mediaAssetIds: string[] = [];
  try {
    mediaAssetIds = await storeFormMedia(formData, 'mastodon');
  } catch (error) {
    return failure(error);
  }

  const rawAltTexts = formData.getAll('mediaAlt').map((value) => String(value ?? ''));
  const mediaAltTexts = mediaAssetIds.map((_id, index) =>
    (rawAltTexts[index] ?? '').trim().slice(0, 1500)
  );

  return submitPost({
    content,
    accountIds,
    mode,
    scheduledFor,
    timezone,
    options: { visibility, spoilerText, sensitive, mediaAltTexts },
    mediaAssetIds,
  });
}

function bloggerLabelList(value: string): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const part of value.split(/[,\n]/)) {
    const label = part.trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(label);
  }
  return labels;
}

/** Blogger article composer: title + sanitized HTML + labels, publish now or schedule. */
export async function publishBlogger(formData: FormData): Promise<PublishResult> {
  const title = String(formData.get('bloggerTitle') ?? '').trim();
  const rawContent = String(formData.get('content') ?? '').trim();
  const labels = bloggerLabelList(String(formData.get('bloggerLabels') ?? ''));
  const accountIds = formData.getAll('accountIds').map(String).filter(Boolean);
  const modeRaw = String(formData.get('mode') ?? 'now');
  const mode: PostMode = modeRaw === 'time' ? 'time' : 'now';
  const scheduledFor = String(formData.get('scheduledFor') ?? '') || undefined;
  const timezone = String(formData.get('timezone') ?? '') || undefined;

  if (accountIds.length === 0) {
    return { ok: false, message: 'Select at least one Blogger blog.' };
  }
  if (!title) return { ok: false, message: 'Blogger needs a title.' };
  if (title.length > BLOGGER_TITLE_LIMIT) {
    return { ok: false, message: `Blogger titles are limited to ${BLOGGER_TITLE_LIMIT} characters.` };
  }
  if (!rawContent) return { ok: false, message: 'Blogger needs article content.' };
  const content = sanitizeBloggerHtml(rawContent);
  if (!content) {
    return { ok: false, message: 'Blogger article content is empty after removing unsafe HTML.' };
  }
  if (labels.length > BLOGGER_LABEL_LIMIT) {
    return { ok: false, message: `Blogger allows up to ${BLOGGER_LABEL_LIMIT} labels.` };
  }
  if (labels.some((label) => label.length > BLOGGER_LABEL_CHAR_LIMIT)) {
    return {
      ok: false,
      message: `Each Blogger label is limited to ${BLOGGER_LABEL_CHAR_LIMIT} characters.`,
    };
  }
  if (mode === 'time' && (!scheduledFor || !timezone)) {
    return { ok: false, message: 'Scheduled posts need both a date and a timezone.' };
  }

  return submitPost({
    content,
    accountIds,
    mode,
    scheduledFor,
    timezone,
    options: { title, labels },
    mediaAssetIds: [],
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
  let privacyStatus = String(formData.get('privacyStatus') ?? 'private');
  const categoryId = String(formData.get('categoryId') ?? '28').trim();
  const madeForKids = formData.get('madeForKids') === 'on';
  const accountIds = formData.getAll('accountIds').map(String).filter(Boolean);
  const paidPromotion = formData.get('paidPromotion') === 'on';
  const containsSyntheticMedia = formData.get('containsSyntheticMedia') === 'on';
  const license = String(formData.get('license') ?? 'youtube');
  const embeddable = String(formData.get('embeddable') ?? 'true') !== 'false';
  const publicStatsViewable = String(formData.get('publicStatsViewable') ?? 'true') !== 'false';
  const defaultLanguage = String(formData.get('defaultLanguage') ?? '').trim();
  const defaultAudioLanguage = String(formData.get('defaultAudioLanguage') ?? '').trim();
  const localizationLanguage = String(formData.get('localizationLanguage') ?? '').trim();
  const localizedTitle = String(formData.get('localizedTitle') ?? '').trim();
  const localizedDescription = String(formData.get('localizedDescription') ?? '').trim();
  const rawPublishAt = String(formData.get('publishAt') ?? '').trim();
  let publishAt: string | undefined;
  if (rawPublishAt) {
    const parsed = new Date(rawPublishAt);
    if (Number.isNaN(parsed.getTime())) {
      return { ok: false, message: 'Enter a valid scheduled publish time.' };
    }
    publishAt = parsed.toISOString();
    // YouTube requires scheduled videos to remain private until publishAt.
    privacyStatus = 'private';
  }

  const seenTags = new Set<string>();
  const tags: string[] = [];
  for (const part of String(formData.get('youtubeTags') ?? '').split(/[,\n]/)) {
    const tag = part.trim().replace(/^#+/, '').trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seenTags.has(key)) continue;
    seenTags.add(key);
    tags.push(tag);
  }
  if (tags.reduce((sum, tag) => sum + tag.length, 0) > 500) {
    return { ok: false, message: 'YouTube tags are limited to 500 characters in total.' };
  }

  const rawPlaylistMode = String(formData.get('playlistMode') ?? 'none');
  const playlistMode =
    rawPlaylistMode === 'new' || rawPlaylistMode === 'existing' ? rawPlaylistMode : 'none';
  const playlistTitle =
    String(formData.get('playlistTitle') ?? '').trim() || (playlistMode === 'new' ? title : '');
  const playlistPrivacyStatus = String(formData.get('playlistPrivacyStatus') ?? 'private');
  const playlistId = String(formData.get('playlistId') ?? '').trim();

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
  if (playlistMode === 'new') {
    if (!playlistTitle) return { ok: false, message: 'A new playlist needs a title.' };
    if (playlistTitle.length > 150) {
      return { ok: false, message: 'Playlist titles are limited to 150 characters.' };
    }
    if (!['private', 'unlisted', 'public'].includes(playlistPrivacyStatus)) {
      return { ok: false, message: 'Choose a valid playlist privacy setting.' };
    }
  }
  if (playlistMode === 'existing' && !/^[A-Za-z0-9_-]{8,64}$/.test(playlistId)) {
    return { ok: false, message: 'Enter a valid YouTube playlist ID.' };
  }
  if (!['youtube', 'creativeCommon'].includes(license)) {
    return { ok: false, message: 'YouTube license must be standard or Creative Commons.' };
  }
  const localizations: Record<string, { title: string; description: string }> = {};
  if (localizationLanguage) {
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(localizationLanguage)) {
      return { ok: false, message: 'Localization language must be a language code such as hi or en-US.' };
    }
    if (localizedTitle || localizedDescription) {
      localizations[localizationLanguage] = {
        title: localizedTitle || title,
        description: localizedDescription || description,
      };
    }
  }
  if (Object.keys(localizations).length > 0 && !defaultLanguage) {
    return { ok: false, message: 'Set a default language when adding localized metadata.' };
  }

  let mediaAssetIds: string[] = [];
  try {
    const videoAssetIds = await storeFormVideo(formData);
    const thumbnailAssetIds = await storeFormThumbnail(formData);
    mediaAssetIds = [...videoAssetIds, ...thumbnailAssetIds];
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
      tags,
      playlistMode,
      playlistTitle,
      playlistPrivacyStatus,
      playlistId,
      paidPromotion,
      containsSyntheticMedia,
      publishAt: publishAt ?? '',
      license,
      embeddable,
      publicStatsViewable,
      defaultLanguage,
      defaultAudioLanguage,
      localizations,
    },
    mediaAssetIds,
    hasVideo: true,
  });
}
