import { listApiKeys, canManageTokens } from '@relay/core';
import { requireSession } from '@/lib/session';
import { TokenManager } from './token-manager';

export const dynamic = 'force-dynamic';

/**
 * Developer tokens.
 *
 * This is the screen a signed-in user visits to mint a token for their own
 * project. The token authenticates API calls; it is not a way to log in.
 */
export default async function TokensPage() {
  const session = await requireSession();
  const keys = await listApiKeys(session.scope.tenantId);

  return (
    <>
      <div className="topbar">
        <h2>Developer tokens</h2>
        <span className="sub">For your project to call Relay</span>
        <div className="spacer" />
        <span className={`chip ${canManageTokens(session.role) ? 'ok' : 'neutral'}`}>
          role: {session.role}
        </span>
      </div>

      <div className="page">
        <p className="lede">
          A token authenticates your code, not your browser. Generate one per project or per
          environment so a leak costs you one rotation instead of every integration.
        </p>

        <TokenManager
          canManage={canManageTokens(session.role)}
          currentTenant={session.scope.tenantId}
          keys={keys.map((key) => ({
            id: key.id,
            name: key.name,
            keyPrefix: key.keyPrefix,
            permission: key.permission,
            scope: key.scope,
            lastUsedAt: key.lastUsedAt,
          }))}
        />

        <div className="card" style={{ marginTop: 'var(--s4)' }}>
          <h4>Using a token</h4>
          <pre
            className="code"
            style={{ whiteSpace: 'pre-wrap', lineHeight: 1.9 }}
          >
{`curl https://relay.steward.ai/api/v1/profiles \\
  -H "Authorization: Bearer sk_live_…"

# create a profile
curl -X POST https://relay.steward.ai/api/v1/profiles \\
  -H "Authorization: Bearer sk_live_…" \\
  -H "content-type: application/json" \\
  -d '{"externalId":"cus_123","name":"Acme"}'`}
          </pre>
        </div>
      </div>
    </>
  );
}
