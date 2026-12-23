'use client';

import { useState, useTransition } from 'react';
import { sendReply, type SendResult } from './actions';

export interface WhatsAppComposerContext {
  withinWindow: boolean;
  expiresAt: string | null;
  templates: Array<{ name: string; language: string }>;
}

/**
 * The composer sends through a server action, so the credential never reaches
 * the browser. Status is honest: queued is not delivered.
 */
export interface FacebookComposerContext {
  withinWindow: boolean;
  expiresAt: string | null;
}

export interface InstagramComposerContext {
  withinWindow: boolean;
  expiresAt: string | null;
}

export function Composer({
  conversationId,
  whatsapp,
  facebook,
  instagram,
}: {
  conversationId: string;
  whatsapp?: WhatsAppComposerContext;
  facebook?: FacebookComposerContext;
  instagram?: InstagramComposerContext;
}) {
  const [text, setText] = useState('');
  const [template, setTemplate] = useState('');
  const [result, setResult] = useState<SendResult | null>(null);
  const [pending, startTransition] = useTransition();

  const templateRequired = Boolean(whatsapp && !whatsapp.withinWindow);
  const templates = whatsapp?.templates ?? [];
  const replyChannel = facebook ? 'Facebook' : instagram ? 'Instagram' : null;
  const replyWindow = facebook ?? instagram;

  if (replyWindow && !replyWindow.withinWindow) {
    return (
      <div>
        <div className="box">
          <textarea
            name="text"
            placeholder={`${replyChannel} 24-hour reply window is closed…`}
            rows={1}
            disabled
          />
          <button className="btn primary" type="button" disabled>
            Send
          </button>
        </div>
        <div className="hint">
          Free-form {replyChannel} replies are blocked outside the 24-hour customer window. Ask the
          contact to message again.
        </div>
      </div>
    );
  }

  function submit(formData: FormData): void {
    startTransition(async () => {
      const outcome = await sendReply(conversationId, formData);
      setResult(outcome);
      if (outcome.ok) {
        setText('');
        setTemplate('');
      }
    });
  }

  if (templateRequired) {
    return (
      <div className="composer">
        <form action={submit}>
          <div className="box">
            <select
              className="field"
              name="template"
              value={template}
              onChange={(event) => setTemplate(event.currentTarget.value)}
              aria-label="Approved WhatsApp template"
              disabled={templates.length === 0}
              style={{ flex: 1 }}
            >
              <option value="">
                {templates.length === 0
                  ? 'No approved templates — sync them in Channels → WhatsApp'
                  : 'Choose an approved WhatsApp template…'}
              </option>
              {templates.map((item) => (
                <option key={`${item.name}:${item.language}`} value={`${item.name}|${item.language}`}>
                  {item.name} · {item.language}
                </option>
              ))}
            </select>
            <button
              className="btn primary"
              type="submit"
              disabled={pending || !template}
            >
              {pending ? 'Queuing…' : 'Send template'}
            </button>
          </div>
        </form>

        {result ? (
          <div
            className="hint"
            style={{ color: result.ok ? 'var(--ok)' : 'var(--bad)' }}
          >
            {result.ok
              ? result.message ?? `Queued — status ${result.status ?? 'queued'}.`
              : result.message}
          </div>
        ) : (
          <div className="hint">
            Free-form messages are disabled outside the 24-hour customer window.
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="composer">
      <form action={submit}>
        <div className="box">
          <textarea
            name="text"
            placeholder="Reply from the relay…"
            rows={1}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <button className="btn primary" type="submit" disabled={pending || !text.trim()}>
            {pending ? (whatsapp ? 'Queuing…' : 'Sending…') : 'Send'}
          </button>
        </div>
      </form>

      {result ? (
        <div
          className="hint"
          style={{ color: result.ok ? 'var(--ok)' : 'var(--bad)' }}
        >
          {result.ok
            ? result.message ?? `Accepted — status ${result.status ?? 'queued'}. Delivery truth arrives as an event.`
            : result.message}
        </div>
      ) : (
        <div className="hint">
          {whatsapp
            ? '⏎ queue · WhatsApp worker sends with the 24-hour window rechecked'
            : replyChannel && replyWindow
              ? `⏎ send · ${replyChannel} 24-hour window open${
                  replyWindow.expiresAt
                    ? ` until ${new Date(replyWindow.expiresAt).toLocaleString()}`
                    : ''
                }`
              : '⏎ send · ⇧⏎ newline · queued is not delivered'}
        </div>
      )}
    </div>
  );
}
