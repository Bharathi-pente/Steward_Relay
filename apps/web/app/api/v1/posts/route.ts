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
        throw Object.assign(new Error('Facebook needs text, a link or images to publish.'), {
          status: 400,
          code: 'validation',
        });
      }
      if (link && mediaAssetIds.length > 0) {
        throw Object.assign(new Error('Facebook link posts cannot include image attachments.'), {
          status: 400,
          code: 'validation',
        });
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
