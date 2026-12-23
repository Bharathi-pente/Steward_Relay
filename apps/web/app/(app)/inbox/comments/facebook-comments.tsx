'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { replyToComment, syncComments, syncThreadsReplies, type CommentReplyResult } from './actions';

export interface CommentItem {
  id: string;
  platform: 'facebook' | 'instagram' | 'threads';
  accountName: string | null;
  externalPostId: string;
  externalCommentId: string;
  parentExternalId: string | null;
  authorName: string | null;
  authorId: string | null;
  fromPage: boolean;
  message: string | null;
  status: string;
  createdTime: string | null;
  updatedTime: string | null;
  lastEventAt: string | null;
  permalinkUrl: string | null;
}

type CommentFilter = 'all' | 'visitors' | 'page';

function initialsOf(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '#';
  if (parts.length === 1 && /^\d+$/.test(parts[0]!)) return parts[0]!.slice(-2);
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

function commentTime(item: CommentItem): string | null {
  return item.createdTime ?? item.lastEventAt ?? item.updatedTime;
}

function useMounted(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  return mounted;
}

// The server and browser may have different locales/timezones. Render a stable
// UTC format during SSR and the hydration pass, then switch to local formatting
// after mount so React sees identical initial markup on both sides.
function stableUtcDate(date: Date, withTime: boolean): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: withTime ? 'numeric' : undefined,
    hour: withTime ? '2-digit' : undefined,
    minute: withTime ? '2-digit' : undefined,
    hour12: false,
    timeZone: 'UTC',
  }).format(date) + ' UTC';
}

function fullDate(iso: string | null, mounted: boolean): string {
  if (!iso) return 'Unknown time';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Unknown time';
  if (!mounted) return stableUtcDate(date, true);
  return date.toLocaleString([], {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function relativeTime(iso: string | null, mounted: boolean): string {
  if (!iso) return '—';
  const value = new Date(iso).getTime();
  if (Number.isNaN(value)) return '—';
  if (!mounted) return stableUtcDate(new Date(value), false);
  const minutes = Math.floor((Date.now() - value) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(value).toLocaleDateString([], { day: 'numeric', month: 'short' });
}

function statusLabel(status: string): string {
  const normalized = status.toLowerCase();
  if (normalized === 'visible') return 'Visible';
  if (normalized === 'edited') return 'Edited';
  if (normalized === 'hidden') return 'Hidden';
  if (normalized === 'deleted') return 'Deleted';
  return status.charAt(0).toUpperCase() + status.slice(1);
}

function statusTone(status: string): string {
  const normalized = status.toLowerCase();
  if (normalized === 'deleted') return 'bad';
  if (normalized === 'hidden') return 'warn';
  return 'ok';
}

function platformLabelOf(platform: CommentItem['platform']): string {
  if (platform === 'threads') return 'Threads';
  if (platform === 'instagram') return 'Instagram';
  return 'Facebook';
}

function filtersLabel(platform: 'facebook' | 'instagram' | 'threads'): string {
  if (platform === 'threads') return 'From profile';
  if (platform === 'instagram') return 'From account';
  return 'From Page';
}

function postRef(externalPostId: string): string {
  return externalPostId.includes('_')
    ? externalPostId.slice(externalPostId.lastIndexOf('_') + 1)
    : externalPostId;
}

function safePermalink(url: string | null): string | null {
  if (!url) return null;
  return /^https?:\/\//i.test(url) ? url : null;
}

function CommentRow({
  item,
  active,
  onSelect,
}: {
  item: CommentItem;
  active: boolean;
  onSelect: () => void;
}) {
  const mounted = useMounted();
  const author =
    item.authorName ?? (item.platform === 'threads' ? 'Threads user' : 'Facebook user');
  const time = commentTime(item);
  return (
    <button
      type="button"
      className="comment-row"
      data-active={active}
      aria-pressed={active}
      onClick={onSelect}
    >
      <span
        className={`comment-avatar ${item.fromPage ? 'from-page' : ''}`}
        aria-hidden="true"
      >
        {initialsOf(author)}
      </span>
      <span className="comment-row-main">
        <span className="comment-row-top">
          <b>{author}</b>
          {item.fromPage ? (
            <em className="comment-page-tag">
              {item.platform === 'threads' ? 'Profile' : 'Page'}
            </em>
          ) : null}
          <span className="comment-row-time">{relativeTime(time, mounted)}</span>
        </span>
        <span className="comment-row-preview">
          {item.message ?? 'No text in this comment.'}
        </span>
        <span className="comment-row-foot">
          <span className={`comment-row-state ${statusTone(item.status)}`}>
            {statusLabel(item.status)}
          </span>
          <span className="comment-row-post" title={`Post ${postRef(item.externalPostId)}`}>
            Post {postRef(item.externalPostId)}
          </span>
        </span>
      </span>
    </button>
  );
}

function CommentDetail({ item }: { item: CommentItem }) {
  const mounted = useMounted();
  const ownerTag = item.platform === 'threads' ? 'Profile' : 'Page';
  const [text, setText] = useState('');
  const [result, setResult] = useState<CommentReplyResult | null>(null);
  const [pending, startTransition] = useTransition();

  const author =
    item.authorName ??
    (item.platform === 'threads'
      ? 'Threads user'
      : item.platform === 'instagram'
        ? 'Instagram user'
        : 'Facebook user');
  const platformLabel = platformLabelOf(item.platform);
  const time = commentTime(item);
  const link = safePermalink(item.permalinkUrl);
  const tone = statusTone(item.status);
  const canReply =
    !item.fromPage && (item.status === 'visible' || item.status === 'edited');

  function submit(formData: FormData): void {
    startTransition(async () => {
      const outcome = await replyToComment(item.id, formData);
      setResult(outcome);
      if (outcome.ok) setText('');
    });
  }

  return (
    <section className="comments-detail" aria-label="Selected comment">
      <div className="comments-detail-head">
        <span
          className={`comment-avatar lg ${item.fromPage ? 'from-page' : ''}`}
          aria-hidden="true"
        >
          {initialsOf(author)}
        </span>
        <div className="comments-detail-who">
          <b>{author}</b>
          <span>
            {item.accountName ?? `${platformLabel} account`} · {fullDate(time, mounted)}
          </span>
        </div>
        <div className="comments-detail-chips">
          <span className="chip neutral">{platformLabel}</span>
          <span className={`chip ${item.fromPage ? 'info' : 'neutral'}`}>
            {item.fromPage ? 'Account comment' : 'Visitor comment'}
          </span>
          <span className={`chip ${tone === 'bad' ? 'bad' : tone === 'warn' ? 'warn' : 'ok'}`}>
            {statusLabel(item.status)}
          </span>
        </div>
      </div>

      <div className="comments-detail-body">
        <div className="comments-post-strip">
          <div className="comments-post-copy">
            <span className="section-label">{platformLabel} post</span>
            <span className="comments-post-id">Post {postRef(item.externalPostId)}</span>
          </div>
          {link ? (
            <a
              className="btn sm comments-post-link"
              href={link}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open post on {platformLabel} <span aria-hidden="true">↗</span>
            </a>
          ) : (
            <span className="comments-post-missing">Post link unavailable</span>
          )}
        </div>

        <article className="comment-bubble">
          <div className="comment-bubble-meta">
            <span
              className={`comment-avatar sm ${item.fromPage ? 'from-page' : ''}`}
              aria-hidden="true"
            >
              {initialsOf(author)}
            </span>
            <b>{author}</b>
            {item.fromPage ? <span className="comment-page-tag">{ownerTag}</span> : null}
            <time dateTime={time ?? undefined}>{fullDate(time, mounted)}</time>
          </div>
          <p className="comment-bubble-text">{item.message ?? 'No text in this comment.'}</p>
          <div className="comment-bubble-foot">
            <span className="comments-mono">Comment {item.externalCommentId}</span>
            {link ? (
              <a
                className="comments-inline-link"
                href={link}
                target="_blank"
                rel="noopener noreferrer"
              >
                View comment on {platformLabel} <span aria-hidden="true">↗</span>
              </a>
            ) : null}
          </div>
        </article>

        <div className="comments-context-row">
          <span className="comments-context-label">Post ID</span>
          <code className="comments-code">{item.externalPostId}</code>
          {item.parentExternalId ? (
            <>
              <span className="comments-context-label">Parent comment</span>
              <code className="comments-code">{item.parentExternalId}</code>
            </>
          ) : null}
          {item.authorId ? (
            <>
              <span className="comments-context-label">Author ID</span>
              <code className="comments-code">{item.authorId}</code>
            </>
          ) : null}
        </div>
      </div>

      <div className="comments-reply">
        {canReply ? (
          <>
            <label
              className="section-label"
              htmlFor={`comment-reply-${item.id}`}
            >
              Public reply as{' '}
              {item.accountName ??
                (item.platform === 'instagram' || item.platform === 'threads'
                  ? 'the account'
                  : 'the Page')}
            </label>
            <form action={submit} className="comment-reply-form">
              <input type="hidden" name="platform" value={item.platform} />
              <div className="comment-reply-box">
                <textarea
                  id={`comment-reply-${item.id}`}
                  name="message"
                  rows={2}
                  placeholder="Write a public reply…"
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                />
                <button className="btn primary" type="submit" disabled={pending}>
                  {pending ? 'Posting…' : 'Post reply'}
                </button>
              </div>
            </form>
            {result ? (
              <div
                className={`comment-reply-result ${result.ok ? 'ok' : 'bad'}`}
                role="status"
              >
                {result.message}
              </div>
            ) : (
              <div className="comment-reply-hint">
                This posts a public reply under the selected item as{' '}
                {item.accountName ?? 'the account'}. It is not a private message.
              </div>
            )}
          </>
        ) : item.fromPage ? (
          <div className="comments-note">
            Posted by the {platformLabel} account itself. It stays visible here for context and
            does not need a reply.
          </div>
        ) : (
          <div className="comments-note">
            Replies are disabled for {statusLabel(item.status).toLowerCase()} comments.
          </div>
        )}
      </div>
    </section>
  );
}

export function CommentsBoard({
  comments,
  platform = 'facebook',
}: {
  comments: CommentItem[];
  platform?: 'facebook' | 'instagram' | 'threads';
}) {
  const [filter, setFilter] = useState<CommentFilter>('all');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(comments[0]?.id ?? null);

  const counts = useMemo(
    () => ({
      all: comments.length,
      visitors: comments.filter((comment) => !comment.fromPage).length,
      page: comments.filter((comment) => comment.fromPage).length,
    }),
    [comments]
  );

  const filtered = useMemo(() => {
    const byType =
      filter === 'visitors'
        ? comments.filter((comment) => !comment.fromPage)
        : filter === 'page'
          ? comments.filter((comment) => comment.fromPage)
          : comments;
    const needle = query.trim().toLowerCase();
    if (!needle) return byType;
    return byType.filter((comment) => {
      const haystack = [
        comment.authorName ?? '',
        comment.message ?? '',
        comment.accountName ?? '',
        comment.externalPostId,
        comment.externalCommentId,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [comments, filter, query]);

  useEffect(() => {
    if (filtered.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !filtered.some((comment) => comment.id === selectedId)) {
      setSelectedId(filtered[0]!.id);
    }
  }, [filtered, selectedId]);

  const selected = filtered.find((comment) => comment.id === selectedId) ?? null;

  if (comments.length === 0) {
    return (
      <div className="comments-empty-state">
        <div className="comments-empty-icon" aria-hidden="true">
          ⌘
        </div>
        <div>
          <span className="section-label">
            {platform === 'threads'
              ? 'Threads · Public replies'
              : platform === 'instagram'
                ? 'Instagram · Public comments'
                : 'Facebook Pages · Public comments'}
          </span>
          <h3>{platform === 'threads' ? 'No replies yet' : 'No comments yet'}</h3>
          <p>
            {platform === 'threads'
              ? 'Connect a Threads profile, publish a post from Relay, and enable THREADS_REPLIES_ENABLED. Public replies sync here; replies are public and separate from Messenger.'
              : platform === 'instagram'
                ? 'Connect an Instagram professional account and subscribe the comments webhook, then comment on one of its posts. New comments appear here automatically.'
                : 'Connect a Facebook Page, then comment on one of its posts. Existing and new comments sync here automatically, or use Sync comments to refresh immediately.'}
          </p>
          <Link className="btn primary sm" href="/channels">
            Open Channels
          </Link>
        </div>
      </div>
    );
  }

  const factors = filtersLabel(platform);
  const filters: Array<{ key: CommentFilter; label: string; count: number }> = [
    { key: 'all', label: 'All', count: counts.all },
    { key: 'visitors', label: 'Visitors', count: counts.visitors },
    { key: 'page', label: factors, count: counts.page },
  ];

  return (
    <div className="comments-layout">
      <section className="comments-panel comments-list-panel" aria-label="Facebook comments list">
        <div className="comments-list-head">
          <div className="comments-list-heading">
            <span className="section-label">Comments inbox</span>
            <span className="comments-total">{comments.length}</span>
          </div>
          <div className="comments-search">
            <span className="comments-search-icon" aria-hidden="true">
              ⌕
            </span>
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search comments or authors…"
              aria-label="Search comments or authors"
            />
            {query ? (
              <button
                type="button"
                className="comments-search-clear"
                aria-label="Clear search"
                onClick={() => setQuery('')}
              >
                ×
              </button>
            ) : null}
          </div>
          <div className="comments-filter" role="tablist" aria-label="Filter comments">
            {filters.map((entry) => (
              <button
                key={entry.key}
                type="button"
                role="tab"
                aria-selected={filter === entry.key}
                className="comments-filter-btn"
                data-active={filter === entry.key}
                onClick={() => setFilter(entry.key)}
              >
                <span>{entry.label}</span>
                <em>{entry.count}</em>
              </button>
            ))}
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="comments-list-empty">
            <b>No matching comments</b>
            <span>
              {query.trim()
                ? 'Try a different search or clear the search box.'
                : 'No comments match this filter yet.'}
            </span>
            {query.trim() ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => setQuery('')}
              >
                Clear search
              </button>
            ) : null}
          </div>
        ) : (
          <div className="comments-list">
            {filtered.map((comment) => (
              <CommentRow
                key={comment.id}
                item={comment}
                active={comment.id === selectedId}
                onSelect={() => setSelectedId(comment.id)}
              />
            ))}
          </div>
        )}

        <div className="comments-list-foot">
          <span className="comments-live-dot" aria-hidden="true" />
          <span>
            Showing {filtered.length} of {comments.length}
          </span>
          <span aria-hidden="true">·</span>
          <span>Auto-syncs every 20s</span>
        </div>
      </section>

      {selected ? (
        <CommentDetail key={selected.id} item={selected} />
      ) : (
        <section className="comments-detail comments-detail-empty">
          <span className="comments-empty-glyph" aria-hidden="true">
            ◌
          </span>
          <b>Select a comment</b>
          <p>Pick a comment from the list to view its post link and reply.</p>
        </section>
      )}
    </div>
  );
}

export function SyncCommentsButton({
  platform = 'facebook',
}: {
  platform?: 'facebook' | 'instagram' | 'threads';
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<CommentReplyResult | null>(null);
  const isThreads = platform === 'threads';

  return (
    <>
      <button
        className="btn sm comments-sync-btn"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            const outcome = isThreads ? await syncThreadsReplies() : await syncComments();
            setResult(outcome);
            router.refresh();
          })
        }
      >
        {pending ? <span className="comments-spinner" aria-hidden="true" /> : null}
        {pending ? 'Syncing…' : isThreads ? 'Sync replies' : 'Sync comments'}
      </button>
      {result ? (
        <span
          role="status"
          className={`comments-sync-result ${result.ok ? 'ok' : 'bad'}`}
        >
          {result.message}
        </span>
      ) : null}
    </>
  );
}
