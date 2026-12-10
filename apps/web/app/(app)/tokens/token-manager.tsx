'use client';

import { useActionState, useState, useTransition } from 'react';
import { createToken, revokeToken, type TokenState } from './actions';

/**
 * Developer tokens.
 *
 * Generate → copy → paste into your project as a bearer token. The plaintext
 * appears exactly once; after that only the prefix is identifiable.
 */
export function TokenManager({
  canManage,
  keys,
  currentTenant,
}: {
  canManage: boolean;
  keys: Array<{
    id: string;
    name: string;
    keyPrefix: string;
    permission: string;
    scope: string;
    lastUsedAt: string | null;
  }>;
  currentTenant: string;
}) {
  const [state, formAction, pending] = useActionState<TokenState, FormData>(createToken, {});
  const [revoking, startRevoke] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  return (
    <>
      <div className="card" style={{ marginBottom: 'var(--s4)' }}>
        <h4>Generate a developer token</h4>
        <p className="lede" style={{ margin: `0 0 var(--s4)` }}>
          Name it for the place it will be used, generate it, then copy it into your project as{' '}
          <code className="mono">Authorization: Bearer …</code>. You will not see it again.
        </p>

        <form action={formAction}>
          <div className="row">
            <input
              className="field"
              name="name"
              placeholder="e.g. Production backend"
              disabled={!canManage}
              style={{ flex: 1, minWidth: 240 }}
            />
            <input
              className="field"
              name="days"
              type="number"
              min={1}
              placeholder="Expires in days (optional)"
              disabled={!canManage}
              style={{ width: 210 }}
            />
            <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13 }}>
              <input type="checkbox" name="readOnly" disabled={!canManage} />
              read-only
            </label>
            <button className="btn primary" type="submit" disabled={pending || !canManage}>
              {pending ? 'Generating…' : 'Generate token'}
            </button>
          </div>
        </form>

        {!canManage ? (
          <div className="mono" style={{ marginTop: 'var(--s2)' }}>
            Your role cannot create tokens. Ask an owner or admin.
          </div>
        ) : null}

        {state.error ? <div className="feedback bad">{state.error}</div> : null}

        {state.created ? (
          <div className="note ok" style={{ marginTop: 'var(--s4)', display: 'block' }}>
            <div style={{ fontWeight: 650, marginBottom: 8 }}>
              {state.created.name} — copy this now, it is never shown again
            </div>
            <code
              style={{
                display: 'block',
                fontFamily: 'var(--mono)',
                fontSize: 13,
                background: 'var(--surface)',
                border: '1px solid var(--success-border)',
                borderRadius: 8,
                padding: '10px 12px',
                wordBreak: 'break-all',
                userSelect: 'all',
                color: 'var(--text)',
              }}
            >
              {state.created.token}
            </code>
            <div style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                className="btn sm"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(state.created!.token);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  } catch {
                    /* clipboard can be blocked; the code block is selectable */
                  }
                }}
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
              <span className="mono">Use it as: Authorization: Bearer {state.created.prefix}…</span>
            </div>
          </div>
        ) : null}
      </div>

      <div className="card">
        <h4>Your tokens · {keys.length}</h4>
        {keys.length === 0 ? (
          <div className="empty">
            <b>No tokens yet</b>
            Generate one above and paste it into your project.
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Token</th>
                <th>Permission</th>
                <th>Last used</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {keys.map((key) => (
                <tr key={key.id}>
                  <td>
                    <b>{key.name}</b>
                  </td>
                  <td className="mono">{key.keyPrefix}…</td>
                  <td>
                    <span className={`chip ${key.permission === 'read' ? 'neutral' : 'info'}`}>
                      {key.permission === 'read' ? 'read-only' : 'read + write'}
                    </span>
                  </td>
                  <td className="mono">
                    {key.lastUsedAt ? new Date(key.lastUsedAt).toLocaleString() : 'never'}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <button
                      className="btn sm"
                      disabled={!canManage || revoking}
                      onClick={() =>
                        startRevoke(async () => {
                          const result = await revokeToken(key.id);
                          setMessage(result.ok ? `Revoked ${key.name}.` : (result.error ?? null));
                        })
                      }
                    >
                      Revoke
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {message ? (
          <div className="mono" style={{ marginTop: 10 }}>
            {message}
          </div>
        ) : null}

        <div className="mono" style={{ marginTop: 10 }}>
          tenant {currentTenant.slice(0, 8)} · tokens are hashed at rest; only the prefix is
          recoverable
        </div>
      </div>
    </>
  );
}
