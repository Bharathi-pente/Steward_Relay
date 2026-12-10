'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { newDiscoveryCode, pollDiscovery } from './telegram-actions';
import type { DiscoveryState } from '@relay/core';

/**
 * Connect a chat without leaving the screen.
 *
 * The card shows a short code; the user sends it to the bot; this polls until
 * Telegram reports a matching message, then the parent re-renders with the new
 * destination. A code is used rather than "any chat that messages the bot"
 * because enabling a destination is what authorises sending — an open policy
 * would let anyone who finds the bot attach their own chat.
 */
export function ConnectChat({
  connectionId,
  botUsername,
  hasChat,
}: {
  connectionId: string;
  botUsername: string;
  hasChat: boolean;
}) {
  const [state, setState] = useState<DiscoveryState | null>(null);
  const [expanded, setExpanded] = useState(!hasChat);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [polling, setPolling] = useState(!hasChat);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const poll = useCallback(async () => {
    const result = await pollDiscovery(connectionId);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setState(result.state);
    setError(null);
    if (result.state.connected) setPolling(false);
  }, [connectionId]);

  useEffect(() => {
    if (!polling) {
      if (timer.current) clearInterval(timer.current);
      return;
    }

    void poll();
    timer.current = setInterval(() => void poll(), 2500);

    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [polling, poll]);

  const code = state?.code ?? null;
  const mode = state?.mode ?? 'polling';

  if (!expanded) {
    return (
      <button
        className="btn sm"
        onClick={async () => {
          await newDiscoveryCode(connectionId);
          setExpanded(true);
          setPolling(true);
        }}
      >
        + Connect another chat
      </button>
    );
  }

  return (
    <div className="connect">
      <h5>Connect a chat</h5>

      {mode === 'webhook' ? (
        <p className="steps">
          Send any message to{' '}
          <a href={`https://t.me/${botUsername}`} target="_blank" rel="noreferrer">
            @{botUsername}
          </a>{' '}
          on Telegram. Updates arrive by webhook, so the chat appears here as soon as Telegram
          delivers it.
        </p>
      ) : (
        <>
          <p className="steps">
            Open{' '}
            <a href={`https://t.me/${botUsername}`} target="_blank" rel="noreferrer">
              @{botUsername}
            </a>{' '}
            in Telegram, press <b>Start</b>, and send this code:
          </p>

          <div className="row">
            <div className="code-box">
              <code>{code ?? '· · ·'}</code>
            </div>

            <button
              className="btn sm"
              disabled={!code}
              onClick={async () => {
                if (!code) return;
                try {
                  await navigator.clipboard.writeText(code);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                } catch {
                  /* clipboard can be blocked; the code is selectable */
                }
              }}
            >
              {copied ? 'Copied' : 'Copy'}
            </button>

            <button
              className="btn sm ghost"
              onClick={async () => {
                await newDiscoveryCode(connectionId);
                setPolling(true);
                void poll();
              }}
            >
              New code
            </button>

            {polling ? (
              <span className="waiting">
                <span className="pulse" />
                waiting for your message
              </span>
            ) : null}
          </div>

          {state?.expiresAt ? (
            <p className="hint">
              Expires at {new Date(state.expiresAt).toLocaleTimeString()} — send it before then.
              In a group, use{' '}
              <code className="mono">
                /start@{botUsername} {code ?? ''}
              </code>{' '}
              so the bot can see it.
            </p>
          ) : null}
        </>
      )}

      {error ? <div className="feedback bad">{error}</div> : null}
    </div>
  );
}
