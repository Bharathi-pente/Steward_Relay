'use client';

import { useState, useTransition, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { connectMastodon, disconnectMastodon } from './mastodon-actions';

export interface MastodonAccountView {
  id: string;
  displayName: string | null;
  username: string | null;
  instanceOrigin: string;
  status: string;
  needsReconnect: boolean;
}

export function MastodonPanel({ accounts }: { accounts: MastodonAccountView[] }) {
  const router = useRouter();
  const [instance, setInstance] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function connect(targetInstance: string, event?: FormEvent): void {
    event?.preventDefault();
    const domain = targetInstance.trim();
    if (!domain) {
      setMessage('Enter your Mastodon instance domain, for example mastodon.social.');
      return;
    }
    setMessage(null);
    startTransition(async () => {
      const result = await connectMastodon(domain);
      if (!result.ok || !result.url) {
        setMessage(result.error ?? 'Could not start Mastodon.');
        return;
      }
      window.location.href = result.url;
    });
  }

  function disconnect(accountId: string): void {
    setMessage(null);
    startTransition(async () => {
      const result = await disconnectMastodon(accountId);
      if (!result.ok) setMessage(result.error ?? 'Could not disconnect.');
      else router.refresh();
    });
  }

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark" style={{ background: '#ede9fe', color: '#563acc' }}>
          MA
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            {accounts[0]?.displayName ?? 'Mastodon'}
            <span className="chip info">dynamic instances</span>
            {accounts.some((account) => account.status === 'active') ? (
              <span className="chip ok">connected</span>
            ) : null}
          </div>
          <div className="channel-sub">
            Article/status publishing
            <span className="dot-sep" />
            Per-instance OAuth
            <span className="dot-sep" />
            {accounts.length} connection{accounts.length === 1 ? '' : 's'}
          </div>
        </div>
        <div className="channel-actions">
          {accounts.length > 0 ? (
            <button
              className="btn sm"
              type="button"
              disabled={pending}
              onClick={() => {
                const first = accounts[0]!;
                connect(first.instanceOrigin);
              }}
            >
              {pending ? 'Opening…' : 'Connect another account'}
            </button>
          ) : null}
        </div>
      </div>

      <div className="channel-body">
        <div className="section-label" style={{ marginBottom: 6 }}>
          Connect a Mastodon instance
        </div>
        <p className="hint" style={{ marginTop: 0, marginBottom: 10 }}>
          Enter the domain of the Mastodon server hosting your account (for example{' '}
          <code className="mono">mastodon.social</code>). Relay validates the instance, registers
          its own app on that server, and redirects you to authorize it. No client ID/secret is
          needed here.
        </p>
        <form onSubmit={(event) => connect(instance, event)}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', maxWidth: 560 }}>
            <input
              className="field mono"
              value={instance}
              onChange={(event) => setInstance(event.currentTarget.value)}
              placeholder="mastodon.social"
              aria-label="Mastodon instance domain"
              autoComplete="off"
              spellCheck={false}
              style={{ flex: '1 1 220px' }}
            />
            <button className="btn primary sm" type="submit" disabled={pending || !instance.trim()}>
              {pending ? 'Opening Mastodon…' : 'Connect Mastodon'}
            </button>
          </div>
        </form>

        {accounts.length > 0 ? (
          <div className="chat-list" style={{ marginTop: 14 }}>
            {accounts.map((account) => (
              <div className="chat-row" key={account.id} style={{ flexWrap: 'wrap' }}>
                <div className="avatar sm">
                  {(account.displayName ?? 'MA').slice(0, 2).toUpperCase()}
                </div>
                <div className="who">
                  <b>{account.displayName ?? 'Mastodon account'}</b>
                  <div className="mono">
                    {account.username ?? account.instanceOrigin}
                  </div>
                </div>
                <span
                  className={`chip ${
                    account.status === 'active' ? 'ok' : account.needsReconnect ? 'warn' : 'bad'
                  }`}
                >
                  {account.needsReconnect ? 'needs reconnect' : account.status}
                </span>
                <button
                  className="btn sm"
                  disabled={pending}
                  onClick={() => connect(account.instanceOrigin)}
                >
                  Reconnect
                </button>
                <button
                  className="btn sm danger"
                  disabled={pending}
                  onClick={() => disconnect(account.id)}
                >
                  Disconnect
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {message ? <div className="feedback bad">{message}</div> : null}

        <p className="hint" style={{ marginTop: 12 }}>
          Mastodon direct posts are mention-based, not encrypted DMs. Publishing uses the account you
          select in Publish → Mastodon; disconnecting removes Relay&apos;s token but does not delete
          provider posts.
        </p>
      </div>
    </article>
  );
}
