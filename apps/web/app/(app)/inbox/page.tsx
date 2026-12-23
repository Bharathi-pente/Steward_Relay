import Link from 'next/link';
import { Fragment } from 'react';
import {
  clearUnread,
  conversationDeliveryState,
  facebookConversationWindow,
  instagramConversationWindow,
  listConversations,
  listMessages,
  listAccounts,
  listWhatsAppTemplates,
  whatsappConversationWindow,
} from '@relay/core';
import { requireSession } from '@/lib/session';
import { Composer } from './composer';

export const dynamic = 'force-dynamic';

/**
 * The inbox.
 *
 * Every row here is real: it comes from our own tables, written by an inbound
 * webhook from a channel that is actually connected. Nothing is seeded.
 */
export default async function InboxPage({
  searchParams,
}: {
  searchParams: Promise<{ c?: string }>;
}) {
  const { c } = await searchParams;
  const session = await requireSession();

  if (!session.profileId) {
    return (
      <>
        <Header sub="No workspace yet" />
        <div className="page">
          <div className="card empty">
            <b>No profile yet</b>
            Create a profile before connecting a channel.
          </div>
        </div>
      </>
    );
  }

  const [conversations, accounts] = await Promise.all([
    listConversations(session.scope, session.profileId),
    listAccounts(session.scope, session.profileId),
  ]);

  // Every connected channel has an account row, including Telegram and iMessage.
  // Counting only Telegram connections made LINE/Slack/Bluesky look disconnected.
  const connectedAccounts = accounts.filter((row) => row.status === 'active');
  const connected = connectedAccounts.length;
  const connectedPlatforms = [...new Set(connectedAccounts.map((row) => row.platform))];

  if (conversations.length === 0) {
    return (
      <>
        <Header sub="No conversations yet" connected={connected} />
        <div className="page">
          <div className="card empty">
            <b>Nothing has arrived yet</b>
            {connected > 0
              ? `Connected: ${connectedPlatforms.join(', ')}. Send a message from the app and it will appear here.`
              : 'Connect a channel first — Relay only shows conversations it has actually received.'}
            <div>
              <Link className="btn primary" href="/channels">
                {connected > 0 ? 'View connected channels' : 'Connect a channel'}
              </Link>
            </div>
          </div>
        </div>
      </>
    );
  }

  // The open thread is read. Clear before rendering so the list badge and the
  // header total are already gone on the first paint; a genuinely new inbound
  // message bumps the counter again.
  const active = c && conversations.some((row) => row.id === c) ? c : conversations[0]!.id;
  const current = conversations.find((row) => row.id === active)!;
  const currentParticipant = current.participant as {
    name?: string;
    handle?: string;
    platformUserRef?: string;
  };
  const currentName =
    currentParticipant.name ??
    currentParticipant.handle ??
    currentParticipant.platformUserRef ??
    'Unknown contact';
  const currentHandle =
    currentParticipant.handle ?? currentParticipant.platformUserRef ?? current.id.slice(0, 8);

  if (current.unreadCount > 0) {
    await clearUnread(current.id);
    current.unreadCount = 0;
  }

  const unread = conversations.reduce((sum, row) => sum + row.unreadCount, 0);
  const messages = await listMessages(session.scope, active);
  const delivery = await conversationDeliveryState(session.scope, current.id);

  let whatsapp:
    | {
        withinWindow: boolean;
        expiresAt: string | null;
        templates: Array<{ name: string; language: string }>;
      }
    | undefined;
  if (current.platform === 'whatsapp') {
    const [window, templates] = await Promise.all([
      whatsappConversationWindow(current.id),
      listWhatsAppTemplates(session.scope, current.accountId).catch(() => []),
    ]);
    whatsapp = {
      withinWindow: window.withinWindow,
      expiresAt: window.expiresAt,
      templates: templates
        .filter((template) => template.status.toUpperCase() === 'APPROVED')
        .map((template) => ({ name: template.name, language: template.language })),
    };
  }

  let facebook: { withinWindow: boolean; expiresAt: string | null } | undefined;
  if (current.platform === 'facebook') {
    const windowState = await facebookConversationWindow(current.id);
    facebook = { withinWindow: windowState.withinWindow, expiresAt: windowState.expiresAt };
  }

  let instagram: { withinWindow: boolean; expiresAt: string | null } | undefined;
  if (current.platform === 'instagram') {
    const windowState = await instagramConversationWindow(current.id);
    instagram = { withinWindow: windowState.withinWindow, expiresAt: windowState.expiresAt };
  }

  const account = accounts.find((row) => row.id === current.accountId);
  const caps = (account?.capabilities ?? {}) as {
    features?: { typing?: boolean; readReceipts?: boolean; edit?: boolean; reactions?: boolean };
    rules?: { replyWindowHours?: number | null };
  };

  return (
    <>
      <Header
        sub={`${conversations.length} conversation${conversations.length === 1 ? '' : 's'}${
          unread > 0 ? ` · ${unread} unread` : ''
        }`}
        connected={connected}
      />

      <div className="inbox">
        <div className="list">
          <div className="list-head">
            <div className="search">
              <span aria-hidden>⌕</span>
              <span>Search conversations</span>
            </div>
          </div>

          <div className="convs">
            {conversations.map((conv) => {
              const participant = conv.participant as {
                name?: string;
                handle?: string;
                platformUserRef?: string;
              };
              const name =
                participant.name ??
                participant.handle ??
                participant.platformUserRef ??
                'Unknown contact';
              return (
                <Link
                  key={conv.id}
                  href={`/inbox?c=${conv.id}`}
                  className="conv"
                  data-active={conv.id === current.id}
                >
                  <div className="pfp">{initials(name)}</div>
                  <div style={{ minWidth: 0 }}>
                    <div className="nm">
                      {name} <span className="ch">{conv.platform}</span>
                    </div>
                    <div className="pv">{conv.lastMessagePreview ?? '—'}</div>
                  </div>
                  <div className="rt">
                    <span className="tm">{relative(conv.lastMessageAt)}</span>
                    {conv.unreadCount > 0 ? <span className="unread">{conv.unreadCount}</span> : null}
                  </div>
                </Link>
              );
            })}
          </div>
        </div>

        <div className="thread">
          <div className="thead">
            <div className="avatar sm">{initials(currentName)}</div>
            <div style={{ minWidth: 0 }}>
              <b>{currentName}</b>
              <em>
                {current.platform} · {currentHandle}
              </em>
            </div>
            <div className="spacer" />
            <span className="chip neutral">{current.platform}</span>
            {delivery === 'paused' ? <span className="chip warn">paused</span> : null}
          </div>

          <div className="msgs">
            {messages.length === 0 ? (
              <div className="empty">No messages in this thread yet.</div>
            ) : (
              <div className="thread-inner">
                {messages.map((message, index) => {
                  // A date separator between days, computed from the message
                  // timestamps rather than guessed per render.
                  const day = dayOf(message.sentAt);
                  const previous = index > 0 ? dayOf(messages[index - 1]!.sentAt) : null;
                  const showDay = index === 0 || day !== previous;

                  return (
                    <Fragment key={message.id}>
                      {showDay ? <div className="day-divider">{dayLabel(message.sentAt)}</div> : null}
                      <div
                        className={`msg ${message.direction === 'inbound' ? 'in' : 'out'}${
                          message.status === 'failed' ? ' failed' : ''
                        }`}
                      >
                        <div className="bubble">{message.body ?? '(no text)'}</div>
                        <div className="meta">
                          <span>{timeOf(message.sentAt)}</span>
                          {message.direction === 'outbound' ? (
                            <span className={`st ${message.status}`}>{message.status}</span>
                          ) : null}
                        </div>
                      </div>
                    </Fragment>
                  );
                })}
              </div>
            )}
          </div>

          <div className="composer">
            <div className="composer-inner">
              {delivery === 'paused' ? (
                <div className="note" style={{ marginBottom: 10 }}>
                  <span style={{ flex: 1 }}>
                    This chat is paused in Channels, so Relay will refuse every send — here and
                    from the API. Enable it to resume.
                  </span>
                  <Link className="btn sm" href="/channels">
                    Open Channels
                  </Link>
                </div>
              ) : null}

              {whatsapp ? (
                <div
                  className="note"
                  style={{ marginBottom: 10 }}
                >
                  <span style={{ flex: 1 }}>
                    {whatsapp.withinWindow
                      ? `WhatsApp 24-hour customer window is open${
                          whatsapp.expiresAt
                            ? ` until ${new Date(whatsapp.expiresAt).toLocaleString()}`
                            : ''
                        }.`
                      : 'WhatsApp 24-hour customer window is closed. Free-form text is blocked; send an approved template instead.'}
                  </span>
                </div>
              ) : null}

              {facebook ? (
                <div className="note" style={{ marginBottom: 10 }}>
                  <span style={{ flex: 1 }}>
                    {facebook.withinWindow
                      ? `Facebook 24-hour customer window is open${
                          facebook.expiresAt
                            ? ` until ${new Date(facebook.expiresAt).toLocaleString()}`
                            : ''
                        }.`
                      : 'Facebook 24-hour customer window is closed. Ask the contact to message the Page again before replying.'}
                  </span>
                </div>
              ) : null}

              {instagram ? (
                <div className="note" style={{ marginBottom: 10 }}>
                  <span style={{ flex: 1 }}>
                    {instagram.withinWindow
                      ? `Instagram 24-hour customer window is open${
                          instagram.expiresAt
                            ? ` until ${new Date(instagram.expiresAt).toLocaleString()}`
                            : ''
                        }.`
                      : 'Instagram 24-hour customer window is closed. Ask the contact to message again before replying.'}
                  </span>
                </div>
              ) : null}

              <div className="caprow">
                <Cap on={Boolean(caps.features?.typing)} label="typing" />
                <Cap on={Boolean(caps.features?.readReceipts)} label="read receipts" />
                <Cap on={Boolean(caps.features?.edit)} label="edit" />
                <Cap on={Boolean(caps.features?.reactions)} label="reactions" />
                {caps.rules?.replyWindowHours ? (
                  <span className="cap on">{caps.rules.replyWindowHours}h reply window</span>
                ) : (
                  <span className="cap on">no reply window</span>
                )}
              </div>

              <Composer
                conversationId={current.id}
                whatsapp={whatsapp}
                facebook={facebook}
                instagram={instagram}
              />
            </div>
          </div>
        </div>

        <aside className="details">
          <div className="details-head">
            <div className="avatar">{initials(currentName)}</div>
            <b>{currentName}</b>
            <span>{currentHandle}</span>
          </div>

          <div className="details-group">
            <div className="section-label">Conversation</div>
            <div className="details-row">
              <span className="k">Channel</span>
              <span className="v">{current.platform}</span>
            </div>
            <div className="details-row">
              <span className="k">Status</span>
              <span className="v">{current.status}</span>
            </div>
            <div className="details-row">
              <span className="k">Unread</span>
              <span className="v">{current.unreadCount}</span>
            </div>
            <div className="details-row">
              <span className="k">Messages</span>
              <span className="v">{messages.length}</span>
            </div>
          </div>

          <div className="details-group">
            <div className="section-label">Delivery</div>
            <div className="details-row">
              <span className="k">Sending</span>
              <span className="v">
                {delivery === 'paused' ? 'paused' : delivery === 'active' ? 'allowed' : 'unmanaged'}
              </span>
            </div>
            <div className="details-row">
              <span className="k">Reply window</span>
              <span className="v">
                {caps.rules?.replyWindowHours ? `${caps.rules.replyWindowHours}h` : 'none'}
              </span>
            </div>
          </div>

          <Link className="btn sm" href="/channels" style={{ justifyContent: 'center' }}>
            Manage channels
          </Link>
        </aside>
      </div>
    </>
  );
}

function Header({
  sub,
  connected = 0,
}: {
  sub: string;
  connected?: number;
}) {
  return (
    <div className="inbox-head">
      <div className="topbar" style={{ marginBottom: 0 }}>
        <h2>Inbox</h2>
        <span className="sub">{sub}</span>
        <div className="spacer" />
        <Link className="btn sm" href="/inbox/comments">
          Comments
        </Link>
        {connected > 0 ? (
          <span className="chip ok">{connected} channel{connected === 1 ? '' : 's'} connected</span>
        ) : (
          <span className="chip warn">no channel connected</span>
        )}
      </div>
    </div>
  );
}

function Cap({ on, label }: { on: boolean; label: string }) {
  return <span className={`cap ${on ? 'on' : 'off'}`}>{label}</span>;
}

function initials(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '#';

  // A phone-number contact has no letters; its last two digits read better
  // than a lone "+".
  if (parts.length === 1 && /^\d+$/.test(parts[0]!)) return parts[0]!.slice(-2);

  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

function dayOf(iso: string): string {
  return new Date(iso).toDateString();
}

function dayLabel(iso: string): string {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);

  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';

  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function relative(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function timeOf(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
