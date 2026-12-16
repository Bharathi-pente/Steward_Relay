'use client';

import { useActionState, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  connectBlogger,
  disconnectBlogger,
  listBloggerBlogsForAccount,
  refreshBloggerAccount,
  removeBloggerApp,
  saveBloggerApp,
  selectBloggerBlog,
  type BloggerAppFormState,
} from './blogger-actions';

const BLOGGER_DEFAULT_SCOPES = 'https://www.googleapis.com/auth/blogger';

export interface BloggerAccountView {
  id: string;
  displayName: string | null;
  status: string;
  blogId: string;
  blogUrl: string | null;
  needsReconnect: boolean;
  pending: boolean;
}

export interface BloggerAppView {
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
}

export function BloggerPanel({
  accounts,
  app,
  suggestedRedirect,
}: {
  accounts: BloggerAccountView[];
  app: BloggerAppView;
  suggestedRedirect: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState(!app.configured);
  const [formState, formAction, saving] = useActionState<BloggerAppFormState, FormData>(
    saveBloggerApp,
    {}
  );
  const [pickerFor, setPickerFor] = useState<string | null>(null);
  const [blogs, setBlogs] = useState<Array<{ id: string; name: string; url: string }>>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);

  function connect(): void {
    startTransition(async () => {
      const result = await connectBlogger();
      if (!result.ok || !result.url) {
        setMessage(result.error ?? 'Could not start Blogger.');
        return;
      }
      window.location.href = result.url;
    });
  }

  function loadBlogs(accountId: string): void {
    setPickerFor(accountId);
    setBlogs([]);
    setPickerError(null);
    setPickerLoading(true);
    startTransition(async () => {
      const result = await listBloggerBlogsForAccount(accountId);
      setPickerLoading(false);
      if (!result.ok || !result.blogs) {
        setPickerError(result.error ?? 'Could not list blogs.');
        return;
      }
      setBlogs(result.blogs);
    });
  }

  function chooseBlog(accountId: string, blogId: string): void {
    setPickerError(null);
    startTransition(async () => {
      const result = await selectBloggerBlog(accountId, blogId);
      if (!result.ok) {
        setPickerError(result.error ?? 'Could not select that blog.');
        return;
      }
      setPickerFor(null);
      setBlogs([]);
      router.refresh();
    });
  }

  const pendingAccounts = accounts.filter((account) => account.pending);
  const activeAccounts = accounts.filter((account) => !account.pending);

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark" style={{ background: '#fff1e6', color: '#e8710a' }}>
          BG
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            {activeAccounts[0]?.displayName ?? 'Blogger'}
            <span className={`chip ${app.configured ? 'info' : 'neutral'}`}>
              {app.configured ? 'app configured' : 'app not configured'}
            </span>
            {activeAccounts.some((account) => account.status === 'active') ? (
              <span className="chip ok">connected</span>
            ) : null}
          </div>
          <div className="channel-sub">
            Article publishing
            <span className="dot-sep" />
            Google OAuth
            <span className="dot-sep" />
            {activeAccounts.length} blog{activeAccounts.length === 1 ? '' : 's'}
          </div>
        </div>
        <div className="channel-actions">
          <button
            className="btn primary sm"
            onClick={connect}
            disabled={pending || !app.configured}
            title={app.configured ? undefined : 'Add the Google application first'}
          >
            {pending ? 'Opening Google…' : activeAccounts.length > 0 ? 'Add another blog' : 'Connect Blogger'}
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
              Enable Blogger API v3 in Google Cloud, add the Blogger scope and this exact redirect
              URI to the OAuth client.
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
              Enable Blogger API v3, create a Web application OAuth client, and add the redirect URI
              below. The client secret is encrypted and never shown again.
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
                  placeholder="https://your-host/api/v1/connect/blogger/callback"
                  spellCheck={false}
                />
                <input
                  className="field mono"
                  name="scopes"
                  defaultValue={BLOGGER_DEFAULT_SCOPES}
                  placeholder={BLOGGER_DEFAULT_SCOPES}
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
                          const result = await removeBloggerApp();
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
              Choose a blog to activate
            </div>
            {pendingAccounts.map((account) => (
              <div key={account.id} className="chat-row" style={{ flexWrap: 'wrap' }}>
                <div className="avatar sm">BG</div>
                <div className="who">
                  <b>{account.displayName ?? 'Google account connected'}</b>
                  <div className="mono">Select a blog — none is activated yet.</div>
                </div>
                <button
                  className="btn primary sm"
                  disabled={pending || pickerLoading}
                  onClick={() => loadBlogs(account.id)}
                >
                  {pickerFor === account.id ? 'Refresh list' : 'Choose blog'}
                </button>
              </div>
            ))}

            {pickerFor ? (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {pickerLoading ? <p className="hint">Loading blogs from Google…</p> : null}
                {pickerError ? <div className="feedback bad">{pickerError}</div> : null}
                {!pickerLoading && !pickerError && blogs.length === 0 ? (
                  <p className="hint">No Blogger blogs are available for this Google account.</p>
                ) : null}
                {blogs.map((blog) => (
                  <div key={blog.id} className="chat-row" style={{ flexWrap: 'wrap' }}>
                    <div className="who">
                      <b>{blog.name}</b>
                      <div className="mono">{blog.url || blog.id}</div>
                    </div>
                    <button
                      className="btn sm"
                      disabled={pending}
                      onClick={() => chooseBlog(pickerFor, blog.id)}
                    >
                      Use this blog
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
                  {(account.displayName ?? 'BG').slice(0, 2).toUpperCase()}
                </div>
                <div className="who">
                  <b>{account.displayName ?? 'Blogger blog'}</b>
                  <div className="mono">{account.blogUrl || account.blogId}</div>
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
                      const result = await refreshBloggerAccount(account.id);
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
                      const result = await disconnectBlogger(account.id);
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
          Each selected blog becomes its own publishing target in Publish → Blogger. To add another
          blog, connect again and choose it; existing blogs are left untouched.
        </p>

        {message ? <div className="feedback bad">{message}</div> : null}
      </div>
    </article>
  );
}
