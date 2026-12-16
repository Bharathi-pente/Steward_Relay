'use client';

import { useActionState, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  connectSlack,
  disconnectSlack,
  listSlackChannels,
  removeSlackApp,
  saveSlackApp,
  selectSlackChannel,
  type AppFormState,
} from './slack-actions';

export interface SlackAccountView {
  id: string;
  displayName: string | null;
  status: string;
  platformAccountRef: string;
}

export interface SlackAppView {
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
}

/**
 * Slack card.
 *
 * One OAuth install per workspace, then a channel picker. Until a channel is
 * picked the account is `pending` and cannot publish.
 */
export function SlackPanel({
  accounts,
  app,
  suggestedRedirect,
  eventsUrl,
}: {
  accounts: SlackAccountView[];
  app: SlackAppView;
  suggestedRedirect: string;
  eventsUrl?: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState(!app.configured);
  const [formState, formAction, saving] = useActionState<AppFormState, FormData>(
    saveSlackApp,
    {}
  );
  const [copiedEvents, setCopiedEvents] = useState(false);
  const [picker, setPicker] = useState<{
    accountId: string;
    channels: Array<{ id: string; name: string }>;
    selected: string;
  } | null>(null);

  function connect(): void {
    startTransition(async () => {
      const result = await connectSlack();
      if (!result.ok || !result.url) {
        setMessage(result.error ?? 'Could not start Slack.');
        return;
      }
      window.location.href = result.url;
    });
  }

  function loadChannels(accountId: string): void {
    startTransition(async () => {
      const result = await listSlackChannels(accountId);
      if (!result.ok || !result.channels) {
        setMessage(result.error ?? 'Could not list channels.');
        return;
      }
      setPicker({
        accountId,
        channels: result.channels,
        selected: result.channels[0]?.id ?? '',
      });
    });
  }

  function activate(): void {
    if (!picker) return;
    const channel = picker.channels.find((entry) => entry.id === picker.selected);
    if (!channel) return;
    startTransition(async () => {
      const result = await selectSlackChannel(picker.accountId, channel.id, channel.name);
      if (!result.ok) {
        setMessage(result.error ?? 'Could not select the channel.');
        return;
      }
      setPicker(null);
      router.refresh();
    });
  }

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark" style={{ background: '#f4ecf7', color: '#4a154b' }}>
          SL
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            Slack
            <span className={`chip ${app.configured ? 'info' : 'neutral'}`}>
              {app.configured ? 'app configured' : 'app not configured'}
            </span>
            {accounts.some((account) => account.status === 'active') ? (
              <span className="chip ok">connected</span>
            ) : null}
          </div>
          <div className="channel-sub">
            Channel publishing
            <span className="dot-sep" />
            bot mentions and DMs
            <span className="dot-sep" />
            {accounts.length} account{accounts.length === 1 ? '' : 's'}
          </div>
        </div>
        <div className="channel-actions">
          <button
            className="btn primary sm"
            onClick={connect}
            disabled={pending || !app.configured}
            title={app.configured ? undefined : 'Add the Slack application first'}
          >
            {pending ? 'Opening Slack…' : 'Connect Slack'}
          </button>
        </div>
      </div>

      <div className="channel-body">
        {eventsUrl ? (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Events Request URL — paste into Slack → Event Subscriptions
            </div>
            <div className="row">
              <input
                className="field mono"
                readOnly
                value={eventsUrl}
                onFocus={(event) => event.currentTarget.select()}
                style={{ flex: 1 }}
              />
              <button
                className="btn sm"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(eventsUrl);
                    setCopiedEvents(true);
                    setTimeout(() => setCopiedEvents(false), 1500);
                  } catch {
                    /* the field is selectable */
                  }
                }}
              >
                {copiedEvents ? 'Copied' : 'Copy'}
              </button>
            </div>
            <p className="hint" style={{ marginTop: 6 }}>
              Subscribe to bot events <code className="mono">message.channels</code> and{' '}
              <code className="mono">app_mention</code>, then reinstall. The app&apos;s Signing
              Secret must equal <code className="mono">SLACK_SIGNING_SECRET</code> on the server.
            </p>
          </div>
        ) : null}

        {app.configured && !editing ? (
          <div>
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
              The redirect URI and <code className="mono">SLACK_SIGNING_SECRET</code> must match the
              Slack app exactly.
            </p>
            <button className="btn sm" onClick={() => setEditing(true)}>
              Change application
            </button>
          </div>
        ) : (
          <div>
            <p className="hint" style={{ marginTop: 0, marginBottom: 10 }}>
              From the Slack app: Client ID, Client Secret and the redirect URL below. Set the
              signing secret on the server as <code className="mono">SLACK_SIGNING_SECRET</code>.
            </p>
            <form action={formAction}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 560 }}>
                <input className="field mono" name="clientId" defaultValue={app.clientId ?? ''} placeholder="Client ID" autoComplete="off" spellCheck={false} />
                <input className="field mono" name="clientSecret" type="password" placeholder="Client Secret" autoComplete="off" spellCheck={false} />
                <input className="field mono" name="redirectUri" defaultValue={app.redirectUri ?? suggestedRedirect} placeholder="https://your-host/api/v1/connect/slack/callback" spellCheck={false} />
                <input className="field mono" name="scopes" defaultValue="chat:write,files:write,channels:read,channels:history,app_mentions:read,im:history,im:write,users:read" spellCheck={false} />
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button className="btn primary sm" type="submit" disabled={saving}>
                    {saving ? 'Saving…' : 'Save application'}
                  </button>
                  {app.configured ? (
                    <>
                      <button className="btn sm" type="button" onClick={() => setEditing(false)}>
                        Cancel
                      </button>
                      <button
                        className="btn sm danger"
                        type="button"
                        onClick={() =>
                          startTransition(async () => {
                            const result = await removeSlackApp();
                            if (!result.ok) setMessage(result.error ?? 'Could not remove it.');
                            setEditing(true);
                            router.refresh();
                          })
                        }
                      >
                        Remove
                      </button>
                    </>
                  ) : null}
                </div>
              </div>
            </form>
            {formState.error ? <div className="feedback bad">{formState.error}</div> : null}
            {formState.message ? <div className="feedback ok">{formState.message}</div> : null}
          </div>
        )}

        {accounts.length > 0 ? (
          <div className="chat-list">
            {accounts.map((account) => {
              const needsChannel =
                account.status === 'pending' || account.platformAccountRef.endsWith(':unselected');

              return (
                <div key={account.id} className="chat-row" style={{ flexWrap: 'wrap' }}>
                  <div className="avatar sm">{(account.displayName ?? 'SL').slice(0, 2).toUpperCase()}</div>
                  <div className="who">
                    <b>{account.displayName ?? 'Slack workspace'}</b>
                    <div>{needsChannel ? 'select a channel' : 'channel account'}</div>
                  </div>
                  <span className={`chip ${account.status === 'active' ? 'ok' : 'warn'}`}>
                    {account.status}
                  </span>
                  {needsChannel ? (
                    <button className="btn sm" disabled={pending} onClick={() => loadChannels(account.id)}>
                      Select channel
                    </button>
                  ) : (
                    <button
                      className="btn sm"
                      disabled={pending}
                      onClick={() =>
                        startTransition(async () => {
                          const result = await disconnectSlack(account.id);
                          if (!result.ok) setMessage(result.error ?? 'Could not disconnect.');
                          router.refresh();
                        })
                      }
                    >
                      Disconnect
                    </button>
                  )}

                  {picker?.accountId === account.id ? (
                    <div className="row" style={{ width: '100%', marginTop: 8 }}>
                      <select
                        className="field"
                        value={picker.selected}
                        onChange={(event) =>
                          setPicker({ ...picker, selected: event.currentTarget.value })
                        }
                      >
                        {picker.channels.map((channel) => (
                          <option key={channel.id} value={channel.id}>
                            #{channel.name}
                          </option>
                        ))}
                      </select>
                      <button className="btn primary sm" disabled={pending} onClick={activate}>
                        Activate
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {message ? <div className="feedback bad">{message}</div> : null}
      </div>
    </article>
  );
}
