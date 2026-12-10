'use client';

import { useActionState, useState, useTransition } from 'react';
import {
  addChat,
  connectBot,
  disconnect,
  enableRelayWebhook,
  reconnectBot,
  sendTest,
  toggleDestination,
  verifyConnection,
  type ActionState,
} from './telegram-actions';
import { ConnectChat } from './connect-chat';

export interface ConnectionView {
  id: string;
  botUsername: string;
  botName: string;
  displayName: string | null;
  status: string;
  webhookStatus: string;
  lastValidatedAt: string | null;
  destinations: Array<{
    id: string;
    chatId: string;
    chatType: string;
    title: string | null;
    enabled: boolean;
  }>;
}

const STATUS_CHIP: Record<string, { label: string; tone: string }> = {
  CONNECTED: { label: 'connected', tone: 'ok' },
  INVALID: { label: 'invalid token', tone: 'bad' },
  DISCONNECTED: { label: 'disconnected', tone: 'warn' },
};

/**
 * Telegram channels.
 *
 * Every connection is listed, not only the healthy ones: a disconnected bot
 * still reserves its id (a bot can only carry one webhook), so hiding it makes
 * re-connecting impossible — the connect form answers "already registered" with
 * nothing to act on.
 */
export function TelegramPanel({ connections }: { connections: ConnectionView[] }) {
  if (connections.length === 0) {
    return <ConnectCard standalone />;
  }

  const live = connections.filter((connection) => connection.status === 'CONNECTED');
  const needsAttention = connections.filter((connection) => connection.status !== 'CONNECTED');

  return (
    <>
      {live.map((connection) => (
        <ConnectionCard key={connection.id} connection={connection} />
      ))}

      {needsAttention.length > 0 ? (
        <>
          <div className="section-label" style={{ margin: '18px 0 8px' }}>
            Needs attention
          </div>
          {needsAttention.map((connection) => (
            <ReconnectCard key={connection.id} connection={connection} />
          ))}
        </>
      ) : null}

      <details className="advanced">
        <summary>Connect another bot</summary>
        <div style={{ marginTop: 10 }}>
          <ConnectCard />
        </div>
      </details>
    </>
  );
}

function ConnectCard({ standalone = false }: { standalone?: boolean }) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(connectBot, {});

  const body = (
    <>
      <p className="lede" style={{ margin: '0 0 14px' }}>
        Create a bot with{' '}
        <a href="https://t.me/BotFather" target="_blank" rel="noreferrer">
          BotFather
        </a>
        , then paste its token. Relay validates it with Telegram before storing anything,
        encrypts it at rest, and never shows it again.
      </p>

      <form action={formAction}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 460 }}>
          <input className="field" name="displayName" placeholder="Label (optional)" />
          <input
            className="field mono"
            name="botToken"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="123456789:AAH…"
          />
          <button className="btn primary" type="submit" disabled={pending} style={{ alignSelf: 'flex-start' }}>
            {pending ? 'Validating…' : 'Validate & connect'}
          </button>
        </div>
      </form>

      <Feedback state={state} />
    </>
  );

  if (standalone) {
    return (
      <div className="channel">
        <div className="channel-head">
          <div className="channel-mark tg">TG</div>
          <div>
            <div className="channel-name">Connect a Telegram bot</div>
            <div className="channel-sub">The only channel wired up in this build</div>
          </div>
        </div>
        <div className="channel-body">{body}</div>
      </div>
    );
  }

  return <div className="card">{body}</div>;
}

/**
 * A connection that is not usable, with the one action that fixes it.
 *
 * Reconnecting keeps the row and its chats; a new token for the same bot is a
 * rotation, not a new connection.
 */
function ReconnectCard({ connection }: { connection: ConnectionView }) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(reconnectBot, {});
  const chip = STATUS_CHIP[connection.status] ?? { label: connection.status.toLowerCase(), tone: 'neutral' };

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark tg">TG</div>
        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            @{connection.botUsername}
            <span className={`chip ${chip.tone}`}>{chip.label}</span>
          </div>
          <div className="channel-sub">
            {connection.botName}
            <span className="dot-sep" />
            {connection.displayName ?? 'Telegram bot'}
            <span className="dot-sep" />
            its bot id is still reserved
          </div>
        </div>
      </div>

      <div className="channel-body">
        <div className="note">
          This connection was disconnected, so Relay no longer holds its token. Telegram still
          reserves the bot id, which is why connecting it again says “already registered”.
          Paste a token for the same bot to restore it — its chats are kept, but stay paused
          until you re-enable them.
        </div>

        <form action={formAction}>
          <input type="hidden" name="connectionId" value={connection.id} />
          <div className="row">
            <input
              className="field mono"
              name="botToken"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="123456789:AAH…"
              style={{ flex: 1 }}
            />
            <button className="btn primary" type="submit" disabled={pending}>
              {pending ? 'Reconnecting…' : 'Reconnect'}
            </button>
          </div>
        </form>

        <Feedback state={state} />
      </div>
    </article>
  );
}

function ConnectionCard({ connection }: { connection: ConnectionView }) {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<ActionState | null>(null);
  const [chatState, chatAction, chatPending] = useActionState<ActionState, FormData>(addChat, {});
  const [sendState, sendAction, sendPending] = useActionState<ActionState, FormData>(sendTest, {});
  const [reconnectState, reconnectAction, reconnectPending] = useActionState<ActionState, FormData>(
    reconnectBot,
    {}
  );

  const enabled = connection.destinations.filter((chat) => chat.enabled);
  const paused = connection.destinations.filter((chat) => !chat.enabled);
  const webhookLive = connection.webhookStatus === 'ACTIVE';

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark tg">TG</div>

        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            @{connection.botUsername}
            <span className="chip ok">connected</span>
            {webhookLive ? (
              <span className="chip info">webhook live</span>
            ) : (
              <span className="chip neutral">webhook off</span>
            )}
            {connection.destinations.length > 0 && enabled.length === 0 ? (
              <span className="chip warn">all chats paused</span>
            ) : null}
          </div>
          <div className="channel-sub">
            {connection.botName}
            <span className="dot-sep" />
            {connection.displayName ?? 'Telegram bot'}
            <span className="dot-sep" />
            verified{' '}
            {connection.lastValidatedAt
              ? new Date(connection.lastValidatedAt).toLocaleDateString('en-GB', {
                  day: 'numeric',
                  month: 'short',
                  year: 'numeric',
                })
              : 'never'}
          </div>
        </div>

        <div className="channel-actions">
          <button
            className="btn sm"
            disabled={pending}
            onClick={() =>
              startTransition(async () => {
                setMessage(await verifyConnection(connection.id));
              })
            }
          >
            {pending ? 'Verifying…' : 'Verify'}
          </button>

          {!webhookLive ? (
            <button
              className="btn sm"
              onClick={async () => setMessage(await enableRelayWebhook(connection.id))}
            >
              Enable webhook
            </button>
          ) : null}

          <button
            className="btn sm danger"
            onClick={async () => setMessage(await disconnect(connection.id))}
          >
            Disconnect
          </button>
        </div>
      </div>

      <div className="channel-body">
        {connection.destinations.length > 0 ? (
          <div>
            <div className="section-label" style={{ marginBottom: 8 }}>
              {enabled.length > 0
                ? `Sending to ${enabled.length} chat${enabled.length === 1 ? '' : 's'}`
                : `${paused.length} chat${paused.length === 1 ? '' : 's'} paused`}
            </div>

            {enabled.length === 0 ? (
              <div className="note" style={{ marginBottom: 10, alignItems: 'center' }}>
                <span style={{ flex: 1 }}>
                  These chats are paused, so Relay will not send until one is enabled. A
                  disconnect pauses every chat — it never deletes them.
                </span>
                <button
                  className="btn sm"
                  disabled={pending}
                  onClick={() =>
                    startTransition(async () => {
                      for (const chat of paused) {
                        await toggleDestination(connection.id, chat.id, true);
                      }
                      setMessage({
                        ok: true,
                        message: `Enabled ${paused.length} chat${paused.length === 1 ? '' : 's'}.`,
                      });
                    })
                  }
                >
                  {pending ? 'Enabling…' : 'Enable all'}
                </button>
              </div>
            ) : null}

            <div className="chat-list">
              {connection.destinations.map((chat) => (
                <div className="chat-row" key={chat.id}>
                  <div className="avatar sm">{(chat.title ?? chat.chatId).slice(0, 2).toUpperCase()}</div>
                  <div className="who">
                    <b>{chat.title ?? chat.chatId}</b>
                    <div>
                      {chat.chatType} · {chat.chatId}
                    </div>
                  </div>
                  <span className={`chip ${chat.enabled ? 'ok' : 'warn'}`}>
                    {chat.enabled ? 'active' : 'paused'}
                  </span>
                  <button
                    className="btn sm"
                    disabled={pending}
                    onClick={() =>
                      startTransition(async () => {
                        setMessage(
                          await toggleDestination(connection.id, chat.id, !chat.enabled)
                        );
                      })
                    }
                  >
                    {chat.enabled ? 'Pause' : 'Enable'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="connected-banner" style={{ background: 'var(--warn-soft)', borderColor: '#fde68a' }}>
            <div className="tick" style={{ background: 'var(--warn)' }}>
              !
            </div>
            <div>
              <b style={{ fontSize: 14 }}>No chat connected yet</b>
              <div className="mono" style={{ color: 'var(--warn)' }}>
                The bot exists, but it has nowhere to send. Connect a chat below.
              </div>
            </div>
          </div>
        )}

        {enabled.length > 0 ? (
          <form action={sendAction}>
            <input type="hidden" name="connectionId" value={connection.id} />
            <input type="hidden" name="destinationId" value={enabled[0]!.id} />
            <div className="row">
              <input
                className="field"
                name="text"
                defaultValue="Hello from Steward Relay"
                maxLength={500}
                style={{ flex: 1 }}
              />
              <button className="btn primary" type="submit" disabled={sendPending}>
                {sendPending ? 'Sending…' : 'Send test'}
              </button>
            </div>
          </form>
        ) : null}

        <ConnectChat
          connectionId={connection.id}
          botUsername={connection.botUsername}
          hasChat={connection.destinations.length > 0}
        />

        <Feedback state={message} />
        <Feedback state={sendState} />

        <details className="advanced">
          <summary>Advanced</summary>

          <form action={chatAction} style={{ marginTop: 8 }}>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Enter a chat id
            </div>
            <input type="hidden" name="connectionId" value={connection.id} />
            <div className="row">
              <input
                className="field mono"
                name="chatId"
                placeholder="987654321 or @mychannel"
                style={{ flex: 1 }}
              />
              <button className="btn sm" type="submit" disabled={chatPending}>
                {chatPending ? 'Resolving…' : 'Add chat'}
              </button>
            </div>
          </form>

          <form action={reconnectAction} style={{ marginTop: 12 }}>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Reconnect with a new token
            </div>
            <input type="hidden" name="connectionId" value={connection.id} />
            <div className="row">
              <input
                className="field mono"
                name="botToken"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="123456789:AAH…"
                style={{ flex: 1 }}
              />
              <button className="btn sm" type="submit" disabled={reconnectPending}>
                {reconnectPending ? 'Reconnecting…' : 'Reconnect'}
              </button>
            </div>
          </form>

          <Feedback state={chatState} />
          <Feedback state={reconnectState} />
        </details>
      </div>
    </article>
  );
}

function Feedback({ state }: { state: ActionState | null }) {
  if (!state || (!state.message && !state.error)) return null;
  return <div className={`feedback ${state.error ? 'bad' : 'ok'}`}>{state.error ?? state.message}</div>;
}
