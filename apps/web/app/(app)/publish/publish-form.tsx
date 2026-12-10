'use client';

import { useRef, useState, useTransition } from 'react';
import { publishPost, type PublishResult } from './actions';

/**
 * Publish form. The account rows are rendered by the server; this only carries
 * the selection and the mode, so the UI cannot drift from the API contract.
 */
export function PublishForm({
  accounts,
  excludedPlatforms = [],
}: {
  accounts: Array<{ id: string; label: string; platform: string; disabled: boolean }>;
  excludedPlatforms?: string[];
}) {
  const [mode, setMode] = useState<'now' | 'queue' | 'time' | 'draft'>('now');
  const [result, setResult] = useState<PublishResult | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);

  function submit(formData: FormData): void {
    startTransition(async () => {
      const outcome = await publishPost(formData);
      setResult(outcome);
    });
  }

  const selectable = accounts.filter((account) => !account.disabled);

  return (
    <form ref={formRef} action={submit}>
      <div className="card" style={{ marginBottom: 12 }}>
        <h4>Content</h4>
        <div className="box" style={{ display: 'block' }}>
          <textarea
            name="content"
            style={{ width: '100%', minHeight: 96 }}
            placeholder="What do you want to say?"
          />
        </div>

        <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
          <div className="mono" style={{ marginBottom: 6 }}>
            Schedule
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {(['now', 'queue', 'time', 'draft'] as const).map((option) => (
              <button
                key={option}
                type="button"
                className="btn sm"
                onClick={() => setMode(option)}
                style={
                  mode === option
                    ? { background: 'var(--accent-soft)', borderColor: '#d5dffb', color: '#1d40ad' }
                    : undefined
                }
              >
                {option === 'now'
                  ? 'Publish now'
                  : option === 'queue'
                    ? 'Next queue slot'
                    : option === 'time'
                      ? 'Exact time'
                      : 'Draft'}
              </button>
            ))}
          </div>
          <input type="hidden" name="mode" value={mode} />

          {mode === 'time' ? (
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <input
                className="btn"
                type="datetime-local"
                name="scheduledFor"
                style={{ padding: '5px 8px' }}
              />
              <input
                className="btn"
                name="timezone"
                defaultValue="UTC"
                placeholder="timezone"
                style={{ width: 140, padding: '5px 8px' }}
              />
            </div>
          ) : null}

          {mode === 'time' ? (
            <div className="mono" style={{ marginTop: 6 }}>
              Both a date and a timezone are required — the resolved instant is stored, so
              DST cannot move it.
            </div>
          ) : null}
        </div>
      </div>

      <div className="card" style={{ marginBottom: 12 }}>
        <h4>Accounts</h4>
        {accounts.length === 0 ? (
          <div className="empty">
            <b>No publishable accounts</b>
            {excludedPlatforms.length > 0 ? (
              <>
                {excludedPlatforms.join(', ')} {excludedPlatforms.length === 1 ? 'is a' : 'are'}{' '}
                messaging-only channel — it appears in the Inbox, not on this composer.
              </>
            ) : (
              'Connect a publishing account to use this composer.'
            )}
          </div>
        ) : (
          <table>
            <tbody>
              {accounts.map((account) => (
                <tr key={account.id}>
                  <td style={{ width: 28 }}>
                    <input
                      type="checkbox"
                      name="accountIds"
                      value={account.id}
                      disabled={account.disabled}
                      defaultChecked={!account.disabled && accounts.filter((a) => !a.disabled).length === 1}
                    />
                  </td>
                  <td>
                    <b>{account.label}</b>
                    <div className="mono">{account.platform}</div>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <span className={`chip ${account.disabled ? 'warn' : 'ok'}`}>
                      {account.disabled ? 'needs reconnect' : 'active'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
          <button
            className="btn primary"
            type="submit"
            disabled={pending || selectable.length === 0}
            style={{ alignSelf: 'flex-start', minWidth: 170 }}
          >
            {pending ? 'Publishing…' : 'Publish'}
          </button>
        </div>
      </div>

      {result ? (
        <div className="card" style={{ borderColor: result.ok ? '#c6ecdc' : '#f9d7d3' }}>
          <h4>{result.ok ? 'Result' : 'Failed'}</h4>
          <div style={{ fontSize: 13, lineHeight: 1.6, color: result.ok ? 'var(--ink-2)' : 'var(--bad)' }}>
            {result.ok
              ? `Status: ${result.status}. Per-leg outcomes arrive as events; a partial is a normal result.`
              : result.message}
          </div>
          {result.existingPostId ? (
            <div className="mono" style={{ marginTop: 6 }}>
              existing post: {result.existingPostId}
            </div>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}
