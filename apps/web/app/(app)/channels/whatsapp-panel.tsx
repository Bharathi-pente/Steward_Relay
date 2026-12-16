'use client';

import { useActionState, useState, useTransition } from 'react';
import {
  checkWhatsAppAccount,
  connectWhatsAppAccount,
  disconnectWhatsAppAccount,
  reconnectWhatsAppAccount,
  subscribeWhatsAppAccount,
  syncWhatsAppTemplates,
} from './whatsapp-actions';
import type { ActionState } from './telegram-actions';

export interface WhatsAppTemplateView {
  name: string;
  language: string;
  category: string | null;
  status: string;
}

export interface WhatsAppAccountView {
  id: string;
  displayName: string | null;
  status: string;
  needsReconnect: boolean;
  issues: string[];
  wabaId: string | null;
  phoneNumberId: string | null;
  displayPhone: string | null;
  verifiedName: string | null;
  appId: string | null;
  credentialsVerifiedAt: string | null;
  subscriptionVerifiedAt: string | null;
  lastWebhookAt: string | null;
  lastSuccessfulSendAt: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  webhookUrl: string;
  templates?: WhatsAppTemplateView[];
}

function when(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function Feedback({ state }: { state: ActionState }) {
  if (!state.error && !state.message) return null;
  return (
    <div className={`feedback ${state.error ? 'bad' : 'ok'}`} style={{ marginTop: 10 }}>
      {state.error ?? state.message}
    </div>
  );
}

export function WhatsAppPanel({
  accounts,
  configured,
  webhookUrl,
}: {
  accounts: WhatsAppAccountView[];
  configured: boolean;
  webhookUrl: string;
}) {
  if (accounts.length === 0) return <ConnectCard configured={configured} standalone />;

  const live = accounts.filter((account) => account.status === 'active');
  const broken = accounts.filter((account) => account.status !== 'active');

  return (
    <>
      {live.map((account) => (
        <WhatsAppCard key={account.id} account={account} webhookUrl={webhookUrl} />
      ))}

      {broken.length > 0 ? (
        <>
          <div className="section-label" style={{ margin: '14px 0 8px' }}>
            WhatsApp · needs attention
          </div>
          {broken.map((account) => (
            <article className="channel" key={account.id}>
              <div className="channel-head">
                <div className="channel-mark" style={{ background: '#e7f9ef', color: '#128c7e' }}>
                  WA
                </div>
                <div>
                  <div className="channel-name">
                    {account.displayName ?? 'WhatsApp'}
                    <span className="chip warn">needs reconnect</span>
                  </div>
                  <div className="channel-sub">
                    {account.phoneNumberId ?? 'no phone id'} · {account.wabaId ?? 'no WABA'}
                  </div>
                </div>
              </div>
              <div className="channel-body">
                <ConnectCard configured={configured} />
                <ReconnectCard accountId={account.id} />
              </div>
            </article>
          ))}
        </>
      ) : null}

      <details className="advanced">
        <summary>Connect another WhatsApp account</summary>
        <div style={{ marginTop: 10 }}>
          <ConnectCard configured={configured} />
        </div>
      </details>
    </>
  );
}

function ConnectCard({
  configured,
  standalone = false,
}: {
  configured: boolean;
  standalone?: boolean;
}) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(
    connectWhatsAppAccount,
    {}
  );

  const body = (
    <>
      <p className="lede" style={{ margin: '0 0 14px' }}>
        Connect a WhatsApp Business Cloud API sender. Relay validates the WABA, Phone Number ID and
        access token against Meta Graph API before saving anything. Tokens are encrypted and never
        shown again.
      </p>

      {!configured ? (
        <div className="feedback bad" style={{ marginBottom: 10 }}>
          WhatsApp is not configured. Add <b>WHATSAPP_ENABLED=true</b>, <b>WHATSAPP_APP_ID</b>, the
          real <b>WHATSAPP_APP_SECRET</b> and <b>WHATSAPP_GRAPH_API_VERSION</b> to <b>.env</b>, then
          restart web and worker.
        </div>
      ) : null}

      <form action={formAction}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 560 }}>
          <input className="field" name="label" placeholder="Display label (optional)" />
          <input
            className="field mono"
            name="wabaId"
            autoComplete="off"
            spellCheck={false}
            placeholder="WhatsApp Business Account (WABA) ID"
          />
          <input
            className="field mono"
            name="phoneNumberId"
            autoComplete="off"
            spellCheck={false}
            placeholder="Phone Number ID (not the phone number)"
          />
          <input
            className="field mono"
            name="businessPortfolioId"
            autoComplete="off"
            spellCheck={false}
            placeholder="Business Portfolio ID (optional)"
          />
          <input
            className="field mono"
            name="accessToken"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="Meta access token (write-only)"
          />
          <button
            className="btn primary"
            type="submit"
            disabled={pending || !configured}
            style={{ alignSelf: 'flex-start' }}
          >
            {pending ? 'Validating with Meta…' : 'Save & Validate'}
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
          <div className="channel-mark" style={{ background: '#e7f9ef', color: '#128c7e' }}>
            WA
          </div>
          <div>
            <div className="channel-name">Connect WhatsApp</div>
            <div className="channel-sub">Meta WhatsApp Business Cloud API · live</div>
          </div>
        </div>
        <div className="channel-body">{body}</div>
      </div>
    );
  }

  return <div className="card">{body}</div>;
}

function ReconnectCard({ accountId }: { accountId: string }) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(
    reconnectWhatsAppAccount,
    {}
  );
  return (
    <details className="advanced" style={{ marginTop: 10 }}>
      <summary>Rotate access token / reconnect</summary>
      <form action={formAction} style={{ marginTop: 10, maxWidth: 520 }}>
        <input type="hidden" name="accountId" value={accountId} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <input
            className="field mono"
            name="accessToken"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="New Meta access token"
          />
          <button className="btn sm" type="submit" disabled={pending}>
            {pending ? 'Validating…' : 'Validate & replace token'}
          </button>
        </div>
      </form>
      <Feedback state={state} />
    </details>
  );
}

function WhatsAppCard({
  account,
  webhookUrl,
}: {
  account: WhatsAppAccountView;
  webhookUrl: string;
}) {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<ActionState | null>(null);
  const [copied, setCopied] = useState(false);

  const callbackUrl = account.webhookUrl || webhookUrl;
  const templates = account.templates ?? [];

  function action(fn: () => Promise<ActionState>): void {
    startTransition(async () => {
      const result = await fn();
      setMessage(result);
    });
  }

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setMessage({ error: 'Copy failed. Select the URL and copy it.' });
    }
  }

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark" style={{ background: '#e7f9ef', color: '#128c7e' }}>
          WA
        </div>
        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            {account.displayName ?? 'WhatsApp'}
            <span className="chip ok">connected</span>
            <span className={`chip ${account.credentialsVerifiedAt ? 'info' : 'neutral'}`}>
              credentials {account.credentialsVerifiedAt ? 'validated' : 'pending'}
            </span>
            <span className={`chip ${account.subscriptionVerifiedAt ? 'info' : 'neutral'}`}>
              WABA {account.subscriptionVerifiedAt ? 'subscribed' : 'not subscribed'}
            </span>
            <span className={`chip ${account.lastWebhookAt ? 'info' : 'neutral'}`}>
              webhook {account.lastWebhookAt ? 'verified' : 'awaiting'}
            </span>
          </div>
          <div className="channel-sub">
            {account.verifiedName || account.displayName || 'WhatsApp sender'}
            {account.displayPhone ? ` · ${account.displayPhone}` : ''}
            {account.wabaId ? ` · WABA ${account.wabaId}` : ''}
            {account.phoneNumberId ? ` · phone id ${account.phoneNumberId}` : ''}
          </div>
        </div>
        <div className="channel-actions">
          <button
            className="btn sm"
            disabled={pending}
            onClick={() => action(() => checkWhatsAppAccount(account.id))}
          >
            Check token
          </button>
          {!account.subscriptionVerifiedAt ? (
            <button
              className="btn sm"
              disabled={pending}
              onClick={() => action(() => subscribeWhatsAppAccount(account.id))}
            >
              Subscribe WABA
            </button>
          ) : null}
          <button
            className="btn sm"
            disabled={pending}
            onClick={() => action(() => syncWhatsAppTemplates(account.id))}
          >
            Sync templates
          </button>
          <button
            className="btn sm danger"
            disabled={pending}
            onClick={() =>
              startTransition(async () => {
                const result = await disconnectWhatsAppAccount(account.id);
                setMessage(result);
              })
            }
          >
            Disconnect
          </button>
        </div>
      </div>

      <div className="channel-body">
        <div className="section-label" style={{ margin: '0 0 6px' }}>
          Meta webhook callback URL
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            className="field mono"
            readOnly
            value={callbackUrl}
            aria-label="WhatsApp webhook URL"
            onFocus={(event) => event.currentTarget.select()}
            style={{ flex: 1, minWidth: 260 }}
          />
          <button className="btn sm" type="button" onClick={() => void copy()}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        <p className="hint" style={{ marginTop: 8 }}>
          Paste into Meta App Dashboard → WhatsApp → Configuration → Webhook → Callback URL. Use
          the exact <b>WHATSAPP_VERIFY_TOKEN</b> value, subscribe to <b>messages</b>, then press
          <b> Verify and save</b>. Unpublished Meta apps receive only dashboard test webhooks.
        </p>

        <div className="details-group" style={{ marginTop: 12 }}>
          <div className="section-label">Diagnostics</div>
          <div className="details-row">
            <span className="k">Credentials</span>
            <span className="v">{when(account.credentialsVerifiedAt)}</span>
          </div>
          <div className="details-row">
            <span className="k">WABA subscription</span>
            <span className="v">{when(account.subscriptionVerifiedAt)}</span>
          </div>
          <div className="details-row">
            <span className="k">Last inbound webhook</span>
            <span className="v">{when(account.lastWebhookAt)}</span>
          </div>
          <div className="details-row">
            <span className="k">Last successful send</span>
            <span className="v">{when(account.lastSuccessfulSendAt)}</span>
          </div>
          {account.lastErrorCode ? (
            <div className="details-row">
              <span className="k">Last error</span>
              <span className="v">
                {account.lastErrorCode} · {when(account.lastErrorAt)}
              </span>
            </div>
          ) : null}
        </div>

        <div className="details-group" style={{ marginTop: 12 }}>
          <div className="section-label">Templates ({templates.length})</div>
          {templates.length === 0 ? (
            <p className="hint">No synced templates. Press Sync templates to fetch real statuses from Meta.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {templates.slice(0, 12).map((template) => (
                <div key={`${template.name}:${template.language}`} className="details-row">
                  <span className="k">
                    {template.name} · {template.language}
                  </span>
                  <span className="v">{template.status}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <ReconnectCard accountId={account.id} />

        {message ? (
          <div className={`feedback ${message.error ? 'bad' : 'ok'}`} style={{ marginTop: 10 }}>
            {message.error ?? message.message}
          </div>
        ) : null}
      </div>
    </article>
  );
}
