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
    const contentHash = hashContent([input.content]);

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
      platforms: accounts.map((a) => ({ accountId: a.id, platform: a.platform })),
    });

    await store(scopeKey, key, contentHash, { statusCode: 201, body: { id: post.id } });

    // Dispatch through the queue, not inline — the request path only records intent.
    if (input.mode === 'now') await enqueue(QUEUE_NAMES.dispatchPost, post.id);

    revalidatePath('/publish');
    return { ok: true, status: post.status };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'Publish failed.',
    };
  }
}

export async function publishPost(formData: FormData): Promise<PublishResult> {
  const content = String(formData.get('content') ?? '').trim();
  const accountIds = formData.getAll('accountIds').map(String).filter(Boolean);
  const mode = String(formData.get('mode') ?? 'now') as PostMode;
  const scheduledFor = String(formData.get('scheduledFor') ?? '') || undefined;
  const timezone = String(formData.get('timezone') ?? '') || undefined;

  if (!content && accountIds.length === 0) {
    return { ok: false, message: 'Add text and select at least one account.' };
  }
  if (accountIds.length === 0) {
    return { ok: false, message: 'Select at least one connected account.' };
  }
  if (mode === 'time' && (!scheduledFor || !timezone)) {
    return { ok: false, message: 'An exact-time post needs both a date and a timezone.' };
  }

  return submitPost({ content, accountIds, mode, scheduledFor, timezone });
}

/**
 * Publish a LinkedIn post from its dedicated section.
 *
 * The account ids arrive as hidden fields from the server-rendered section, so
 * the browser can never direct a post at an account it does not own — ownership
 * is re-checked in submitPost.
 */
export async function publishLinkedIn(formData: FormData): Promise<PublishResult> {
  const content = String(formData.get('content') ?? '').trim();
  const accountIds = formData.getAll('accountIds').map(String).filter(Boolean);
  const visibility = String(formData.get('visibility') ?? 'CONNECTIONS') === 'PUBLIC'
    ? 'PUBLIC'
    : 'CONNECTIONS';

  if (!content) {
    return { ok: false, message: 'LinkedIn needs text to publish.' };
  }
  if (content.length > 3000) {
    return { ok: false, message: 'LinkedIn allows 3000 characters.' };
  }
  if (accountIds.length === 0) {
    return { ok: false, message: 'No connected LinkedIn account. Connect one in Channels first.' };
  }

  return submitPost({ content, accountIds, mode: 'now', visibility });
}
