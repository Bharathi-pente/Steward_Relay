'use client';

import { useActionState, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  connectYoutube,
  disconnectYoutube,
  refreshYoutubeAccount,
  removeYoutubeApp,
  saveYoutubeApp,
  type YoutubeAppFormState,
} from './youtube-actions';

const YOUTUBE_DEFAULT_SCOPES =
  'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl';

export interface YoutubeAccountView {
  id: string;
  displayName: string | null;
  status: string;
  channelId: string;
  needsReconnect: boolean;
}

export interface YoutubeAppView {
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
}

/**
 * YouTube card — Phase 1: connect a Google account and bind its channel.
 * Video upload is intentionally not offered here until the upload worker lands.
 */
export function YoutubePanel({
  accounts,
  app,
  suggestedRedirect,
}: {
  accounts: YoutubeAccountView[];
  app: YoutubeAppView;
  suggestedRedirect: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState(!app.configured);
  const [formState, formAction, saving] = useActionState<YoutubeAppFormState, FormData>(
    saveYoutubeApp,
    {}
  );

  function connect(): void {
    startTransition(async () => {
      const result = await connectYoutube();
      if (!result.ok || !result.url) {
        setMessage(result.error ?? 'Could not start YouTube.');
        return;
      }
      window.location.href = result.url;
    });
  }

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark" style={{ background: '#ffe8eb', color: '#cc0000' }}>
          YT
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            {accounts[0]?.displayName ?? 'YouTube'}
            <span className={`chip ${app.configured ? 'info' : 'neutral'}`}>
              {app.configured ? 'app configured' : 'app not configured'}
            </span>
            {accounts.some((account) => account.status === 'active') ? (
              <span className="chip ok">connected</span>
            ) : null}
          </div>
          <div className="channel-sub">
            Video publishing
            <span className="dot-sep" />
            Google OAuth
            <span className="dot-sep" />
            {accounts.length} channel{accounts.length === 1 ? '' : 's'}
          </div>
        </div>

        <div className="channel-actions">
          <button
            className="btn primary sm"
            onClick={connect}
            disabled={pending || !app.configured}
            title={app.configured ? undefined : 'Add the Google application first'}
          >
            {pending ? 'Opening Google…' : accounts.length > 0 ? 'Reconnect' : 'Connect YouTube'}
          </button>
        </div>
      </div>

      <div className="channel-body">
        {app.configured && !editing ? (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Google application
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
              Add the same redirect URI to the Google Cloud OAuth client. Google requires an exact
              match.
            </p>
            <button className="btn sm" onClick={() => setEditing(true)}>
              Change application
            </button>
          </div>
        ) : (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Google Cloud OAuth client
            </div>
            <p className="hint" style={{ marginTop: 0, marginBottom: 10 }}>
              Enable YouTube Data API v3, create a Web application OAuth client, and add the
              redirect URI below. The client secret is encrypted and never shown again.
            </p>

            <form action={formAction}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 560 }}>
                <input
                  className="field mono"
                  name="clientId"
                  defaultValue={app.clientId ?? ''}
                  placeholder="Google client ID"
                  autoComplete="off"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="clientSecret"
                  type="password"
                  placeholder="Google client secret"
                  autoComplete="off"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="redirectUri"
                  defaultValue={app.redirectUri ?? suggestedRedirect}
                  placeholder="https://your-host/api/v1/connect/youtube/callback"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="scopes"
                  defaultValue={YOUTUBE_DEFAULT_SCOPES}
                  placeholder={YOUTUBE_DEFAULT_SCOPES}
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
                          const result = await removeYoutubeApp();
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
            ) : null}
          </div>
        )}

        {accounts.length > 0 ? (
          <div className="chat-list">
            {accounts.map((account) => (
              <div className="chat-row" key={account.id} style={{ flexWrap: 'wrap' }}>
                <div className="avatar sm">
                  {(account.displayName ?? 'YT').slice(0, 2).toUpperCase()}
                </div>
                <div className="who">
                  <b>{account.displayName ?? 'YouTube channel'}</b>
                  <div className="mono">{account.channelId}</div>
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
                      const result = await refreshYoutubeAccount(account.id);
                      if (!result.ok) setMessage(result.error ?? 'Could not refresh the token.');
                      else setMessage(result.message ?? 'Token refreshed.');
                      router.refresh();
                    })
                  }
                >
                  Refresh token
                </button>
                <button
                  className="btn sm danger"
                  disabled={pending}
                  onClick={() =>
                    startTransition(async () => {
                      const result = await disconnectYoutube(account.id);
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

        <p className="hint">
          Video uploads are queued from Publish and handled by the worker in resumable chunks.
          Processing status is reported on the post.
        </p>

        {message ? <div className="feedback bad">{message}</div> : null}
      </div>
    </article>
  );
}
