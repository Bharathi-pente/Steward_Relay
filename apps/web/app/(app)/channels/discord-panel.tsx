'use client';

import { useActionState, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  connectDiscord,
  disconnectDiscord,
  listDiscordChannels,
  removeDiscordApp,
  saveDiscordApp,
  saveDiscordBotToken,
  selectDiscordChannel,
  type DiscordAppFormState,
} from './discord-actions';

export interface DiscordAccountView {
  id: string;
  displayName: string | null;
  status: string;
  platformAccountRef: string;
}

export interface DiscordAppView {
  configured: boolean;
  clientId?: string;
  redirectUri?: string;
  hasBotToken?: boolean;
}

/**
 * Discord card.
 *
 * The operator owns the bot; OAuth only proves guild ownership and installs the
 * bot. After installation a channel is selected, then publishing works.
 */
export function DiscordPanel({
  accounts,
  app,
  suggestedRedirect,
}: {
  accounts: DiscordAccountView[];
  app: DiscordAppView;
  suggestedRedirect: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState(!app.configured);
  const [formState, formAction, saving] = useActionState<DiscordAppFormState, FormData>(
    saveDiscordApp,
    {}
  );
  const [botState, botAction, botSaving] = useActionState<DiscordAppFormState, FormData>(
    saveDiscordBotToken,
    {}
  );
  const [picker, setPicker] = useState<{
    accountId: string;
    channels: Array<{ id: string; name: string }>;
    selected: string;
  } | null>(null);

  function connect(): void {
    startTransition(async () => {
      const result = await connectDiscord();
      if (!result.ok || !result.url) {
        setMessage(result.error ?? 'Could not start Discord.');
        return;
      }
      window.location.href = result.url;
    });
  }

  function loadChannels(accountId: string): void {
    startTransition(async () => {
      const result = await listDiscordChannels(accountId);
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
      const result = await selectDiscordChannel(picker.accountId, channel.id, channel.name);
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
        <div className="channel-mark" style={{ background: '#eceff8', color: '#4752c4' }}>
          DC
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            Discord
            <span className={`chip ${app.configured ? 'info' : 'neutral'}`}>
              {app.configured ? 'app configured' : 'app not configured'}
            </span>
            {app.configured ? (
              <span className={`chip ${app.hasBotToken ? 'ok' : 'warn'}`}>
                {app.hasBotToken ? 'bot token set' : 'bot token missing'}
              </span>
            ) : null}
            {accounts.some((account) => account.status === 'active') ? (
              <span className="chip ok">connected</span>
            ) : null}
          </div>
          <div className="channel-sub">
            Channel publishing
            <span className="dot-sep" />
            bot mentions via Gateway
            <span className="dot-sep" />
            {accounts.length} account{accounts.length === 1 ? '' : 's'}
          </div>
        </div>
        <div className="channel-actions">
          <button
            className="btn primary sm"
            onClick={connect}
            disabled={pending || !app.configured}
            title={app.configured ? undefined : 'Add the Discord application first'}
          >
            {pending ? 'Opening Discord…' : 'Install Discord bot'}
          </button>
        </div>
      </div>

      <div className="channel-body">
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
              The bot token is stored encrypted and can be updated below without editing{' '}
              <code className="mono">.env</code>.
            </p>
            <button className="btn sm" onClick={() => setEditing(true)}>
              Change application
            </button>
          </div>
        ) : (
          <div>
            <p className="hint" style={{ marginTop: 0, marginBottom: 10 }}>
              From the Discord developer portal: Client ID and Client Secret. The redirect URL below
              must be added under OAuth2 → Redirects.
            </p>
            <form action={formAction}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 560 }}>
                <input className="field mono" name="clientId" defaultValue={app.clientId ?? ''} placeholder="Client ID" autoComplete="off" spellCheck={false} />
                <input className="field mono" name="clientSecret" type="password" placeholder="Client Secret" autoComplete="off" spellCheck={false} />
                <input className="field mono" name="redirectUri" defaultValue={app.redirectUri ?? suggestedRedirect} placeholder="https://your-host/api/v1/connect/discord/callback" spellCheck={false} />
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
                            const result = await removeDiscordApp();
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

        {app.configured ? (
          <div>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Bot token
            </div>
            <form action={botAction}>
              <div className="row">
                <input
                  className="field mono"
                  name="botToken"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={
                    app.hasBotToken
                      ? 'Bot token set — paste a new one to replace'
                      : 'Paste the Discord bot token'
                  }
                />
                <button className="btn sm" type="submit" disabled={botSaving}>
                  {botSaving ? 'Saving…' : 'Save token'}
                </button>
              </div>
            </form>
            <p className="hint">Discord Developer Portal → Bot → Reset Token / Copy.</p>
            {botState.error ? <div className="feedback bad">{botState.error}</div> : null}
            {botState.message ? <div className="feedback ok">{botState.message}</div> : null}
          </div>
        ) : null}

        {accounts.length > 0 ? (
          <div className="chat-list">
            {accounts.map((account) => {
              // Disconnected accounts need the picker too: re-selecting restores
              // the bot credential and puts the account back into polling.
              const needsChannel = account.status !== 'active';

              return (
                <div key={account.id} className="chat-row" style={{ flexWrap: 'wrap' }}>
                  <div className="avatar sm">{(account.displayName ?? 'DC').slice(0, 2).toUpperCase()}</div>
                  <div className="who">
                    <b>{account.displayName ?? 'Discord server'}</b>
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
                          const result = await disconnectDiscord(account.id);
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
