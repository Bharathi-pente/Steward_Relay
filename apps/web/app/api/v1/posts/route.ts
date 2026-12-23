import { NextRequest } from 'next/server';
import {
  assertAccountsOwned,
  createPost,
  findDuplicateTarget,
  getAsset,
  getPost,
  hashContent,
  listPosts,
  lookup,
  store,
  type PostMode,
} from '@relay/core';
import { sanitizeBloggerHtml } from '@relay/adapters';
import { handler, idempotencyKey, requestId } from '@/lib/api-handler';
import { validateFacebookTagOptions } from '@/lib/facebook-tags';
import {
  FACEBOOK_VIDEO_BYTES,
  facebookVideoContentType,
  validateFacebookVideoOptions,
} from '@/lib/facebook-video';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handler(async (request: NextRequest, scope) => {
  const profileId = request.nextUrl.searchParams.get('profileId');
  const postId = request.nextUrl.searchParams.get('id');

  if (postId) return getPost(scope, postId);
  if (!profileId) {
    throw Object.assign(new Error('profileId or id is required.'), {
      status: 400,
      code: 'validation',
    });
  }
  return listPosts(scope, profileId);
}, 'publishing');

/**
 * Publishing. Every mode maps onto the same header-plus-legs shape.
 *
 * A duplicate within 24h is SUCCESS WITH A LINK, not an error — that is the
 * human double-tap case, and it is the one users actually notice.
 */
export const POST = handler(
  async (request: NextRequest, scope) => {
    const body = (await request.json()) as {
      profileId?: string;
      content?: string;
      accountIds?: string[];
      mode?: PostMode;
      scheduledFor?: string;
      timezone?: string;
      visibility?: string;
      options?: Record<string, unknown>;
      mediaAssetIds?: string[];
    };

    if (!body.profileId || !body.accountIds?.length) {
      throw Object.assign(new Error('profileId and accountIds are required.'), {
        status: 400,
        code: 'validation',
      });
    }

    // Audience is optional and channel-specific; an unknown value is refused
    // rather than silently coerced.
    if (body.visibility !== undefined) {
      if (body.visibility !== 'PUBLIC' && body.visibility !== 'CONNECTIONS') {
        throw Object.assign(new Error('visibility must be PUBLIC or CONNECTIONS.'), {
          status: 400,
          code: 'validation',
        });
      }
    }

    const key = idempotencyKey(request) ?? requestId();
    const scopeKey = `posts:${scope.tenantId}`;

    // Layer 1: a retried transport replays the original response.
    const replay = await lookup(scopeKey, key);
    if (replay.replayed && replay.response) {
      return Response.json(replay.response.body, {
        status: replay.response.statusCode,
        headers: { 'idempotent-replayed': 'true' },
      });
    }

    const mode = body.mode ?? 'now';
    if (mode === 'time' && (!body.scheduledFor || !body.timezone)) {
      throw Object.assign(new Error('An exact-time post needs both scheduledFor and timezone.'), {
        status: 400,
        code: 'validation',
      });
    }

    const accounts = await assertAccountsOwned(scope, body.profileId, body.accountIds);
    const mediaAssetIds = body.mediaAssetIds ?? [];
    const options = body.options ?? {};
    // The fingerprint covers media and platform options, so image/video-only
    // posts and same-video-different-title posts stay distinct.
    const optionsFingerprint = Object.keys(options).length
      ? JSON.stringify(options)
      : null;

    const contentHash = hashContent([
      body.content,
      ...mediaAssetIds,
      ...(optionsFingerprint ? [optionsFingerprint] : []),
    ]);

    if (!body.content?.trim() && mediaAssetIds.length === 0) {
      throw Object.assign(new Error('Add text or media to the post.'), {
        status: 400,
        code: 'validation',
      });
    }

    if (accounts.some((account) => account.platform === 'facebook')) {
      if (accounts.some((account) => account.platform !== 'facebook')) {
        throw Object.assign(new Error('Publish Facebook Page posts separately from other channels.'), {
          status: 400,
          code: 'validation',
        });
      }
      const link = String(options['link'] ?? '').trim();
      if (link) {
        try {
          const url = new URL(link);
          if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('scheme');
        } catch {
          throw Object.assign(new Error('Enter a valid http or https link for Facebook.'), {
            status: 400,
            code: 'validation',
          });
        }
      }
      if ((body.content ?? '').length > 63206) {
        throw Object.assign(new Error('Facebook posts are limited to 63206 characters.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (!(body.content ?? '').trim() && mediaAssetIds.length === 0) {
        throw Object.assign(new Error('Facebook needs text, a link, images or a video to publish.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (link && mediaAssetIds.length > 0) {
        throw Object.assign(
          new Error('Facebook link posts cannot include video or image attachments.'),
          {
            status: 400,
            code: 'validation',
          }
        );
      }

      if (mediaAssetIds.length > 0) {
        const assets = await Promise.all(mediaAssetIds.map((id) => getAsset(scope, id)));
        const videoAssets = assets.filter(
          (asset) =>
            asset.kind === 'video' ||
            (asset.contentType ?? '').toLowerCase().startsWith('video/')
        );
        if (videoAssets.length > 0) {
          if (videoAssets.length !== 1 || assets.length !== 1) {
            throw Object.assign(
              new Error(
                'Facebook video posts need exactly one MP4 or MOV video and cannot be mixed with images or PDFs.'
              ),
              { status: 400, code: 'validation' }
            );
          }
          const video = videoAssets[0]!;
          if (video.kind !== 'video' || !facebookVideoContentType({ type: video.contentType })) {
            throw Object.assign(new Error('Facebook accepts MP4 or MOV videos only.'), {
              status: 400,
              code: 'validation',
            });
          }
          if (video.bytes > FACEBOOK_VIDEO_BYTES) {
            throw Object.assign(
              new Error('Facebook videos must be 50 MB or smaller for this POC.'),
              { status: 400, code: 'validation' }
            );
          }
          const videoTags = validateFacebookTagOptions({
            tags: options['facebookTags'],
            placeId: options['placeId'],
            hasImages: true,
          });
          if (!videoTags.ok) {
            throw Object.assign(new Error(videoTags.error ?? 'Invalid Facebook tag options.'), {
              status: 400,
              code: 'validation',
            });
          }
          if (videoTags.tags.length > 0 || videoTags.placeId) {
            throw Object.assign(
              new Error('People tags and Location are not supported on Facebook video posts.'),
              { status: 400, code: 'validation' }
            );
          }
          const videoOptions = validateFacebookVideoOptions(options);
          if (!videoOptions.ok) {
            throw Object.assign(new Error(videoOptions.error ?? 'Invalid Facebook video options.'), {
              status: 400,
              code: 'validation',
            });
          }
        } else {
          const tagCheck = validateFacebookTagOptions({
            tags: options['facebookTags'],
            placeId: options['placeId'],
            hasImages: true,
          });
          if (!tagCheck.ok) {
            throw Object.assign(new Error(tagCheck.error ?? 'Invalid Facebook tag options.'), {
              status: 400,
              code: 'validation',
            });
          }
        }
      } else {
        const tagCheck = validateFacebookTagOptions({
          tags: options['facebookTags'],
          placeId: options['placeId'],
          hasImages: false,
        });
        if (!tagCheck.ok) {
          throw Object.assign(new Error(tagCheck.error ?? 'Invalid Facebook tag options.'), {
            status: 400,
            code: 'validation',
          });
        }
        const videoOptions = validateFacebookVideoOptions(options);
        if (!videoOptions.ok) {
          throw Object.assign(new Error(videoOptions.error ?? 'Invalid Facebook video options.'), {
            status: 400,
            code: 'validation',
          });
        }
      }
    }

    if (accounts.some((account) => account.platform === 'instagram')) {
      if (accounts.some((account) => account.platform !== 'instagram')) {
        throw Object.assign(
          new Error('Publish Instagram posts separately from other channels.'),
          { status: 400, code: 'validation' }
        );
      }
      if ((body.content ?? '').length > 2200) {
        throw Object.assign(new Error('Instagram captions are limited to 2200 characters.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (mediaAssetIds.length === 0) {
        throw Object.assign(
          new Error('Instagram needs JPEG images or one MP4/MOV Reel video to publish.'),
          { status: 400, code: 'validation' }
        );
      }
      const assets = await Promise.all(mediaAssetIds.map((id) => getAsset(scope, id)));
      const videoAssets = assets.filter(
        (asset) =>
          asset.kind === 'video' ||
          (asset.contentType ?? '').toLowerCase().startsWith('video/')
      );
      if (videoAssets.length > 0) {
        if (assets.length !== 1) {
          throw Object.assign(
            new Error('Attach one MP4 or MOV video per Instagram Reel.'),
            { status: 400, code: 'validation' }
          );
        }
        const asset = videoAssets[0]!;
        const type = (asset.contentType ?? '').toLowerCase();
        if (asset.kind !== 'video' || (type !== 'video/mp4' && type !== 'video/quicktime')) {
          throw Object.assign(new Error('Instagram Reels accept MP4 or MOV video only.'), {
            status: 400,
            code: 'validation',
          });
        }
        if (asset.bytes > 50 * 1024 * 1024) {
          throw Object.assign(
            new Error('Instagram Reels videos must be 50 MB or smaller for this POC.'),
            { status: 400, code: 'validation' }
          );
        }
      } else {
        if (assets.length > 10) {
          throw Object.assign(new Error('Instagram supports up to 10 images per post.'), {
            status: 400,
            code: 'validation',
          });
        }
        for (const asset of assets) {
          const type = (asset.contentType ?? '').toLowerCase();
          if (asset.kind !== 'image' || (type !== 'image/jpeg' && type !== 'image/jpg')) {
            throw Object.assign(new Error('Instagram accepts JPEG images only.'), {
              status: 400,
              code: 'validation',
            });
          }
          if (asset.bytes > 8 * 1024 * 1024) {
            throw Object.assign(new Error('Instagram images must be 8 MB or smaller.'), {
              status: 400,
              code: 'validation',
            });
          }
        }
      }
    }

    if (accounts.some((account) => account.platform === 'threads')) {
      if (accounts.some((account) => account.platform !== 'threads')) {
        throw Object.assign(new Error('Publish Threads posts separately from other channels.'), {
          status: 400,
          code: 'validation',
        });
      }
      if ([...(body.content ?? '')].length > 500) {
        throw Object.assign(new Error('Threads posts are limited to 500 characters.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (!(body.content ?? '').trim() && mediaAssetIds.length === 0) {
        throw Object.assign(new Error('Threads needs text or media to publish.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (mediaAssetIds.length > 20) {
        throw Object.assign(new Error('Threads allows up to 20 media items per post.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (mediaAssetIds.length > 0) {
        const assets = await Promise.all(mediaAssetIds.map((id) => getAsset(scope, id)));
        let videoCount = 0;
        for (const asset of assets) {
          const type = (asset.contentType ?? '').toLowerCase();
          if (asset.kind === 'image' && (type === 'image/jpeg' || type === 'image/jpg' || type === 'image/png')) {
            if (asset.bytes > 8 * 1024 * 1024) {
              throw Object.assign(new Error('Threads images must be 8 MB or smaller.'), {
                status: 400,
                code: 'validation',
              });
            }
            continue;
          }
          if (asset.kind === 'video' && (type === 'video/mp4' || type === 'video/quicktime')) {
            videoCount += 1;
            if (asset.bytes > 50 * 1024 * 1024) {
              throw Object.assign(
                new Error('Threads videos must be 50 MB or smaller for this POC.'),
                { status: 400, code: 'validation' }
              );
            }
            continue;
          }
          throw Object.assign(
            new Error('Threads accepts JPEG/PNG images or MP4/MOV video only (no PDFs).'),
            { status: 400, code: 'validation' }
          );
        }
        if (videoCount > 1) {
          throw Object.assign(new Error('Threads supports one video per post in Relay.'), {
            status: 400,
            code: 'validation',
          });
        }
        if (videoCount === 1 && assets.length > 1) {
          throw Object.assign(
            new Error('Threads carousels support images only in Relay; publish a video by itself.'),
            { status: 400, code: 'validation' }
          );
        }
      }
    }

    if (accounts.some((account) => account.platform === 'mastodon')) {
      if (accounts.some((account) => account.platform !== 'mastodon')) {
        throw Object.assign(new Error('Publish Mastodon posts separately from other channels.'), {
          status: 400,
          code: 'validation',
        });
      }
      const visibility = String(options['visibility'] ?? 'public');
      if (!['public', 'unlisted', 'private'].includes(visibility)) {
        throw Object.assign(
          new Error('Mastodon visibility must be public, unlisted or private.'),
          { status: 400, code: 'validation' }
        );
      }
      const spoilerText = String(options['spoilerText'] ?? '');
      if (spoilerText.length > 500) {
        throw Object.assign(
          new Error('Mastodon content warnings are limited to 500 characters.'),
          { status: 400, code: 'validation' }
        );
      }
      if (!(body.content ?? '').trim()) {
        throw Object.assign(new Error('Mastodon needs text to publish.'), {
          status: 400,
          code: 'validation',
        });
      }
    }

    if (accounts.some((account) => account.platform === 'blogger')) {
      if (accounts.some((account) => account.platform !== 'blogger')) {
        throw Object.assign(new Error('Publish Blogger articles separately from other channels.'), {
          status: 400,
          code: 'validation',
        });
      }
      const title = String(options['title'] ?? '').trim();
      const rawContent = body.content ?? '';
      const labels = Array.isArray(options['labels'])
        ? (options['labels'] as unknown[]).map((label) => String(label).trim()).filter(Boolean)
        : [];
      if (!title) {
        throw Object.assign(new Error('Blogger needs a title.'), { status: 400, code: 'validation' });
      }
      if (title.length > 200) {
        throw Object.assign(new Error('Blogger titles are limited to 200 characters.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (!rawContent.trim() || !sanitizeBloggerHtml(rawContent)) {
        throw Object.assign(new Error('Blogger needs article content.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (labels.length > 20) {
        throw Object.assign(new Error('Blogger allows up to 20 labels.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (labels.some((label) => label.length > 200)) {
        throw Object.assign(new Error('Each Blogger label is limited to 200 characters.'), {
          status: 400,
          code: 'validation',
        });
      }
    }

    if (accounts.some((account) => account.platform === 'youtube')) {
      const title = String(options['title'] ?? '').trim();
      const privacy = String(options['privacyStatus'] ?? 'private');
      const categoryId = String(options['categoryId'] ?? '28');
      const media = await Promise.all(mediaAssetIds.map((id) => getAsset(scope, id)));
      const hasVideo = media.some((asset) => asset.kind === 'video');

      if (!hasVideo) {
        throw Object.assign(new Error('YouTube needs an MP4, MOV or WebM video.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (!title) {
        throw Object.assign(new Error('YouTube needs a title.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (title.length > 100) {
        throw Object.assign(new Error('YouTube titles are limited to 100 characters.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (!['private', 'unlisted', 'public'].includes(privacy)) {
        throw Object.assign(new Error('privacyStatus must be private, unlisted or public.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (!/^\d+$/.test(categoryId)) {
        throw Object.assign(new Error('categoryId must be a numeric YouTube category id.'), {
          status: 400,
          code: 'validation',
        });
      }
      if ((body.content ?? '').length > 5000) {
        throw Object.assign(new Error('YouTube descriptions are limited to 5000 characters.'), {
          status: 400,
          code: 'validation',
        });
      }
    }

    // Layer 3: a human double-tap. Reported as success with a link.
    for (const account of accounts) {
      const duplicate = await findDuplicateTarget(account.id, contentHash);
      if (duplicate) {
        const existing = await getPost(scope, duplicate.postId);
        await store(scopeKey, key, null, { statusCode: 201, body: { data: existing } });
        return Response.json(
          {
            error: {
              code: 'conflict',
              type: 'conflict',
              message:
                'This exact content is already scheduled or was posted within 24 hours.',
              details: { existingResourceId: duplicate.postId },
              requestId: requestId(),
            },
          },
          { status: 409 }
        );
      }
    }

    const post = await createPost({
      scope,
      profileId: body.profileId,
      tenantId: scope.tenantId,
      content: body.content,
      contentHash,
      mode,
      scheduledFor: body.scheduledFor,
      timezone: body.timezone,
      visibility: body.visibility ?? null,
      options,
      mediaAssetIds,
      platforms: accounts.map((a) => ({ accountId: a.id, platform: a.platform })),
    });

    await store(scopeKey, key, null, { statusCode: 201, body: { data: post } });
    return Response.json({ data: post }, { status: 201 });
  },
  'publishing',
  { write: true }
);
