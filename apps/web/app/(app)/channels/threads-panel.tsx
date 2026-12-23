'use client';

import { useEffect, useActionState, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  checkThreadsHealth,
  connectThreads,
  disconnectThreads,
  removeThreadsApp,
  saveThreadsApp,
  type ThreadsAppFormState,
} from './threads-actions';

const THREADS_DEFAULT_SCOPES = 'threads_basic,threads_content_publish';

export interface ThreadsAccountView {
  id: string;
  displayName: string | null;
  status: string;
  username: string | null;
  threadsUserId: string;
  needsReconnect: boolean;
}

export interface ThreadsAppView {
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
  scopes?: string | null;
}

type Notice = { tone: 'ok' | 'bad' | 'warn'; text: string };

export function ThreadsPanel({
  accounts,
  app,
  suggestedRedirect,
}: {
  accounts: ThreadsAccountView[];
  app: ThreadsAppView;
  suggestedRedirect: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [editing, setEditing] = useState(!app.configured);
  const [formState, formAction, saving] = useActionState<ThreadsAppFormState, FormData>(
    saveThreadsApp,
    {}
  );

  useEffect(() => {
    if (formState.ok) {
      setEditing(false);
      setNotice({ tone: 'ok', text: formState.message ?? 'Threads application saved.' });
      router.refresh();
    } else if (formState.error) {
      setNotice({ tone: 'bad', text: formState.error });
    }
  }, [formState.ok, formState.error, formState.message, router]);

  const hasActive = accounts.some((account) => account.status === 'active');
  const connectedCount = accounts.filter((account) => account.status === 'active').length;

  function connect(): void {
    setNotice(null);
    startTransition(async () => {
      const result = await connectThreads();
      if (!result.ok || !result.url) {
        setNotice({ tone: 'bad', text: result.error ?? 'Could not start Threads.' });
        return;
      }
      window.location.href = result.url;
    });
  }

  function disconnect(accountId: string): void {
    setNotice(null);
    startTransition(async () => {
      const result = await disconnectThreads(accountId);
      setNotice({
        tone: result.ok ? 'ok' : 'bad',
        text: result.ok ? 'Threads profile disconnected.' : result.error ?? 'Could not disconnect.',
      });
      router.refresh();
    });
  }

  function health(accountId: string): void {
    setNotice(null);
    startTransition(async () => {
      const result = await checkThreadsHealth(accountId);
      setNotice({
        tone: result.ok ? 'ok' : 'warn',
        text: result.message ?? result.error ?? 'Threads health check failed.',
      });
    });
  }

  return (
    <article className="channel">
      <div className="channel-head">
        <div
          className="channel-mark"
          style={{ background: 'linear-gradient(135deg, #111111, #3a3a3a)', color: '#fff' }}
        >
          TH
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            {accounts[0]?.displayName ?? 'Threads'}
            <span className={`chip ${app.configured ? 'info' : 'neutral'}`}>
              {app.configured ? 'app configured' : 'app not configured'}
            </span>
            {hasActive ? <span className="chip ok">connected</span> : null}
          </div>
          <div className="channel-sub">
            Threads profiles
            <span className="dot-sep" />
            {connectedCount} connected
          </div>
        </div>
        <div className="channel-actions">
          <button
            className="btn primary sm"
            type="button"
            onClick={connect}
            disabled={pending || !app.configured}
            title={app.configured ? undefined : 'Save the Threads app first'}
          >
            {pending
              ? 'Opening Threads login…'
              : hasActive
                ? 'Connect another Threads profile'
                : 'Connect Threads'}
          </button>
        </div>
      </div>

      <div className="channel-body">
        {notice ? (
          <div className={`feedback ${notice.tone === 'ok' ? 'ok' : notice.tone === 'bad' ? 'bad' : 'warn'}`}>
            {notice.text}
          </div>
        ) : null}

        {app.configured && !editing ? (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Threads application
            </div>
            <div className="details-row" style={{ marginBottom: 6 }}>
              <span className="k">App ID</span>
              <span className="v">{app.clientId}</span>
            </div>
            <div className="details-row" style={{ marginBottom: 6 }}>
              <span className="k">Scopes</span>
              <span className="v">{app.scopes ?? THREADS_DEFAULT_SCOPES}</span>
            </div>
            <div className="details-row">
              <span className="k">Redirect URI</span>
              <span className="v" style={{ maxWidth: 420, overflowWrap: 'anywhere' }}>
                {app.redirectUri}
              </span>
            </div>
            <p className="hint">
              Register the redirect URI above in Meta → Use cases → Access the Threads API →
              Customize → Settings. Each connected profile authorizes its own OAuth token; no
              Facebook Page picker is required.
            </p>
            <button className="btn sm" type="button" onClick={() => setEditing(true)}>
              Change application
            </button>
          </div>
        ) : (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Threads application settings
            </div>
            <p className="hint" style={{ marginTop: 0, marginBottom: 10 }}>
              Use the Threads App ID and App Secret from the Threads use case — not the Facebook or
              Instagram app credentials. The secret is encrypted and never shown again.
            </p>
            <form action={formAction}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 600 }}>
                <input
                  className="field mono"
                  name="clientId"
                  defaultValue={app.clientId ?? ''}
                  placeholder="Threads App ID"
                  aria-label="Threads App ID"
                  autoComplete="off"
                  spellCheck={false}
                  required
                />
                <input
                  className="field mono"
                  name="clientSecret"
                  type="password"
                  placeholder="Threads App Secret"
                  aria-label="Threads App Secret"
                  autoComplete="off"
                  spellCheck={false}
                  required
                />
                <input
                  className="field mono"
                  name="redirectUri"
                  defaultValue={app.redirectUri ?? suggestedRedirect}
                  placeholder="https://your-host/api/v1/connect/threads/callback"
                  aria-label="Threads redirect URI"
                  spellCheck={false}
                  required
                />
                <input
                  className="field mono"
                  name="scopes"
                  defaultValue={
                    app.scopes ??
                    (process.env.NEXT_PUBLIC_THREADS_REPLIES_ENABLED === 'true'
                      ? `${THREADS_DEFAULT_SCOPES},threads_read_replies`
                      : THREADS_DEFAULT_SCOPES)
                  }
                  placeholder={THREADS_DEFAULT_SCOPES}
                  aria-label="Threads OAuth scopes"
                  spellCheck={false}
                />
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button className="btn primary sm" type="submit" disabled={saving}>
                    {saving ? 'Saving…' : 'Save Threads app'}
                  </button>
                  {app.configured ? (
                    <button
                      className="btn ghost sm"
                      type="button"
                      onClick={() => setEditing(false)}
                    >
                      Cancel
                    </button>
                  ) : null}
                </div>
              </div>
            </form>
            {app.configured ? (
              <button
                className="btn danger sm"
                style={{ marginTop: 12 }}
                type="button"
                disabled={pending || saving}
                onClick={() =>
                  startTransition(async () => {
                    const result = await removeThreadsApp();
                    if (!result.ok) {
                      setNotice({ tone: 'bad', text: result.error ?? 'Could not remove the app.' });
                    } else {
                      setNotice({ tone: 'ok', text: 'Threads app removed.' });
                      setEditing(true);
                      router.refresh();
                    }
                  })
                }
              >
                Remove Threads app
              </button>
            ) : null}
          </div>
        )}

        {accounts.length > 0 ? (
          <div style={{ marginTop: 16 }}>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Connected Threads profiles
            </div>
            {accounts.map((account) => (
              <div key={account.id} className="chat-row" style={{ flexWrap: 'wrap' }}>
                <div className="avatar sm">TH</div>
                <div className="who">
                  <b>{account.displayName ?? (account.username ? `@${account.username}` : 'Threads profile')}</b>
                  <div className="mono">
                    ID {account.threadsUserId}
                    {account.needsReconnect ? ' · reconnect required' : ` · ${account.status}`}
                  </div>
                </div>
                <button
                  className="btn sm"
                  type="button"
                  disabled={pending}
                  onClick={() => health(account.id)}
                >
                  Check token
                </button>
                <button
                  className="btn ghost sm"
                  type="button"
                  disabled={pending}
                  onClick={() => {
                    setNotice(null);
                    connect();
                  }}
                >
                  Reconnect
                </button>
                <button
                  className="btn danger sm"
                  type="button"
                  disabled={pending}
                  onClick={() => disconnect(account.id)}
                >
                  Disconnect
                </button>
              </div>
            ))}
          </div>
        ) : (
          <p className="hint" style={{ marginTop: 12 }}>
            No Threads profile connected yet. Save the app, register the redirect URI in Meta, then
            click Connect Threads.
          </p>
        )}
      </div>
    </article>
  );
}
