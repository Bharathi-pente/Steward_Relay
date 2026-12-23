'use server';

import { revalidatePath } from 'next/cache';
import {
  config,
  getAccount,
  getFacebookComment,
  getInstagramComment,
  getOAuthAppSecret,
  getThreadsReply,
  importFacebookComments,
  listAccounts,
  listThreadsReplyTargets,
  readCredential,
  upsertThreadsReply,
} from '@relay/core';
import {
  fetchFacebookComments,
  fetchThreadsReplies,
  replyToFacebookComment,
  replyToInstagramComment,
  replyToThreads,
} from '@relay/adapters';
import { requireSession } from '@/lib/session';

export interface CommentReplyResult {
  ok: boolean;
  message?: string;
}

/**
 * Pull recent post comments from the Graph API for every active Facebook Page.
 * Webhooks remain the real-time path; this backfills existing comments and
 * catches events Meta does not deliver (including Page-authored comments).
 */
export async function syncComments(): Promise<CommentReplyResult> {
  const session = await requireSession();
  if (!session.profileId) {
    return { ok: false, message: 'No workspace profile found.' };
  }

  try {
    const accounts = await listAccounts(session.scope, session.profileId);
    const pages = accounts.filter(
      (account) =>
        account.platform === 'facebook' &&
        account.status === 'active' &&
        account.platformAccountRef &&
        !account.platformAccountRef.includes(':')
    );
    if (pages.length === 0) {
      return {
        ok: false,
        message: 'No active Facebook Page connected. Connect a Page in Channels → Facebook first.',
      };
    }

    let total = 0;
    const failures: string[] = [];
    for (const account of pages) {
      try {
        const credential = await readCredential(account.id);
        const app = await getOAuthAppSecret(session.scope.tenantId, 'facebook').catch(() => null);
        const appSecret = app?.clientSecret ?? config.FACEBOOK_APP_SECRET ?? '';
        const comments = await fetchFacebookComments({
          pageId: account.platformAccountRef,
          pageToken: credential.token,
          appSecret,
        });
        total += await importFacebookComments({
          tenantId: session.scope.tenantId,
          accountId: account.id,
          pageId: account.platformAccountRef,
          comments,
        });
      } catch (error) {
        failures.push(
          `${account.displayName ?? account.platformAccountRef}: ${
            error instanceof Error ? error.message : 'sync failed'
          }`
        );
      }
    }
    revalidatePath('/inbox/comments');
    if (failures.length > 0) {
      return {
        ok: total > 0,
        message: `Synced ${total} comment(s). Problems: ${failures.join('; ')}`,
      };
    }
    return { ok: true, message: `Synced ${total} comment(s) from Facebook.` };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'Comment sync failed.',
    };
  }
}

export async function syncThreadsReplies(): Promise<CommentReplyResult> {
  const session = await requireSession();
  if (!session.profileId) return { ok: false, message: 'No workspace profile found.' };
  try {
    const accounts = await listAccounts(session.scope, session.profileId);
    const threadsAccounts = accounts.filter(
      (account) => account.platform === 'threads' && account.status === 'active'
    );
    if (threadsAccounts.length === 0) {
      return {
        ok: false,
        message: 'No active Threads profile connected. Connect one in Channels → Threads first.',
      };
    }
    const byAccount = new Map(threadsAccounts.map((account) => [account.id, account]));
    const targets = await listThreadsReplyTargets(session.scope, session.profileId);
    let total = 0;
    for (const target of targets) {
      const account = byAccount.get(target.accountId);
      if (!account) continue;
      try {
        const credential = await readCredential(account.id);
        const replies = await fetchThreadsReplies({
          token: credential.token,
          postId: target.rootPostId,
          version: credential.extra?.graphVersion,
        });
        for (const reply of replies) {
          const fromProfile = Boolean(account.username) && reply.username === account.username;
          await upsertThreadsReply({
            tenantId: session.scope.tenantId,
            accountId: account.id,
            rootPostId: target.rootPostId,
            parentReplyId: target.rootPostId,
            providerReplyId: reply.id,
            authorUsername: reply.username ?? null,
            text: reply.text ?? null,
            permalink: reply.permalink ?? null,
            createdTime: reply.timestamp ?? null,
            direction: fromProfile ? 'outbound' : 'inbound',
          });
          total += 1;
        }
      } catch {
        // One profile/post failure must not stop the rest of the sync.
      }
    }
    revalidatePath('/inbox/comments');
    return { ok: true, message: `Synced ${total} Threads reply item(s).` };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'Threads reply sync failed.',
    };
  }
}

export async function replyToComment(
  commentId: string,
  formData: FormData
): Promise<CommentReplyResult> {
  const message = String(formData.get('message') ?? '').trim();
  if (!message) return { ok: false, message: 'Reply text is required.' };

  const session = await requireSession();
  try {
    const platform = String(formData.get('platform') ?? 'facebook');
    if (platform === 'threads') {
      const reply = await getThreadsReply(session.scope, commentId);
      if (!reply) return { ok: false, message: 'Threads reply not found.' };
      const account = await getAccount(session.scope, reply.accountId);
      if (!account || account.platform !== 'threads') {
        return { ok: false, message: 'Threads profile not found.' };
      }
      if (account.status !== 'active') {
        return {
          ok: false,
          message: 'This Threads profile is disconnected. Reconnect it in Channels first.',
        };
      }
      const credential = await readCredential(reply.accountId);
      const published = await replyToThreads({
        token: credential.token,
        replyToId: reply.providerReplyId,
        text: message,
        username: credential.extra?.threadsUsername,
        version: credential.extra?.graphVersion,
      });
      await upsertThreadsReply({
        tenantId: session.scope.tenantId,
        accountId: reply.accountId,
        rootPostId: reply.rootPostId,
        parentReplyId: reply.providerReplyId,
        providerReplyId: published.id,
        authorUsername: credential.extra?.threadsUsername ?? null,
        text: message,
        permalink: published.permalink,
        createdTime: new Date().toISOString(),
        direction: 'outbound',
      });
      revalidatePath('/inbox/comments');
      return { ok: true, message: 'Public reply posted to Threads.' };
    }
    if (platform === 'instagram') {
      const comment = await getInstagramComment(session.scope, commentId);
      if (!comment) return { ok: false, message: 'Comment not found.' };
      const account = await getAccount(session.scope, comment.accountId);
      if (!account || account.platform !== 'instagram') {
        return { ok: false, message: 'Instagram account not found.' };
      }
      if (account.status !== 'active') {
        return {
          ok: false,
          message: 'This Instagram account is disconnected. Reconnect it in Channels first.',
        };
      }
      const credential = await readCredential(comment.accountId);
      await replyToInstagramComment({
        commentId: comment.externalCommentId,
        accessToken: credential.token,
        loginFlow: credential.extra?.instagramLoginFlow ?? null,
        message,
      });
      revalidatePath('/inbox/comments');
      return { ok: true, message: 'Reply posted publicly to Instagram.' };
    }

    const comment = await getFacebookComment(session.scope, commentId);
    if (!comment) return { ok: false, message: 'Comment not found.' };

    const account = await getAccount(session.scope, comment.accountId);
    if (!account || account.platform !== 'facebook') {
      return { ok: false, message: 'Facebook Page account not found.' };
    }
    if (account.status !== 'active') {
      return { ok: false, message: 'This Facebook Page is disconnected. Reconnect it in Channels first.' };
    }

    const credential = await readCredential(comment.accountId);
    const app = await getOAuthAppSecret(session.scope.tenantId, 'facebook').catch(() => null);
    const appSecret = app?.clientSecret ?? config.FACEBOOK_APP_SECRET ?? '';

    await replyToFacebookComment({
      commentId: comment.externalCommentId,
      pageToken: credential.token,
      appSecret,
      message,
    });
    revalidatePath('/inbox/comments');
    return { ok: true, message: 'Reply posted publicly to Facebook.' };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'Reply failed.',
    };
  }
}
