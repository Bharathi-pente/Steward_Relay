'use client';

import { useActionState, useState, useTransition } from 'react';
import {
  addImessageContactAction,
  connectImessageChannel,
  disconnectImessageChannel,
  sendImessageTestAction,
  testImessageWebhook,
  toggleImessageContact,
} from './imessage-actions';
import type { ActionState } from './telegram-actions';

export interface ImessageContactView {
  id: string;
  contact: string;
  displayName: string | null;
  enabled: boolean;
}

export interface ImessageConnectionView {
  id: string;
  displayName: string | null;
  status: string;
  webhookStatus: string;
  lastValidatedAt: string | null;
  lastError: string | null;
  webhookUrl: string;
  contacts: ImessageContactView[];
}

/**
 * iMessage (LoopMessage).
 *
 * Deliberately no "Verify" button: the provider exposes no identity call, so a
 * green tick here would be invented. The first successful send is the proof,
 * and the card says that instead.
 */
export function ImessagePanel({ connections }: { connections: ImessageConnectionView[] }) {
  if (connections.length === 0) return <ConnectCard standalone />;

  const live = connections.filter((connection) => connection.status === 'CONNECTED');
  const broken = connections.filter((connection) => connection.status !== 'CONNECTED');

  return (
    <>
      {live.map((connection) => (
        <ImessageCard key={connection.id} connection={connection} />
      ))}

      {broken.length > 0 ? (
        <>
          <div className="section-label" style={{ margin: '14px 0 8px' }}>
            iMessage · needs attention
          </div>
          {broken.map((connection) => (
            <article className="channel" key={connection.id}>
              <div className="channel-head">
                <div className="channel-mark" style={{ background: '#eef2ff', color: '#3730a3' }}>
                  iM
                </div>
                <div>
                  <div className="channel-name">
                    {connection.displayName ?? 'iMessage'}
                    <span className="chip warn">disconnected</span>
                  </div>
                  <div className="channel-sub">Reconnect with the API key to restore it</div>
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
        <summary>Connect another iMessage account</summary>
        <div style={{ marginTop: 10 }}>
          <ConnectCard />
        </div>
      </details>
    </>
  );
}

function ConnectCard({ standalone = false }: { standalone?: boolean }) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(
    connectImessageChannel,
    {}
  );

  const body = (
    <>
      <p className="lede" style={{ margin: '0 0 14px' }}>
        LoopMessage supplies the iMessage delivery. The API key stays encrypted in Relay and is
        never shown again. Generate one webhook secret and use the same value here and in the
        LoopMessage dashboard — that is how the provider authenticates its callback.
      </p>

      <form action={formAction}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 520 }}>
          <input className="field" name="displayName" placeholder="Label (optional)" />
          <input
            className="field mono"
            name="apiKey"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="LoopMessage organisation API key"
          />
          <input
            className="field mono"
            name="webhookSecret"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="Webhook secret (min 32 chars, same value in LoopMessage)"
          />
          <button
            className="btn primary"
            type="submit"
            disabled={pending}
            style={{ alignSelf: 'flex-start' }}
          >
            {pending ? 'Connecting…' : 'Connect iMessage'}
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
          <div className="channel-mark" style={{ background: '#eef2ff', color: '#3730a3' }}>
            iM
          </div>
          <div>
            <div className="channel-name">Connect iMessage</div>
            <div className="channel-sub">LoopMessage sandbox · text only</div>
          </div>
        </div>
        <div className="channel-body">{body}</div>
      </div>
    );
  }

  return <div className="card">{body}</div>;
}

function ImessageCard({ connection }: { connection: ImessageConnectionView }) {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<ActionState | null>(null);
  const [contactState, contactAction, contactPending] = useActionState<ActionState, FormData>(
    addImessageContactAction,
    {}
  );
  const [sendState, sendAction, sendPending] = useActionState<ActionState, FormData>(
    sendImessageTestAction,
    {}
  );
  const [copied, setCopied] = useState(false);
  const [probe, setProbe] = useState<ActionState | null>(null);
  const [probing, startProbe] = useTransition();

  const enabled = connection.contacts.filter((contact) => contact.enabled);
  const paused = connection.contacts.filter((contact) => !contact.enabled);
  const webhookLive = connection.webhookStatus === 'ACTIVE';

  return (
    <article className="channel">
      <div className="channel-head">
        <div className="channel-mark" style={{ background: '#eef2ff', color: '#3730a3' }}>
          iM
        </div>

        <div style={{ minWidth: 0 }}>
          <div className="channel-name">
            {connection.displayName ?? 'iMessage'}
            <span className="chip ok">connected</span>
            {webhookLive ? (
              <span className="chip info">webhook active</span>
            ) : (
              <span className="chip neutral">no inbound yet</span>
            )}
            {connection.contacts.length > 0 && enabled.length === 0 ? (
              <span className="chip warn">all contacts paused</span>
            ) : null}
          </div>
          <div className="channel-sub">
            LoopMessage · text only
            <span className="dot-sep" />
            24h reply window
            <span className="dot-sep" />
            {connection.lastValidatedAt
              ? `last event ${new Date(connection.lastValidatedAt).toLocaleDateString('en-GB', {
                  day: 'numeric',
                  month: 'short',
                })}`
              : 'unverified until the first send'}
          </div>
        </div>

        <div className="channel-actions">
          <button
            className="btn sm"
            disabled={probing}
            onClick={() => startProbe(async () => setProbe(await testImessageWebhook(connection.id)))}
          >
            {probing ? 'Testing…' : 'Test reachability'}
          </button>
          <button
            className="btn sm danger"
            onClick={async () => setMessage(await disconnectImessageChannel(connection.id))}
          >
            Disconnect
          </button>
        </div>
      </div>

      <div className="channel-body">
        {/* The one setting the operator must copy into the provider. */}
        <div>
          <div className="section-label" style={{ marginBottom: 6 }}>
            Webhook URL — paste into LoopMessage → Sandbox
          </div>
          <div className="row">
            <input
              className="field mono"
              readOnly
              value={connection.webhookUrl}
              onFocus={(event) => event.currentTarget.select()}
              style={{ flex: 1 }}
            />
            <button
              className="btn sm"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(connection.webhookUrl);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                } catch {
                  /* clipboard may be blocked; the field is selectable */
                }
              }}
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="hint" style={{ marginTop: 6 }}>
            Set the same secret as the <b>Sandbox Webhook Header</b>. Without it, LoopMessage gets
            a 403 and Relay never sees an inbound message.
          </p>

          {connection.lastError ? (
            <div className="note" style={{ marginTop: 8, alignItems: 'flex-start' }}>
              <span style={{ flex: 1 }}>
                <b>Last webhook attempt was rejected.</b>
                <div className="mono" style={{ marginTop: 3, color: 'inherit' }}>
                  {connection.lastError}
                </div>
                Relay received a call but the header did not match, so nothing was stored. Correct
                the Sandbox Webhook Header and send again.
              </span>
            </div>
          ) : null}

          <Feedback state={probe} />
        </div>

        {connection.contacts.length > 0 ? (
          <div>
            <div className="section-label" style={{ marginBottom: 8 }}>
              {enabled.length > 0
                ? `Sending to ${enabled.length} contact${enabled.length === 1 ? '' : 's'}`
                : `${paused.length} contact${paused.length === 1 ? '' : 's'} paused`}
            </div>

            {enabled.length === 0 ? (
              <div className="note" style={{ marginBottom: 10, alignItems: 'center' }}>
                <span style={{ flex: 1 }}>
                  Contacts found by inbound messages start paused, so discovery never authorises
                  sending.
                </span>
                <button
                  className="btn sm"
                  disabled={pending}
                  onClick={() =>
                    startTransition(async () => {
                      for (const contact of paused) {
                        await toggleImessageContact(connection.id, contact.id, true);
                      }
                      setMessage({
                        ok: true,
                        message: `Enabled ${paused.length} contact${paused.length === 1 ? '' : 's'}.`,
                      });
                    })
                  }
                >
                  {pending ? 'Enabling…' : 'Enable all'}
                </button>
              </div>
            ) : null}

            <div className="chat-list">
              {connection.contacts.map((contact) => (
                <div className="chat-row" key={contact.id}>
                  <div className="avatar sm">
                    {(contact.displayName ?? contact.contact).slice(0, 2).toUpperCase()}
                  </div>
                  <div className="who">
                    <b>{contact.displayName ?? contact.contact}</b>
                    <div className="mono">{contact.contact}</div>
                  </div>
                  <span className={`chip ${contact.enabled ? 'ok' : 'warn'}`}>
                    {contact.enabled ? 'active' : 'paused'}
                  </span>
                  <button
                    className="btn sm"
                    disabled={pending}
                    onClick={() =>
                      startTransition(async () => {
                        setMessage(
                          await toggleImessageContact(connection.id, contact.id, !contact.enabled)
                        );
                      })
                    }
                  >
                    {contact.enabled ? 'Pause' : 'Enable'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="connected-banner" style={{ background: 'var(--warn-soft)', borderColor: '#fde68a' }}>
            <div className="tick" style={{ background: 'var(--warn)' }}>
              !
            </div>
            <div>
              <b style={{ fontSize: 14 }}>No contact yet</b>
              <div className="mono" style={{ color: 'var(--warn)' }}>
                Send an iMessage to the sandbox number from the registered identity, or add the
                contact below.
              </div>
            </div>
          </div>
        )}

        {enabled.length > 0 ? (
          <form action={sendAction}>
            <input type="hidden" name="connectionId" value={connection.id} />
            <input type="hidden" name="contactId" value={enabled[0]!.id} />
            <div className="row">
              <input
                className="field"
                name="text"
                defaultValue="Hello from Steward Relay"
                maxLength={1000}
                style={{ flex: 1 }}
              />
              <button className="btn primary" type="submit" disabled={sendPending}>
                {sendPending ? 'Sending…' : 'Send test'}
              </button>
            </div>
          </form>
        ) : null}

        <details className="advanced">
          <summary>Advanced</summary>

          <form action={contactAction} style={{ marginTop: 8 }}>
            <div className="section-label" style={{ marginBottom: 6 }}>
              Add a contact
            </div>
            <input type="hidden" name="connectionId" value={connection.id} />
            <div className="row">
              <input
                className="field mono"
                name="contact"
                placeholder="you@example.com or +15551234567"
                style={{ flex: 1 }}
              />
              <button className="btn sm" type="submit" disabled={contactPending}>
                {contactPending ? 'Adding…' : 'Add contact'}
              </button>
            </div>
          </form>

          <Feedback state={contactState} />
        </details>

        <p className="hint">
          The sandbox allows five contacts and cannot start a conversation — the contact must
          message first, and replies are only free-form within 24 hours.
        </p>

        <Feedback state={message} />
        <Feedback state={sendState} />
      </div>
    </article>
  );
}

function Feedback({ state }: { state: ActionState | null }) {
  if (!state || (!state.message && !state.error)) return null;
  return (
    <div className={`feedback ${state.error ? 'bad' : 'ok'}`}>
      {state.error ?? state.message}
    </div>
  );
}
