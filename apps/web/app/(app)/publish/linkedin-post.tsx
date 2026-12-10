'use client';

import Link from 'next/link';
import { useRef, useState, useTransition } from 'react';
import { publishLinkedIn, type PublishResult } from './actions';

export interface LinkedInAccountOption {
  id: string;
  label: string;
  disabled: boolean;
}

/**
 * LinkedIn publishing section.
 *
 * LinkedIn is a publishing-only channel, so it gets its own composer rather than
 * sharing the multi-account one: it needs an audience (visibility) and a hard
 * 3000-character limit. The account is rendered by the server and carried in a
 * hidden field — the browser never chooses which account to post as.
 */
export function LinkedInPostCard({ accounts }: { accounts: LinkedInAccountOption[] }) {
  const [visibility, setVisibility] = useState<'CONNECTIONS' | 'PUBLIC'>('CONNECTIONS');
  const [length, setLength] = useState(0);
  const [result, setResult] = useState<PublishResult | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);

  const active = accounts.filter((account) => !account.disabled);

  if (accounts.length === 0) {
    return (
      <div className="card" style={{ marginBottom: 12 }}>
        <h4>LinkedIn</h4>
        <div className="empty">
          <b>No LinkedIn account connected</b>
          Connect a LinkedIn profile in Channels, then post to it from here.
        </div>
        <Link className="btn primary sm" href="/channels">
          Connect LinkedIn
        </Link>
      </div>
    );
  }

  if (active.length === 0) {
    return (
      <div className="card" style={{ marginBottom: 12 }}>
        <h4>LinkedIn</h4>
        <div className="empty">
          <b>LinkedIn needs reconnecting</b>
          The stored LinkedIn token is no longer valid. Reconnect it in Channels to publish.
        </div>
        <Link className="btn primary sm" href="/channels">
          Reconnect LinkedIn
        </Link>
      </div>
    );
  }

  function submit(formData: FormData): void {
    startTransition(async () => {
      const outcome = await publishLinkedIn(formData);
      setResult(outcome);
      if (outcome.ok) {
        formRef.current?.reset();
        setLength(0);
      }
    });
  }

  return (
    <form ref={formRef} action={submit} className="card" style={{ marginBottom: 12 }}>
      <h4>Post to LinkedIn</h4>

      <div className="box" style={{ display: 'block' }}>
        <textarea
          name="content"
          maxLength={3000}
          onChange={(event) => setLength(event.currentTarget.value.length)}
          style={{ width: '100%', minHeight: 96 }}
          placeholder="Write your LinkedIn post…"
        />
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          marginTop: 8,
          flexWrap: 'wrap',
        }}
      >
        <span className="mono" style={{ color: length > 2900 ? 'var(--danger)' : undefined }}>
          {length}/3000
        </span>
        <span className="spacer" />
        <span className="mono">Audience</span>
        {(['CONNECTIONS', 'PUBLIC'] as const).map((option) => (
          <button
            key={option}
            type="button"
            className="btn sm"
            onClick={() => setVisibility(option)}
            aria-pressed={visibility === option}
            style={
              visibility === option
                ? { background: 'var(--accent-soft)', borderColor: '#d5dffb', color: '#1d40ad' }
                : undefined
            }
          >
            {option === 'CONNECTIONS' ? 'Connections' : 'Public'}
          </button>
        ))}
        <input type="hidden" name="visibility" value={visibility} />
      </div>

      {active.map((account) => (
        <input key={account.id} type="hidden" name="accountIds" value={account.id} />
      ))}

      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, flexWrap: 'wrap' }}>
        <button
          className="btn primary"
          type="submit"
          disabled={pending || length === 0}
          style={{ minWidth: 170 }}
        >
          {pending ? 'Posting…' : 'Post to LinkedIn'}
        </button>
        <span className="mono">as {active.map((account) => account.label).join(', ')}</span>
      </div>

      {result ? (
        <div className={`feedback ${result.ok ? 'ok' : 'bad'}`}>
          {result.ok
            ? `Queued — status ${result.status ?? 'pending'}. The per-leg result arrives as an event.`
            : result.message}
          {result.existingPostId ? ` Existing post: ${result.existingPostId}.` : ''}
        </div>
      ) : null}
    </form>
  );
}
