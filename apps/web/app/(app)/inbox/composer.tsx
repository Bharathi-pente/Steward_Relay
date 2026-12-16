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
export function Composer({
  conversationId,
  whatsapp,
}: {
  conversationId: string;
  whatsapp?: WhatsAppComposerContext;
}) {
  const [text, setText] = useState('');
  const [template, setTemplate] = useState('');
  const [result, setResult] = useState<SendResult | null>(null);
  const [pending, startTransition] = useTransition();

  const templateRequired = Boolean(whatsapp && !whatsapp.withinWindow);
  const templates = whatsapp?.templates ?? [];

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
            : '⏎ send · ⇧⏎ newline · queued is not delivered'}
        </div>
      )}
    </div>
  );
}
