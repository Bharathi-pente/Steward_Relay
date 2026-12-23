import Link from 'next/link';
import { listAccounts, listPosts, type PostView } from '@relay/core';
import { capabilityMatrix, resolve } from '@relay/adapters';
import { requireSession } from '@/lib/session';
import { PublishForm } from './publish-form';
import { PublishTabs } from './publish-tabs';
import { YoutubePostCard } from './youtube-post';
import { BloggerPostCard } from './blogger-post';
import { MastodonPostCard } from './mastodon-post';
import { FacebookPostCard } from './facebook-post';
import { InstagramPostCard } from './instagram-post';
import { ThreadsPostCard } from './threads-post';

export const dynamic = 'force-dynamic';

const PLATFORM_LABELS: Record<string, string> = {
  telegram: 'Telegram',
  slack: 'Slack',
  discord: 'Discord',
  linkedin: 'LinkedIn',
  bluesky: 'Bluesky',
  whatsapp: 'WhatsApp',
  imessage: 'iMessage',
  youtube: 'YouTube',
  blogger: 'Blogger',
  mastodon: 'Mastodon',
  facebook: 'Facebook',
  instagram: 'Instagram',
  threads: 'Threads',
  line: 'LINE',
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

function RecentPosts({ posts, title }: { posts: PostView[]; title: string }) {
  return (
    <section className="pub-recent" aria-label={title}>
      <div className="pub-recent-head">
        <h3>{title}</h3>
        <span className="chip neutral">{posts.length}</span>
      </div>

      {posts.length === 0 ? (
        <div className="pub-recent-list">
          <div className="pub-empty">
            <b>No {title} yet</b>
            Posts created from this tab will appear here with a result for every channel.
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
                  {post.targets.map((target) => {
                    const label = (
                      <>
                        <span className="dot" aria-hidden="true" />
                        {platformLabel(target.platform)} · {target.status}
                        {target.processingStatus ? ` · ${target.processingStatus}` : ''}
                        {target.warningMessage ? ' · tag skipped' : ''}
                      </>
                    );
                    const openUrl =
                      target.status === 'published' &&
                      target.platformUrl &&
                      /^https?:\/\//i.test(target.platformUrl)
                        ? target.platformUrl
                        : null;
                    const legTitle = target.warningMessage
                      ? `${target.warningMessage}${openUrl ? ' — click to open the post' : ''}`
                      : openUrl
                        ? `Open ${platformLabel(target.platform)} post`
                        : target.errorMessage ?? undefined;
                    return openUrl ? (
                      <a
                        key={target.accountId}
                        className={`pub-leg ${legTone(target.status)}`}
                        href={openUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={legTitle}
                      >
                        {label} <span aria-hidden="true">↗</span>
                      </a>
                    ) : (
                      <span
                        key={target.accountId}
                        className={`pub-leg ${legTone(target.status)}`}
                        title={legTitle}
                      >
                        {label}
                      </span>
                    );
                  })}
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
  );
}

export default async function PublishPage() {
  const session = await requireSession();

  const [accounts, posts] = session.profileId
    ? await Promise.all([
        listAccounts(session.scope, session.profileId),
        listPosts(session.scope, session.profileId),
      ])
    : [[], []];

  // Only channels that advertise publishing AND implement it.
  const matrix = capabilityMatrix();
  const publishable = accounts.filter(
    (account) =>
      matrix[account.platform]?.publish === true &&
      Boolean(resolve(account.platform).publish) &&
      // YouTube, Blogger and Mastodon need their own composer tabs.
      account.platform !== 'youtube' &&
      account.platform !== 'blogger' &&
      account.platform !== 'mastodon' &&
      account.platform !== 'facebook' &&
      account.platform !== 'instagram' &&
      account.platform !== 'threads'
  );
  const messagingOnly = accounts.filter(
    (account) => matrix[account.platform]?.publish !== true
  );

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

  const bloggerAccounts = accounts
    .filter((account) => account.platform === 'blogger')
    .map((account) => ({
      id: account.id,
      label: account.displayName ?? account.username ?? `Blog ${account.platformAccountRef}`,
      disabled: account.status !== 'active' || account.platformAccountRef.startsWith('google:'),
      blogUrl: account.username,
    }));
  const bloggerIds = new Set(bloggerAccounts.map((account) => account.id));

  const mastodonAccounts = accounts
    .filter((account) => account.platform === 'mastodon')
    .map((account) => {
      const caps = account.capabilities as {
        mastodon?: { maxCharacters?: number; maxMediaAttachments?: number };
        media?: { maxItems?: number };
      };
      return {
        id: account.id,
        label: account.displayName ?? account.username ?? 'Mastodon account',
        disabled: account.status !== 'active',
        maxCharacters: Number(caps.mastodon?.maxCharacters ?? 500) || 500,
        maxMediaAttachments:
          Number(caps.mastodon?.maxMediaAttachments ?? caps.media?.maxItems ?? 4) || 4,
      };
    });
  const mastodonIds = new Set(mastodonAccounts.map((account) => account.id));

  const facebookAccounts = accounts
    .filter((account) => account.platform === 'facebook')
    .map((account) => ({
      id: account.id,
      label: account.displayName ?? `Facebook Page ${account.platformAccountRef}`,
      disabled: account.status !== 'active' || account.platformAccountRef.endsWith(':unselected'),
    }));
  const facebookIds = new Set(facebookAccounts.map((account) => account.id));

  const instagramAccounts = accounts
    .filter((account) => account.platform === 'instagram')
    .map((account) => ({
      id: account.id,
      label:
        account.displayName ??
        (account.username ? `@${account.username}` : `Instagram ${account.platformAccountRef}`),
      username: account.username,
      disabled: account.status !== 'active',
    }));
  const instagramIds = new Set(instagramAccounts.map((account) => account.id));

  const threadsAccounts = accounts
    .filter((account) => account.platform === 'threads')
    .map((account) => ({
      id: account.id,
      label:
        account.displayName ??
        (account.username ? `@${account.username}` : `Threads ${account.platformAccountRef}`),
      username: account.username,
      disabled: account.status !== 'active',
    }));
  const threadsIds = new Set(threadsAccounts.map((account) => account.id));

  const linkedinPosts = posts.filter((post) =>
    post.targets.some((target) => target.platform === 'linkedin')
  );
  const youtubePosts = posts.filter((post) =>
    post.targets.some((target) => target.platform === 'youtube')
  );
  const bloggerPosts = posts.filter(
    (post) =>
      post.targets.some((target) => target.platform === 'blogger') ||
      post.targets.some((target) => bloggerIds.has(target.accountId))
  );
  const mastodonPosts = posts.filter(
    (post) =>
      post.targets.some((target) => target.platform === 'mastodon') ||
      post.targets.some((target) => mastodonIds.has(target.accountId))
  );
  const facebookPosts = posts.filter(
    (post) =>
      post.targets.some((target) => target.platform === 'facebook') ||
      post.targets.some((target) => facebookIds.has(target.accountId))
  );
  const instagramPosts = posts.filter(
    (post) =>
      post.targets.some((target) => target.platform === 'instagram') ||
      post.targets.some((target) => instagramIds.has(target.accountId))
  );
  const threadsPosts = posts.filter(
    (post) =>
      post.targets.some((target) => target.platform === 'threads') ||
      post.targets.some((target) => threadsIds.has(target.accountId))
  );
  const channelPosts = posts.filter((post) =>
    post.targets.some(
      (target) =>
        target.platform !== 'linkedin' &&
        target.platform !== 'youtube' &&
        target.platform !== 'blogger' &&
        target.platform !== 'mastodon' &&
        target.platform !== 'facebook' &&
        target.platform !== 'instagram' &&
        target.platform !== 'threads'
    )
  );

  const sharedAccountProps = {
    accounts: publishable.map((account) => {
      const media = resolve(account.platform).capabilities.media;
      return {
        id: account.id,
        label: account.displayName ?? account.username ?? account.platform,
        platform: account.platform,
        status: account.status,
        disabled: account.status !== 'active',
        media: {
          images: media.images,
          maxItems: media.maxItems,
          maxBytes: media.maxBytes,
        },
      };
    }),
    linkedinIds,
    excludedPlatforms: [...new Set(messagingOnly.map((account) => account.platform))],
  };

  return (
    <>
      <div className="topbar">
        <h2>Publish</h2>
        <span className="sub">Choose a workspace, compose, and track results per channel</span>
        <div className="spacer" />
        <span className="chip neutral">{posts.length} posts</span>
      </div>

      <div className="page">
        <PublishTabs
          counts={{
            linkedin: linkedinPosts.length,
            youtube: youtubePosts.length,
            blogger: bloggerPosts.length,
            mastodon: mastodonPosts.length,
            facebook: facebookPosts.length,
            instagram: instagramPosts.length,
            threads: threadsPosts.length,
            channels: channelPosts.length,
          }}
          linkedin={
            <>
              <PublishForm {...sharedAccountProps} fixedKind="linkedin" />
              <RecentPosts posts={linkedinPosts} title="LinkedIn posts" />
            </>
          }
          youtube={
            <>
              <div className="pub-shell">
                <div className="pub-main">
                  <YoutubePostCard accounts={youtubeAccounts} />
                </div>
                <aside className="pub-rail" aria-label="YouTube upload details">
                  <section className="pub-panel">
                    <div className="pub-panel-head">
                      <span className="pub-panel-title">YouTube upload</span>
                      <span className="chip neutral">
                        {youtubeAccounts.length} channel
                        {youtubeAccounts.length === 1 ? '' : 's'}
                      </span>
                    </div>
                    <div className="pub-panel-body pub-info-body">
                      <div className="details-row">
                        <span className="k">Format</span>
                        <span className="v">MP4 · MOV · WebM</span>
                      </div>
                      <div className="details-row">
                        <span className="k">File limit</span>
                        <span className="v">50 MB POC cap</span>
                      </div>
                      <div className="details-row">
                        <span className="k">Privacy</span>
                        <span className="v">Private by default</span>
                      </div>
                      <div className="details-row">
                        <span className="k">Upload</span>
                        <span className="v">8 MiB resumable chunks</span>
                      </div>
                      <div className="details-row">
                        <span className="k">Processing</span>
                        <span className="v">Reported per post</span>
                      </div>
                      <div className="details-row">
                        <span className="k">Playlists</span>
                        <span className="v">Needs force-ssl scope</span>
                      </div>
                      <p className="pub-hint" style={{ margin: '10px 0 12px' }}>
                        Titles, descriptions, tags, categories, paid promotion, AI disclosure,
                        schedule, thumbnails and localization are configurable in the composer.
                      </p>
                      <Link className="btn sm" href="/channels">
                        Manage YouTube channels
                      </Link>
                    </div>
                  </section>
                </aside>
              </div>
              <RecentPosts posts={youtubePosts} title="YouTube posts" />
            </>
          }
          blogger={
            <>
              <BloggerPostCard accounts={bloggerAccounts} />
              <RecentPosts posts={bloggerPosts} title="Blogger posts" />
            </>
          }
          mastodon={
            <>
              <MastodonPostCard accounts={mastodonAccounts} />
              <RecentPosts posts={mastodonPosts} title="Mastodon posts" />
            </>
          }
          facebook={
            <>
              <FacebookPostCard accounts={facebookAccounts} />
              <RecentPosts posts={facebookPosts} title="Facebook posts" />
            </>
          }
          instagram={
            <>
              <InstagramPostCard accounts={instagramAccounts} />
              <RecentPosts posts={instagramPosts} title="Instagram posts" />
            </>
          }
          threads={
            <>
              <ThreadsPostCard accounts={threadsAccounts} />
              <RecentPosts posts={threadsPosts} title="Threads posts" />
            </>
          }
          channels={
            <>
              <PublishForm {...sharedAccountProps} fixedKind="message" />
              <RecentPosts posts={channelPosts} title="Channel posts" />
            </>
          }
        />
      </div>
    </>
  );
}
