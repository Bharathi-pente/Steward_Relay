'use client';

import { useActionState, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  connectBlueskyChannel,
  disconnectBlueskyAccount,
  refreshBlueskySession,
} from './bluesky-actions';
import type { ActionState } from './telegram-actions';

export interface BlueskyAccountView {
  id: string;
  displayName: string | null;
  username: string | null;
  status: string;
  did: string;
  messaging: boolean;
}

/**
 * Bluesky card.
 *
 * V1 uses an app password: Relay opens an AT Protocol session and stores only
 * the sealed JWTs. The DID is the stable identity; the handle is a label.
 */
export function BlueskyPanel({ accounts }: { accounts: BlueskyAccountView[] }) {
  if (accounts.length === 0) return <ConnectCard standalone />;

  return (
    <>
      {accounts.map((account) => (
        <AccountCard key={account.id} account={account} />
      ))}

      <details className="advanced">
        <summary>Connect another Bluesky account</summary>
        <div style={{ marginTop: 10 }}>
          <ConnectCard />
        </div>
      </details>
    </>
  );
}

function ConnectCard({ standalone = false }: { standalone?: boolean }) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(
    connectBlueskyChannel,
    {}
  );

  const body = (
    <>
      <p className="lede" style={{ margin: '0 0 14px' }}>
        Create an app password at <b>bsky.app → Settings → App passwords</b>. Relay stores the
        sealed session, never the password. Enable DM access only if Relay should read and send
        Bluesky chats.
      </p>

      <form action={formAction}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 520 }}>
          <input
            className="field mono"
            name="handle"
            placeholder="name.bsky.social"
            autoComplete="off"
            spellCheck={false}
          />
          <input
            className="field mono"
            name="appPassword"
            type="password"
            placeholder="App password (xxxx-xxxx-xxxx-xxxx)"
            autoComplete="off"
            spellCheck={false}
          />
          <label className="row" style={{ gap: 8, fontSize: 13 }}>
            <input type="checkbox" name="enableMessaging" defaultChecked />
            Enable direct-message sync
          </label>
          <button
            className="btn primary"
            type="submit"
            disabled={pending}
            style={{ alignSelf: 'flex-start' }}
          >
            {pending ? 'Connecting…' : 'Connect Bluesky'}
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
          <div className="channel-mark" style={{ background: '#e8f2ff', color: '#0070d8' }}>
            BS
          </div>
          <div>
            <div className="channel-name">Connect Bluesky</div>
            <div className="channel-sub">App password · publishing and DMs</div>
          </div>
        </div>
        <div className="channel-body">{body}</div>
      </div>
    );
  }

  return <div className="card">{body}</div>;
}

function AccountCard({ account }: { account: BlueskyAccountView }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState<ActionState | null>(null);

  const active = account.status === 'active';

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark" style={{ background: '#e8f2ff', color: '#0070d8' }}>
          BS
        </div>

        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            {account.displayName ?? account.username ?? 'Bluesky'}
            <span className={`chip ${active ? 'ok' : 'warn'}`}>
              {active ? 'connected' : account.status}
            </span>
            <span className={`chip ${account.messaging ? 'info' : 'neutral'}`}>
              {account.messaging ? 'DMs on' : 'publishing only'}
            </span>
          </div>
          <div className="channel-sub">
            AT Protocol · app password
            <span className="dot-sep" />
            <span className="mono">{account.did}</span>
          </div>
        </div>

        <div className="channel-actions">
          <button
            className="btn sm"
            disabled={pending || !active}
            onClick={() =>
              startTransition(async () => {
                setState(await refreshBlueskySession(account.id));
                router.refresh();
              })
            }
          >
            {pending ? 'Refreshing…' : 'Refresh session'}
          </button>
          <button
            className="btn sm danger"
            disabled={pending}
            onClick={() =>
              startTransition(async () => {
                setState(await disconnectBlueskyAccount(account.id));
                router.refresh();
              })
            }
          >
            Disconnect
          </button>
        </div>
      </div>

      <div className="channel-body">
        <div className="details-group">
          <div className="details-row">
            <span className="k">Handle</span>
            <span className="v">{account.username ?? account.displayName ?? '—'}</span>
          </div>
          <div className="details-row">
            <span className="k">DID</span>
            <span className="v" style={{ overflowWrap: 'anywhere' }}>
              {account.did}
            </span>
          </div>
          <div className="details-row">
            <span className="k">DM sync</span>
            <span className="v">{account.messaging ? 'enabled' : 'off'}</span>
          </div>
        </div>

        {active ? (
          <p className="hint">
            Publishing writes an <span className="mono">app.bsky.feed.post</span> record. DMs are
            read by polling; Bluesky has no private-DM webhook.
          </p>
        ) : (
          <div className="note">
            <span>
              This account is disconnected. Reconnect with a fresh app password below to restore
              publishing and DM sync.
            </span>
          </div>
        )}

        {!active ? <ConnectCard /> : null}

        <Feedback state={state} />
      </div>
    </article>
  );
}

function Feedback({ state }: { state: ActionState | null }) {
  if (!state || (!state.message && !state.error)) return null;
  return <div className={`feedback ${state.error ? 'bad' : 'ok'}`}>{state.error ?? state.message}</div>;
}
