'use client';

import { useEffect, useActionState, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  connectInstagram,
  disconnectInstagram,
  finishInstagramSelection,
  listInstagramAccountsForAccount,
  removeInstagramApp,
  saveInstagramApp,
  selectInstagramAccount,
  subscribeInstagramWebhooks,
  type InstagramAppFormState,
} from './instagram-actions';

const INSTAGRAM_DEFAULT_SCOPES =
  'instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments,instagram_business_manage_messages';

export interface InstagramAccountView {
  id: string;
  displayName: string | null;
  status: string;
  username: string | null;
  instagramUserId: string;
  needsReconnect: boolean;
  pending: boolean;
}

export interface InstagramAppView {
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
  configId?: string | null;
  loginMode?: string | null;
}

type Notice = { tone: 'ok' | 'bad' | 'warn'; text: string };

export function InstagramPanel({
  accounts,
  app,
  suggestedRedirect,
  webhookUrl,
}: {
  accounts: InstagramAccountView[];
  app: InstagramAppView;
  suggestedRedirect: string;
  webhookUrl: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [editing, setEditing] = useState(!app.configured);
  const [loginMode, setLoginMode] = useState<'unified' | 'instagram'>(
    app.loginMode === 'instagram' ? 'instagram' : 'unified'
  );
  const [formState, formAction, saving] = useActionState<InstagramAppFormState, FormData>(
    saveInstagramApp,
    {}
  );

  const [pickerFor, setPickerFor] = useState<string | null>(null);
  const [pickerAccounts, setPickerAccounts] = useState<
    Array<{ id: string; username: string; name?: string }>
  >([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);

  useEffect(() => {
    if (formState.ok) {
      setEditing(false);
      setNotice({ tone: 'ok', text: formState.message ?? 'Instagram app saved.' });
      router.refresh();
    } else if (formState.error) {
      setNotice({ tone: 'bad', text: formState.error });
    }
  }, [formState.ok, formState.error, formState.message, router]);

  const pendingAccounts = accounts.filter((account) => account.pending);
  const activeAccounts = accounts.filter((account) => !account.pending);
  const hasActive = activeAccounts.some((account) => account.status === 'active');
  const unifiedConfigured =
    app.configured && (app.loginMode === 'unified' || (!app.loginMode && Boolean(app.configId)));

  function connect(): void {
    setNotice(null);
    startTransition(async () => {
      const result = await connectInstagram();
      if (!result.ok || !result.url) {
        setNotice({ tone: 'bad', text: result.error ?? 'Could not start Instagram.' });
        return;
      }
      window.location.href = result.url;
    });
  }

  function loadAccounts(pendingAccountId: string): void {
    setPickerFor(pendingAccountId);
    setPickerAccounts([]);
    setPickerError(null);
    setPickerLoading(true);
    startTransition(async () => {
      const result = await listInstagramAccountsForAccount(pendingAccountId);
      setPickerLoading(false);
      if (!result.ok || !result.accounts) {
        setPickerError(result.error ?? 'Could not load Instagram accounts.');
        return;
      }
      setPickerAccounts(result.accounts);
    });
  }

  function chooseAccount(pendingAccountId: string, igAccountId: string): void {
    setPickerError(null);
    setNotice(null);
    startTransition(async () => {
      const result = await selectInstagramAccount(pendingAccountId, igAccountId);
      if (!result.ok) {
        setPickerError(result.error ?? 'Could not connect that Instagram account.');
        return;
      }
      if (result.warning) setNotice({ tone: 'warn', text: result.warning });
      else setNotice({ tone: 'ok', text: 'Instagram account connected.' });
      router.refresh();
    });
  }

  function finishPending(pendingAccountId: string): void {
    startTransition(async () => {
      const result = await finishInstagramSelection(pendingAccountId);
      if (!result.ok) {
        setNotice({ tone: 'bad', text: result.error ?? 'Could not finish selection.' });
        return;
      }
      setPickerFor(null);
      setPickerAccounts([]);
      router.refresh();
    });
  }

  function subscribeWebhooks(accountId: string): void {
    setNotice(null);
    startTransition(async () => {
      const result = await subscribeInstagramWebhooks(accountId);
      setNotice({
        tone: result.ok ? 'ok' : 'bad',
        text: result.message ?? result.error ?? 'Webhook subscription failed.',
      });
      router.refresh();
    });
  }

  function beginEdit(): void {
    setLoginMode(app.loginMode === 'instagram' ? 'instagram' : 'unified');
    setEditing(true);
    setNotice(null);
  }

  return (
    <article className="channel">
      <div className="channel-head">
        <div
          className="channel-mark"
          style={{
            background: 'linear-gradient(135deg, #f58529, #dd2a7b 55%, #8134af)',
            color: '#fff',
          }}
        >
          IG
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            {activeAccounts[0]?.displayName ?? 'Instagram'}
            <span className={`chip ${app.configured ? 'info' : 'neutral'}`}>
              {app.configured ? (unifiedConfigured ? 'unified login' : 'instagram login') : 'app not configured'}
            </span>
            {hasActive ? <span className="chip ok">connected</span> : null}
            {pendingAccounts.length > 0 ? (
              <span className="chip warn">choose account</span>
            ) : null}
          </div>
          <div className="channel-sub">
            Instagram professional accounts
            <span className="dot-sep" />
            {unifiedConfigured ? 'Unified Login · Facebook Login for Business' : 'Instagram Login'}
            <span className="dot-sep" />
            {activeAccounts.length} active
            {pendingAccounts.length > 0 ? ` · ${pendingAccounts.length} pending` : ''}
          </div>
        </div>
        <div className="channel-actions">
          <button
            className="btn primary sm"
            onClick={connect}
            disabled={pending || !app.configured}
            title={app.configured ? undefined : 'Save the Instagram app first'}
          >
            {pending
              ? 'Opening Meta login…'
              : hasActive || pendingAccounts.length > 0
                ? 'Connect another Instagram account'
                : 'Connect Instagram'}
          </button>
        </div>
      </div>

      <div className="channel-body">
        {app.configured && !editing ? (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Instagram application
            </div>
            <div className="details-row" style={{ marginBottom: 6 }}>
              <span className="k">Login flow</span>
              <span className="v">
                {unifiedConfigured
                  ? 'Unified Login (Facebook Login for Business)'
                  : 'Instagram Login (standalone)'}
              </span>
            </div>
            <div className="details-row" style={{ marginBottom: 6 }}>
              <span className="k">App ID</span>
              <span className="v">{app.clientId}</span>
            </div>
            {unifiedConfigured ? (
              <div className="details-row" style={{ marginBottom: 6 }}>
                <span className="k">Configuration ID</span>
                <span className="v">{app.configId}</span>
              </div>
            ) : null}
            <div className="details-row">
              <span className="k">Redirect URI</span>
              <span className="v" style={{ maxWidth: 420, overflowWrap: 'anywhere' }}>
                {app.redirectUri}
              </span>
            </div>
            <p className="hint">
              {unifiedConfigured
                ? 'Unified Login uses your Meta App ID/Secret with the Facebook Login for Business configuration. The configuration must request an Instagram account with a System-user access token; clients can log in with Instagram or Facebook and share their professional accounts.'
                : 'Standalone Instagram Login uses an Instagram App ID/Secret and instagram_business_* scopes.'}
            </p>
            <button className="btn sm" onClick={beginEdit}>
              Change application
            </button>
          </div>
        ) : (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Instagram application settings
            </div>
            <p className="hint" style={{ marginTop: 0, marginBottom: 10 }}>
              For Unified Login, save your Facebook Login for Business Configuration ID. It reuses
              your Meta App ID and App Secret; leave those fields blank to reuse the saved Facebook
              app credentials. The secret is encrypted and never shown again.
            </p>
            <form action={formAction}>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  maxWidth: 600,
                }}
              >
                <select
                  className="field"
                  name="loginMode"
                  value={loginMode}
                  onChange={(event) =>
                    setLoginMode(event.currentTarget.value === 'instagram' ? 'instagram' : 'unified')
                  }
                  aria-label="Instagram login flow"
                >
                  <option value="unified">Unified Login — Facebook Login for Business</option>
                  <option value="instagram">Instagram Login — standalone (legacy)</option>
                </select>

                {loginMode === 'unified' ? (
                  <input
                    className="field mono"
                    name="configId"
                    defaultValue={app.configId ?? ''}
                    placeholder="Facebook Login for Business Configuration ID"
                    aria-label="Instagram Configuration ID"
                    autoComplete="off"
                    spellCheck={false}
                    required
                  />
                ) : null}

                <input
                  className="field mono"
                  name="clientId"
                  defaultValue={app.clientId ?? ''}
                  placeholder={
                    loginMode === 'unified'
                      ? 'Meta App ID (same as Facebook app)'
                      : 'Instagram App ID'
                  }
                  autoComplete="off"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="clientSecret"
                  type="password"
                  placeholder={
                    loginMode === 'unified'
                      ? 'Meta App Secret (leave blank to reuse saved Facebook app secret)'
                      : 'Instagram App Secret'
                  }
                  autoComplete="off"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="redirectUri"
                  defaultValue={app.redirectUri ?? suggestedRedirect}
                  placeholder="https://your-host/api/v1/connect/instagram/callback"
                  spellCheck={false}
                />
                {loginMode === 'instagram' ? (
                  <input
                    className="field mono"
                    name="scopes"
                    defaultValue={INSTAGRAM_DEFAULT_SCOPES}
                    placeholder={INSTAGRAM_DEFAULT_SCOPES}
                    aria-label="Instagram OAuth scopes"
                    spellCheck={false}
                  />
                ) : (
                  <p className="hint" style={{ margin: 0 }}>
                    Unified Login does not pass legacy <code>instagram_business_*</code> scopes in
                    the authorization URL. Permissions come from the Facebook Login for Business
                    configuration in Meta (use <code>instagram_basic</code>,{' '}
                    <code>instagram_content_publish</code>, <code>instagram_manage_comments</code>,{' '}
                    <code>instagram_manage_messages</code>).
                  </p>
                )}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button className="btn primary sm" type="submit" disabled={saving}>
                    {saving ? 'Saving…' : 'Save Instagram app'}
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
                disabled={pending || saving}
                onClick={() =>
                  startTransition(async () => {
                    const result = await removeInstagramApp();
                    if (!result.ok) {
                      setNotice({ tone: 'bad', text: result.error ?? 'Could not remove the app.' });
                    } else {
                      setNotice({ tone: 'ok', text: 'Instagram app removed.' });
                      setEditing(true);
                      router.refresh();
                    }
                  })
                }
              >
                Remove Instagram app
              </button>
            ) : null}
          </div>
        )}

        {pendingAccounts.length > 0 ? (
          <div style={{ marginTop: 14 }}>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Choose Instagram account(s) to activate
            </div>
            {pendingAccounts.map((account) => (
              <div key={account.id} className="chat-row" style={{ flexWrap: 'wrap' }}>
                <div className="avatar sm">IG</div>
                <div className="who">
                  <b>{account.displayName ?? 'Unified Login completed'}</b>
                  <div className="mono">
                    System-user access token stored securely; choose shared Instagram account(s).
                  </div>
                </div>
                <button
                  className="btn primary sm"
                  disabled={pending || pickerLoading}
                  onClick={() => loadAccounts(account.id)}
                >
                  {pickerFor === account.id ? 'Refresh accounts' : 'Choose account(s)'}
                </button>
                <button
                  className="btn ghost sm"
                  disabled={pending}
                  onClick={() => finishPending(account.id)}
                >
                  Done
                </button>
              </div>
            ))}

            {pickerFor ? (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {pickerLoading ? <p className="hint">Loading shared Instagram accounts…</p> : null}
                {pickerError ? <div className="feedback bad">{pickerError}</div> : null}
                {!pickerLoading && !pickerError && pickerAccounts.length === 0 ? (
                  <p className="hint">
                    No Instagram professional accounts were shared in this business login. Ask the
                    client to share an Instagram account and try again.
                  </p>
                ) : null}
                {pickerAccounts.map((entry) => {
                  const alreadyActive = activeAccounts.some(
                    (active) => active.instagramUserId === entry.id && active.status === 'active'
                  );
                  return (
                    <div key={entry.id} className="chat-row" style={{ flexWrap: 'wrap' }}>
                      <div className="who">
                        <b>{entry.name?.trim() || (entry.username ? `@${entry.username}` : 'Instagram account')}</b>
                        <div className="mono">
                          {entry.username ? `@${entry.username} · ` : ''}IG ID {entry.id}
                        </div>
                      </div>
                      <button
                        className="btn sm"
                        disabled={pending}
                        onClick={() => chooseAccount(pickerFor, entry.id)}
                      >
                        {alreadyActive ? 'Refresh connection' : 'Connect this account'}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {activeAccounts.length > 0 ? (
          <div className="chat-list" style={{ marginTop: 14 }}>
            {activeAccounts.map((account) => (
              <div className="chat-row" key={account.id} style={{ flexWrap: 'wrap' }}>
                <div
                  className="avatar sm"
                  style={{ background: 'linear-gradient(135deg, #f58529, #dd2a7b 55%, #8134af)' }}
                >
                  IG
                </div>
                <div className="who">
                  <b>{account.displayName ?? 'Instagram account'}</b>
                  <div className="mono">
                    {account.username ? `@${account.username} · ` : ''}
                    IG ID {account.instagramUserId}
                  </div>
                </div>
                <span
                  className={`chip ${
                    account.status === 'active'
                      ? 'ok'
                      : account.needsReconnect
                        ? 'warn'
                        : 'bad'
                  }`}
                >
                  {account.needsReconnect ? 'needs reconnect' : account.status}
                </span>
                {account.status === 'active' ? (
                  <button
                    className="btn sm"
                    disabled={pending}
                    onClick={() => subscribeWebhooks(account.id)}
                  >
                    Subscribe / repair webhooks
                  </button>
                ) : null}
                <button
                  className="btn sm danger"
                  disabled={pending}
                  onClick={() =>
                    startTransition(async () => {
                      const result = await disconnectInstagram(account.id);
                      if (!result.ok) {
                        setNotice({ tone: 'bad', text: result.error ?? 'Could not disconnect.' });
                      }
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

        <p className="hint" style={{ marginTop: 12 }}>
          Each active Instagram professional account is a publishing target in Publish → Instagram.
          Inbound DMs and comments use the webhook endpoint below; each account is subscribed to
          comments and messages after activation. Personal Instagram accounts are not supported.
        </p>
        <p className="hint" style={{ marginTop: 8 }}>
          Meta dashboard values: redirect URI{' '}
          <span className="mono">
            {app.redirectUri ?? suggestedRedirect ?? 'https://<web-host>/api/v1/connect/instagram/callback'}
          </span>
          {' · '}webhook callback <span className="mono">{webhookUrl}</span>
        </p>

        {notice ? <div className={`feedback ${notice.tone}`}>{notice.text}</div> : null}
        {formState.error && !editing ? (
          <div className="feedback bad">{formState.error}</div>
        ) : null}
      </div>
    </article>
  );
}
