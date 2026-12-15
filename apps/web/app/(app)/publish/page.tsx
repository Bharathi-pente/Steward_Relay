import { listAccounts, listPosts } from '@relay/core';
import { capabilityMatrix, resolve } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { PublishForm } from './publish-form';
import { YoutubePostCard } from './youtube-post';

export const dynamic = 'force-dynamic';

const PLATFORM_LABELS: Record<string, string> = {
  telegram: 'Telegram',
  slack: 'Slack',
  discord: 'Discord',
  linkedin: 'LinkedIn',
  bluesky: 'Bluesky',
  whatsapp: 'WhatsApp',
  imessage: 'iMessage',
};

function platformLabel(platform: string): string {
  return PLATFORM_LABELS[platform] ?? platform;
}

function postTone(status: string): string {
  if (status === 'published') return 'ok';
  if (status === 'partial') return 'warn';
  if (status === 'failed') return 'bad';
  return 'neutral';
}

function legTone(status: string): string {
  if (status === 'sent' || status === 'delivered' || status === 'published') return 'ok';
  if (status === 'failed' || status === 'error') return 'bad';
  if (status === 'queued' || status === 'pending' || status === 'sending') return 'warn';
  return '';
}

function formatWhen(post: { publishedAt: string | null; scheduledFor: string | null }): string {
  const value = post.publishedAt ?? post.scheduledFor;
  if (!value) return 'Draft';

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Draft';

  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export default async function PublishPage() {
  const session = await requireSession();

  const [accounts, posts] = session.profileId
    ? await Promise.all([
        listAccounts(session.scope, session.profileId),
        listPosts(session.scope, session.profileId),
      ])
    : [[], []];

  // A channel is only offered as a post target if its adapter can publish.
  // Messaging-only channels (Telegram, iMessage) belong in the Inbox, and
  // listing them here would create a leg that can never succeed.
  const matrix = capabilityMatrix();
  // Only channels that advertise publishing AND implement it. This keeps the
  // composer honest and automatically picks up any future publisher.
  const publishable = accounts.filter(
    (account) =>
      matrix[account.platform]?.publish === true &&
      Boolean(resolve(account.platform).publish) &&
      // YouTube needs a dedicated video composer, not the text fan-out form.
      account.platform !== 'youtube'
  );
  const messagingOnly = accounts.filter(
    (account) => matrix[account.platform]?.publish !== true
  );

  // LinkedIn is the only target with an audience and a hard character limit.
  // The composer uses this list to surface those controls contextually.
  const linkedinIds = accounts
    .filter((account) => account.platform === 'linkedin')
    .map((account) => account.id);

  const youtubeAccounts = accounts
    .filter((account) => account.platform === 'youtube')
    .map((account) => ({
      id: account.id,
      label: account.displayName ?? account.username ?? 'YouTube channel',
      disabled: account.status !== 'active',
    }));

  return (
    <>
      <div className="topbar">
        <h2>Publish</h2>
        <span className="sub">Compose once, deliver to every connected channel</span>
        <div className="spacer" />
        <span className="chip neutral">{posts.length} posts</span>
      </div>

      <div className="page">
        <PublishForm
          accounts={publishable.map((account) => ({
            id: account.id,
            label: account.displayName ?? account.username ?? account.platform,
            platform: account.platform,
            status: account.status,
            disabled: account.status !== 'active',
          }))}
          linkedinIds={linkedinIds}
          excludedPlatforms={[...new Set(messagingOnly.map((account) => account.platform))]}
        />

        <YoutubePostCard accounts={youtubeAccounts} />

        <section className="pub-recent" aria-labelledby="pub-recent-title">
          <div className="pub-recent-head">
            <h3 id="pub-recent-title">Recent posts</h3>
            <span className="chip neutral">{posts.length}</span>
          </div>

          {posts.length === 0 ? (
            <div className="pub-recent-list">
              <div className="pub-empty">
                <b>No posts yet</b>
                Published, scheduled and draft posts appear here with a result for every channel.
              </div>
            </div>
          ) : (
            <div className="pub-recent-list">
              {posts.map((post) => (
                <article key={post.id} className="pub-post">
                  {post.media?.[0]?.url && post.media[0].kind !== 'video' ? (
                    <img className="pub-post-thumb" src={post.media[0].url} alt="" />
                  ) : (
                    <span className="pub-post-thumb" aria-hidden="true">
                      {post.media?.[0]?.kind === 'video' ? 'VID' : 'Aa'}
                    </span>
                  )}

                  <div className="pub-post-body">
                    <p className="pub-post-text">
                      {post.content?.trim() ||
                        (post.media?.[0]?.kind === 'video' ? 'Video post' : 'Image post')}
                    </p>
                    <div className="pub-legs">
                      {post.targets.map((target) => (
                        <span
                          key={target.accountId}
                          className={`pub-leg ${legTone(target.status)}`}
                          title={target.errorMessage ?? undefined}
                        >
                          <span className="dot" aria-hidden="true" />
                          {platformLabel(target.platform)} · {target.status}
                          {target.processingStatus ? ` · ${target.processingStatus}` : ''}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="pub-post-side">
                    <span className={`chip ${postTone(post.status)}`}>{post.status}</span>
                    <span className="pub-post-time">{formatWhen(post)}</span>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    </>
  );
}
