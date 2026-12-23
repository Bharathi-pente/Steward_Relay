import Link from 'next/link';
import { listFacebookComments, listInstagramComments, listThreadsReplies } from '@relay/core';
import { requireSession } from '@/lib/session';
import { CommentsBoard, SyncCommentsButton } from './facebook-comments';

export const dynamic = 'force-dynamic';

export default async function FacebookCommentsPage({
  searchParams,
}: {
  searchParams: Promise<{ platform?: string }>;
}) {
  const session = await requireSession();
  const { platform } = await searchParams;
  const activePlatform: 'facebook' | 'instagram' | 'threads' =
    platform === 'instagram' ? 'instagram' : platform === 'threads' ? 'threads' : 'facebook';

  if (!session.profileId) {
    return (
      <div className="page wide comments-page">
        <div className="comments-empty-state">
          <div className="comments-mark" aria-hidden="true">
            FB
          </div>
          <div>
            <span className="section-label">Facebook Pages · Public comments</span>
            <h3>No profile yet</h3>
            <p>Create a profile and connect a Facebook Page before viewing comments.</p>
            <Link className="btn primary sm" href="/channels">
              Open Channels
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const facebookComments =
    activePlatform === 'facebook'
      ? await listFacebookComments(session.scope, session.profileId)
      : [];
  const instagramComments =
    activePlatform === 'instagram'
      ? await listInstagramComments(session.scope, session.profileId)
      : [];
  const threadsReplies =
    activePlatform === 'threads'
      ? await listThreadsReplies(session.scope)
      : [];
  const items =
    activePlatform === 'threads'
      ? threadsReplies.map((reply) => ({
          id: reply.id,
          platform: 'threads' as const,
          accountName:
            reply.accountName ??
            (reply.accountUsername ? `@${reply.accountUsername}` : 'Threads profile'),
          externalPostId: reply.rootPostId,
          externalCommentId: reply.providerReplyId,
          parentExternalId: reply.parentReplyId,
          authorName: reply.authorUsername ? `@${reply.authorUsername}` : null,
          authorId: reply.authorId,
          fromPage: reply.direction === 'outbound',
          message: reply.text,
          status: 'visible',
          createdTime: reply.createdTime,
          updatedTime: null,
          lastEventAt: null,
          permalinkUrl: reply.permalink,
        }))
      : activePlatform === 'facebook'
      ? facebookComments.map((comment) => ({
          id: comment.id,
          platform: 'facebook' as const,
          accountName: comment.accountName,
          externalPostId: comment.externalPostId,
          externalCommentId: comment.externalCommentId,
          parentExternalId: comment.parentExternalId,
          authorName: comment.authorName,
          authorId: comment.authorId,
          fromPage: comment.fromPage,
          message: comment.message,
          status: comment.status,
          createdTime: comment.createdTime,
          updatedTime: comment.updatedTime,
          lastEventAt: comment.lastEventAt,
          permalinkUrl: comment.permalinkUrl,
        }))
      : instagramComments.map((comment) => ({
          id: comment.id,
          platform: 'instagram' as const,
          accountName: comment.accountName,
          externalPostId: comment.externalMediaId,
          externalCommentId: comment.externalCommentId,
          parentExternalId: comment.parentExternalId,
          authorName: comment.authorName,
          authorId: comment.authorId,
          fromPage: comment.fromPage,
          message: comment.message,
          status: comment.status,
          createdTime: comment.createdTime,
          updatedTime: comment.updatedTime,
          lastEventAt: comment.lastEventAt,
          permalinkUrl: comment.permalinkUrl,
        }));
  const visitorCount = items.filter((comment) => !comment.fromPage).length;
  const pageCount = items.length - visitorCount;
  const platformLabel =
    activePlatform === 'threads'
      ? 'Threads'
      : activePlatform === 'instagram'
        ? 'Instagram'
        : 'Facebook Pages';
  return (
    <div className="page wide comments-page">
      <header className="comments-hero">
        <div className="comments-hero-main">
          <div
            className={`comments-mark${activePlatform === 'instagram' ? ' instagram' : ''}`}
            aria-hidden="true"
          >
            {activePlatform === 'threads' ? 'TH' : activePlatform === 'instagram' ? 'IG' : 'FB'}
          </div>
          <div className="comments-hero-copy">
            <span className="section-label">
              {platformLabel} · Public {activePlatform === 'threads' ? 'replies' : 'comments'}
            </span>
            <div className="comments-title-row">
              <h2>{activePlatform === 'threads' ? 'Replies' : 'Comments'}</h2>
              <span className="comments-hero-count">
                {items.length} total
                {items.length > 0
                  ? ` · ${visitorCount} visitor${visitorCount === 1 ? '' : 's'} · ${pageCount} from ${activePlatform === 'threads' ? 'profile' : activePlatform === 'instagram' ? 'account' : 'Page'}`
                  : ''}
              </span>
            </div>
            <p>
              {activePlatform === 'threads'
                ? 'Read and reply publicly to Threads replies. Replies are public and stay separate from Messenger; private DMs are not part of this integration.'
                : activePlatform === 'instagram'
                  ? 'Read and reply to comments on your Instagram posts. Instagram DMs stay in Inbox, separate from public comments.'
                  : 'Read and reply to comments on your Page posts. Messenger conversations stay in Inbox, separate from public comments.'}
            </p>
          </div>
        </div>
        <div className="comments-actions">
          <div className="comments-platform-switch" role="tablist" aria-label="Comment platform">
            <Link
              className="comments-platform-link"
              data-active={activePlatform === 'facebook'}
              href="/inbox/comments"
              aria-current={activePlatform === 'facebook' ? 'page' : undefined}
            >
              Facebook
            </Link>
            <Link
              className="comments-platform-link"
              data-active={activePlatform === 'instagram'}
              href="/inbox/comments?platform=instagram"
              aria-current={activePlatform === 'instagram' ? 'page' : undefined}
            >
              Instagram
            </Link>
            <Link
              className="comments-platform-link"
              data-active={activePlatform === 'threads'}
              href="/inbox/comments?platform=threads"
              aria-current={activePlatform === 'threads' ? 'page' : undefined}
            >
              Threads
            </Link>
          </div>
          {activePlatform === 'facebook' || activePlatform === 'threads' ? (
            <SyncCommentsButton platform={activePlatform} />
          ) : null}
          <Link className="btn sm" href="/inbox">
            Messenger inbox
          </Link>
          <Link className="btn sm ghost" href="/channels">
            Channels
          </Link>
        </div>
      </header>

      <CommentsBoard platform={activePlatform} comments={items} />
    </div>
  );
}
