'use client';

import { useActionState, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  connectFacebook,
  disconnectFacebook,
  finishFacebookSelection,
  listFacebookPagesForAccount,
  removeFacebookApp,
  repairFacebookWebhooks,
  saveFacebookApp,
  selectFacebookPage,
  type FacebookAppFormState,
} from './facebook-actions';

const FACEBOOK_DEFAULT_SCOPES =
  'pages_show_list,pages_read_engagement,pages_manage_posts,pages_manage_metadata,pages_messaging,pages_read_user_content,pages_manage_engagement';

export interface FacebookAccountView {
  id: string;
  displayName: string | null;
  status: string;
  pageId: string;
  needsReconnect: boolean;
  pending: boolean;
}

export interface FacebookAppView {
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
}

export function FacebookPanel({
  accounts,
  app,
  suggestedRedirect,
}: {
  accounts: FacebookAccountView[];
  app: FacebookAppView;
  suggestedRedirect: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [webhookMessage, setWebhookMessage] = useState<{ ok: boolean; text: string } | null>(
    null
  );
  const [editing, setEditing] = useState(!app.configured);
  const [formState, formAction, saving] = useActionState<FacebookAppFormState, FormData>(
    saveFacebookApp,
    {}
  );
  const [pickerFor, setPickerFor] = useState<string | null>(null);
  const [pages, setPages] = useState<
    Array<{ id: string; name: string; pictureUrl?: string; tasks: string[] }>
  >([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);

  function connect(): void {
    startTransition(async () => {
      const result = await connectFacebook();
      if (!result.ok || !result.url) {
        setMessage(result.error ?? 'Could not start Facebook.');
        return;
      }
      window.location.href = result.url;
    });
  }

  function loadPages(accountId: string): void {
    setPickerFor(accountId);
    setPages([]);
    setPickerError(null);
    setPickerLoading(true);
    startTransition(async () => {
      const result = await listFacebookPagesForAccount(accountId);
      setPickerLoading(false);
      if (!result.ok || !result.pages) {
        setPickerError(result.error ?? 'Could not load Facebook Pages.');
        return;
      }
      setPages(result.pages);
    });
  }

  function choosePage(accountId: string, pageId: string): void {
    setPickerError(null);
    startTransition(async () => {
      const result = await selectFacebookPage(accountId, pageId);
      if (!result.ok) {
        setPickerError(result.error ?? 'Could not connect that Page.');
        return;
      }
      router.refresh();
    });
  }

  function finish(accountId: string): void {
    setMessage(null);
    startTransition(async () => {
      const result = await finishFacebookSelection(accountId);
      if (!result.ok) setMessage(result.error ?? 'Could not finish selection.');
      else {
        setPickerFor(null);
        setPages([]);
        router.refresh();
      }
    });
  }

  const pendingAccounts = accounts.filter((account) => account.pending);
  const activeAccounts = accounts.filter((account) => !account.pending);

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark" style={{ background: '#e7f0ff', color: '#1877f2' }}>
          FB
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            {activeAccounts[0]?.displayName ?? 'Facebook'}
            <span className={`chip ${app.configured ? 'info' : 'neutral'}`}>
              {app.configured ? 'app configured' : 'app not configured'}
            </span>
            {activeAccounts.some((account) => account.status === 'active') ? (
              <span className="chip ok">connected</span>
            ) : null}
          </div>
          <div className="channel-sub">
            Facebook Pages · publishing
            <span className="dot-sep" />
            Meta OAuth
            <span className="dot-sep" />
            {activeAccounts.length} Page{activeAccounts.length === 1 ? '' : 's'}
          </div>
        </div>
        <div className="channel-actions">
          <button
            className="btn primary sm"
            onClick={connect}
            disabled={pending || !app.configured}
            title={app.configured ? undefined : 'Add the Meta application first'}
          >
            {pending ? 'Opening Facebook…' : activeAccounts.length > 0 ? 'Add another Page' : 'Connect Facebook Page'}
          </button>
        </div>
      </div>

      <div className="channel-body">
        {app.configured && !editing ? (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Meta application
            </div>
            <div className="details-row" style={{ marginBottom: 6 }}>
              <span className="k">App ID</span>
              <span className="v">{app.clientId}</span>
            </div>
            <div className="details-row">
              <span className="k">Redirect URI</span>
              <span className="v" style={{ maxWidth: 420, overflowWrap: 'anywhere' }}>
                {app.redirectUri}
              </span>
            </div>
            <p className="hint">
              Add the same redirect URI and a webhook callback URL in the Meta developer dashboard.
            </p>
            <button className="btn sm" onClick={() => setEditing(true)}>
              Change application
            </button>
          </div>
        ) : (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Meta developer application
            </div>
            <p className="hint" style={{ marginTop: 0, marginBottom: 10 }}>
              Paste the Meta App ID, App Secret and OAuth redirect URI. The secret is encrypted and
              never shown again.
            </p>
            <form action={formAction}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 560 }}>
                <input
                  className="field mono"
                  name="clientId"
                  defaultValue={app.clientId ?? ''}
                  placeholder="Meta App ID"
                  autoComplete="off"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="clientSecret"
                  type="password"
                  placeholder="Meta App Secret"
                  autoComplete="off"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="redirectUri"
                  defaultValue={app.redirectUri ?? suggestedRedirect}
                  placeholder="https://your-host/api/v1/connect/facebook/callback"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="scopes"
                  defaultValue={FACEBOOK_DEFAULT_SCOPES}
                  placeholder={FACEBOOK_DEFAULT_SCOPES}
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
                          const result = await removeFacebookApp();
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

        {pendingAccounts.length > 0 ? (
          <div style={{ marginTop: 14 }}>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Choose Facebook Page(s) to activate
            </div>
            {pendingAccounts.map((account) => (
              <div key={account.id} className="chat-row" style={{ flexWrap: 'wrap' }}>
                <div className="avatar sm">FB</div>
                <div className="who">
                  <b>{account.displayName ?? 'Facebook account connected'}</b>
                  <div className="mono">No Page is active until you select one.</div>
                </div>
                <button
                  className="btn primary sm"
                  disabled={pending || pickerLoading}
                  onClick={() => loadPages(account.id)}
                >
                  {pickerFor === account.id ? 'Refresh Pages' : 'Choose Page'}
                </button>
                <button
                  className="btn ghost sm"
                  disabled={pending}
                  onClick={() => finish(account.id)}
                >
                  Done
                </button>
              </div>
            ))}

            {pickerFor ? (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {pickerLoading ? <p className="hint">Loading Pages from Facebook…</p> : null}
                {pickerError ? <div className="feedback bad">{pickerError}</div> : null}
                {!pickerLoading && !pickerError && pages.length === 0 ? (
                  <p className="hint">
                    No Facebook Pages are available. Check Page access and approved permissions.
                  </p>
                ) : null}
                {pages.map((page) => (
                  <div key={page.id} className="chat-row" style={{ flexWrap: 'wrap' }}>
                    <div className="who">
                      <b>{page.name}</b>
                      <div className="mono">
                        {page.id}
                        {page.tasks.length > 0 ? ` · ${page.tasks.join(', ')}` : ''}
                      </div>
                    </div>
                    <button
                      className="btn sm"
                      disabled={pending}
                      onClick={() => choosePage(pickerFor, page.id)}
                    >
                      {activeAccounts.some((entry) => entry.pageId === page.id)
                        ? 'Refresh Page connection'
                        : 'Connect this Page'}
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {activeAccounts.length > 0 ? (
          <div className="chat-list" style={{ marginTop: 14 }}>
            {activeAccounts.map((account) => (
              <div className="chat-row" key={account.id} style={{ flexWrap: 'wrap' }}>
                <div className="avatar sm">
                  {(account.displayName ?? 'FB').slice(0, 2).toUpperCase()}
                </div>
                <div className="who">
                  <b>{account.displayName ?? 'Facebook Page'}</b>
                  <div className="mono">Page ID {account.pageId}</div>
                </div>
                <span
                  className={`chip ${
                    account.status === 'active' ? 'ok' : account.needsReconnect ? 'warn' : 'bad'
                  }`}
                >
                  {account.needsReconnect ? 'needs reconnect' : account.status}
                </span>
                {account.status === 'active' ? (
                  <button
                    className="btn sm"
                    disabled={pending}
                    onClick={() =>
                      startTransition(async () => {
                        setWebhookMessage(null);
                        const result = await repairFacebookWebhooks(account.id);
                        setWebhookMessage({
                          ok: result.ok,
                          text: result.message ?? result.error ?? 'Webhook check failed.',
                        });
                        router.refresh();
                      })
                    }
                  >
                    Check / repair webhooks
                  </button>
                ) : null}
                <button
                  className="btn sm danger"
                  disabled={pending}
                  onClick={() =>
                    startTransition(async () => {
                      const result = await disconnectFacebook(account.id);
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

        <p className="hint" style={{ marginTop: 12 }}>
          Each selected Facebook Page becomes its own publishing target in Publish → Facebook.
          Tokens stay encrypted on the server; only authorised Pages are supported.
        </p>

        {webhookMessage ? (
          <div className={`feedback ${webhookMessage.ok ? 'ok' : 'bad'}`}>
            {webhookMessage.text}
          </div>
        ) : null}
        {message ? <div className="feedback bad">{message}</div> : null}
      </div>
    </article>
  );
}
