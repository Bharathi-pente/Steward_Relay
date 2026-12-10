'use client';

import { useState, useTransition } from 'react';
import { sendReply, type SendResult } from './actions';

/**
 * The composer sends through a server action, so the credential never reaches
 * the browser. Status is honest: queued is not delivered.
 */
export function Composer({ conversationId }: { conversationId: string }) {
  const [text, setText] = useState('');
  const [result, setResult] = useState<SendResult | null>(null);
  const [pending, startTransition] = useTransition();

  function submit(formData: FormData): void {
    startTransition(async () => {
      const outcome = await sendReply(conversationId, formData);
      setResult(outcome);
      if (outcome.ok) setText('');
    });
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
            {pending ? 'Sending…' : 'Send'}
          </button>
        </div>
      </form>

      {result ? (
        <div
          className="hint"
          style={{ color: result.ok ? 'var(--ok)' : 'var(--bad)' }}
        >
          {result.ok
            ? `Accepted — status ${result.status ?? 'queued'}. Delivery truth arrives as an event.`
            : result.message}
        </div>
      ) : (
        <div className="hint">⏎ send · ⇧⏎ newline · queued is not delivered</div>
      )}
    </div>
  );
}
