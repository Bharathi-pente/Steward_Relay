'use client';

import { useActionState, useState, useTransition } from 'react';
import { connectLineAccount, disconnectLineAccount } from './line-actions';
import type { ActionState } from './telegram-actions';

export interface LineAccountView {
  id: string;
  displayName: string | null;
  username: string | null;
  status: string;
  needsReconnect: boolean;
  webhookUrl: string;
  webhookVerifiedAt: string | null;
}

function Feedback({ state }: { state: ActionState }) {
  if (!state.error && !state.message) return null;
  return (
    <div className={`feedback ${state.error ? 'bad' : 'ok'}`} style={{ marginTop: 10 }}>
      {state.error ?? state.message}
    </div>
  );
}

export function LinePanel({ accounts }: { accounts: LineAccountView[] }) {
  if (accounts.length === 0) return <ConnectCard standalone />;

  const live = accounts.filter((account) => account.status === 'active');
  const broken = accounts.filter((account) => account.status !== 'active');

  return (
    <>
      {live.map((account) => (
        <LineCard key={account.id} account={account} />
      ))}

      {broken.length > 0 ? (
        <>
          <div className="section-label" style={{ margin: '14px 0 8px' }}>
            LINE · needs attention
          </div>
          {broken.map((account) => (
            <article className="channel" key={account.id}>
              <div className="channel-head">
                <div className="channel-mark" style={{ background: '#e7f8ef', color: '#06a34a' }}>
                  LN
                </div>
                <div>
                  <div className="channel-name">
                    {account.displayName ?? 'LINE'}
                    <span className="chip warn">needs reconnect</span>
                  </div>
                  <div className="channel-sub">LINE Messaging API · text only</div>
                </div>
              </div>
              <div className="channel-body">
                <ConnectCard />
              </div>
            </article>
          ))}
        </>
      ) : null}

      <details className="advanced">
        <summary>Reconnect or connect another LINE channel</summary>
        <div style={{ marginTop: 10 }}>
          <ConnectCard />
        </div>
      </details>
    </>
  );
}

function ConnectCard({ standalone = false }: { standalone?: boolean }) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(
    connectLineAccount,
    {}
  );

  const body = (
    <>
      <p className="lede" style={{ margin: '0 0 14px' }}>
        Connect a LINE Official Account through the Messaging API channel. Relay validates the
        Channel access token with LINE before saving anything. The Channel secret and access token
        are stored encrypted and are never shown again.
      </p>

      <form action={formAction}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 520 }}>
          <input
            className="field mono"
            name="channelId"
            autoComplete="off"
            spellCheck={false}
            placeholder="Channel ID (e.g. 2013…)"
          />
          <input
            className="field mono"
            name="channelSecret"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="Channel secret"
          />
          <input
            className="field mono"
            name="channelAccessToken"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="Long-lived Channel access token"
          />
          <button
            className="btn primary"
            type="submit"
            disabled={pending}
            style={{ alignSelf: 'flex-start' }}
          >
            {pending ? 'Connecting…' : 'Connect LINE'}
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
          <div className="channel-mark" style={{ background: '#e7f8ef', color: '#06a34a' }}>
            LN
          </div>
          <div>
            <div className="channel-name">Connect LINE</div>
            <div className="channel-sub">Messaging API · text only</div>
          </div>
        </div>
        <div className="channel-body">{body}</div>
      </div>
    );
  }

  return <div className="card">{body}</div>;
}

function LineCard({ account }: { account: LineAccountView }) {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<ActionState | null>(null);
  const [copied, setCopied] = useState(false);

  const verified = Boolean(account.webhookVerifiedAt);
  const verifiedDate = account.webhookVerifiedAt
    ? new Date(account.webhookVerifiedAt).toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'short',
      })
    : null;

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(account.webhookUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setMessage({ error: 'Copy failed. Select the URL and copy it manually.' });
    }
  }

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark" style={{ background: '#e7f8ef', color: '#06a34a' }}>
          LN
        </div>

        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            {account.displayName ?? 'LINE'}
            <span className="chip ok">connected</span>
            {verified ? (
              <span className="chip info">webhook verified</span>
            ) : (
              <span className="chip neutral">awaiting webhook</span>
            )}
          </div>
          <div className="channel-sub">
            LINE Messaging API · text only
            {account.username ? (
              <>
                <span className="dot-sep" />
                {account.username}
              </>
            ) : null}
            {verified && verifiedDate ? (
              <>
                <span className="dot-sep" />
                verified {verifiedDate}
              </>
            ) : null}
          </div>
        </div>

        <div className="channel-actions">
          <button
            className="btn sm danger"
            disabled={pending}
            onClick={() =>
              startTransition(async () => {
                const result = await disconnectLineAccount(account.id);
                if (!result.ok) setMessage(result);
              })
            }
          >
            {pending ? 'Disconnecting…' : 'Disconnect'}
          </button>
        </div>
      </div>

      <div className="channel-body">
        <div className="section-label" style={{ margin: '0 0 6px' }}>
          Webhook URL
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            className="field mono"
            readOnly
            value={account.webhookUrl}
            aria-label="LINE webhook URL"
            onFocus={(event) => event.currentTarget.select()}
            style={{ flex: 1, minWidth: 260 }}
          />
          <button className="btn sm" type="button" onClick={() => void copy()}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        <p className="hint" style={{ marginTop: 8 }}>
          Paste this in LINE Developers Console → Messaging API → Webhook URL, click Verify, then
          enable <b>Use webhook</b>. Send a text from a LINE user who added the Official Account as
          a friend; the conversation appears in Inbox.
        </p>

        {message ? (
          <div className={`feedback ${message.error ? 'bad' : 'ok'}`} style={{ marginTop: 10 }}>
            {message.error ?? message.message}
          </div>
        ) : null}
      </div>
    </article>
  );
}
