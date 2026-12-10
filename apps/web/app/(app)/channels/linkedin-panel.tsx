'use client';

import { useActionState, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  connectLinkedIn,
  disconnectLinkedIn,
  removeLinkedInApp,
  saveLinkedInApp,
  type LinkedInAppFormState,
} from './linkedin-actions';

export interface LinkedInAccountView {
  id: string;
  displayName: string | null;
  status: string;
  needsReconnect: boolean;
}

export interface LinkedInAppView {
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
}

/**
 * LinkedIn card.
 *
 * A publishing channel, so the copy talks about posting, not messaging. The
 * developer application is configured here rather than in `.env`: the operator
 * enters the client id and secret once, the secret is sealed server-side, and
 * nothing needs restarting.
 */
export function LinkedInPanel({
  accounts,
  app,
  suggestedRedirect,
}: {
  accounts: LinkedInAccountView[];
  app: LinkedInAppView;
  suggestedRedirect: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState(!app.configured);
  const [formState, formAction, saving] = useActionState<LinkedInAppFormState, FormData>(
    saveLinkedInApp,
    {}
  );

  function connect() {
    startTransition(async () => {
      const result = await connectLinkedIn();
      if (!result.ok || !result.url) {
        setMessage(result.error ?? 'Could not start LinkedIn.');
        return;
      }
      window.location.href = result.url;
    });
  }

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark" style={{ background: '#e8f1fb', color: '#0a66c2' }}>
          in
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            {accounts[0]?.displayName ?? 'LinkedIn'}
            <span className={`chip ${app.configured ? 'info' : 'neutral'}`}>
              {app.configured ? 'app configured' : 'app not configured'}
            </span>
            {accounts.length > 0 ? <span className="chip ok">connected</span> : null}
          </div>
          <div className="channel-sub">
            Publishing only
            <span className="dot-sep" />
            no messaging on these scopes
            <span className="dot-sep" />
            {accounts.length} account{accounts.length === 1 ? '' : 's'}
          </div>
        </div>

        <div className="channel-actions">
          <button
            className="btn primary sm"
            onClick={connect}
            disabled={pending || !app.configured}
            title={app.configured ? undefined : 'Add the LinkedIn application first'}
          >
            {pending ? 'Opening LinkedIn…' : accounts.length > 0 ? 'Reconnect' : 'Connect LinkedIn'}
          </button>
        </div>
      </div>

      <div className="channel-body">
        {app.configured && !editing ? (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Application
            </div>
            <div className="details-row" style={{ marginBottom: 6 }}>
              <span className="k">Client id</span>
              <span className="v">{app.clientId}</span>
            </div>
            <div className="details-row">
              <span className="k">Redirect URI</span>
              <span className="v" style={{ maxWidth: 420, overflowWrap: 'anywhere' }}>
                {app.redirectUri}
              </span>
            </div>
            <p className="hint">
              The redirect URI must be registered in the LinkedIn developer portal, character for
              character.
            </p>
            <button className="btn sm" onClick={() => setEditing(true)}>
              Change application
            </button>
          </div>
        ) : (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              LinkedIn application
            </div>
            <p className="hint" style={{ marginTop: 0, marginBottom: 10 }}>
              From the developer portal: Client ID and Client Secret. The secret is encrypted and
              never shown again. The redirect URI below must also be added to the app&apos;s
              Authorized redirect URLs.
            </p>

            <form action={formAction}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 560 }}>
                <input
                  className="field mono"
                  name="clientId"
                  defaultValue={app.clientId ?? ''}
                  placeholder="Client ID"
                  autoComplete="off"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="clientSecret"
                  type="password"
                  placeholder="Client Secret"
                  autoComplete="off"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="redirectUri"
                  defaultValue={app.redirectUri ?? suggestedRedirect}
                  placeholder="https://your-host/api/v1/connect/linkedin/callback"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="scopes"
                  defaultValue="openid profile w_member_social"
                  placeholder="openid profile w_member_social"
                  spellCheck={false}
                />
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button className="btn primary sm" type="submit" disabled={saving}>
                    {saving ? 'Saving…' : 'Save application'}
                  </button>
                  {app.configured ? (
                    <button className="btn sm" type="button" onClick={() => setEditing(false)}>
                      Cancel
                    </button>
                  ) : null}
                  {app.configured ? (
                    <button
                      className="btn sm danger"
                      type="button"
                      onClick={() =>
                        startTransition(async () => {
                          const result = await removeLinkedInApp();
                          if (!result.ok) setMessage(result.error ?? 'Could not remove it.');
                          setEditing(true);
                          router.refresh();
                        })
                      }
                    >
                      Remove
                    </button>
                  ) : null}
                </div>
              </div>
            </form>

            {formState.error ? <div className="feedback bad">{formState.error}</div> : null}
            {formState.message ? <div className="feedback ok">{formState.message}</div> : null}

            {suggestedRedirect ? (
              <p className="hint">
                Suggested callback for this deployment:{' '}
                <code className="mono">{suggestedRedirect}</code>
              </p>
            ) : (
              <p className="hint">
                Relay is served over http locally, and LinkedIn only accepts https callbacks. Start
                a tunnel to this app and paste that https URL here.
              </p>
            )}
          </div>
        )}

        {accounts.length > 0 ? (
          <div className="chat-list">
            {accounts.map((account) => (
              <div className="chat-row" key={account.id}>
                <div className="avatar sm">
                  {(account.displayName ?? 'in').slice(0, 2).toUpperCase()}
                </div>
                <div className="who">
                  <b>{account.displayName ?? 'LinkedIn member'}</b>
                  <div>member profile · publishing</div>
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
                  onClick={() =>
                    startTransition(async () => {
                      const result = await disconnectLinkedIn(account.id);
                      if (!result.ok) setMessage(result.error ?? 'Could not disconnect.');
                      router.refresh();
                    })
                  }
                >
                  Disconnect
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {message ? <div className="feedback bad">{message}</div> : null}
      </div>
    </article>
  );
}
