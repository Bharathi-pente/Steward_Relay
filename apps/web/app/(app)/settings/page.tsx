import { sql } from 'drizzle-orm';
import { db, listApiKeys, listEndpoints } from '@relay/core';
import { requireSession } from '@/lib/session';


export const dynamic = 'force-dynamic';

interface TenantRow {
  zero_retention: boolean;
  message_retention_days: number | null;
  plan: string;
  status: string;
}

export default async function SettingsPage() {
  const session = await requireSession();

  const [keys, endpoints, tenantResult] = await Promise.all([
    listApiKeys(session.scope.tenantId),
    listEndpoints(session.scope.tenantId),
    db.execute(sql`
      SELECT zero_retention, message_retention_days, plan, status
      FROM tenants WHERE id = ${session.scope.tenantId} LIMIT 1
    `),
  ]);

  const tenant = (tenantResult as unknown as { rows: TenantRow[] }).rows[0];
  const zeroRetention = tenant?.zero_retention ?? false;
  const retentionDays = tenant?.message_retention_days ?? null;

  const mediaResult = (await db.execute(sql`
    SELECT count(*)::int AS assets, coalesce(sum(bytes), 0)::bigint AS bytes
    FROM media_assets WHERE tenant_id = ${session.scope.tenantId} AND status <> 'deleted'
  `)) as unknown as { rows: Array<{ assets: number; bytes: string }> };
  const media = mediaResult.rows[0];

  return (
    <>
      <div className="topbar">
        <h2>Settings</h2>
        <span className="sub">Keys, endpoints and retention</span>
      </div>

      <div className="page">
        <p className="lede">
          Retention defaults are a product decision, not an implementation detail. Developer
          tokens live on their own page.
        </p>

        <div className="cards c2">
          <div className="card">
            <h4>Retention</h4>
            <table>
              <tbody>
                <tr>
                  <td style={{ color: 'var(--muted)' }}>Message bodies</td>
                  <td style={{ textAlign: 'right' }}>
                    {retentionDays === null ? 'indefinite' : `${retentionDays} days`}
                  </td>
                </tr>
                <tr>
                  <td style={{ color: 'var(--muted)' }}>Raw provider payloads</td>
                  <td style={{ textAlign: 'right' }} className="mono">30 days</td>
                </tr>
                <tr>
                  <td style={{ color: 'var(--muted)' }}>Media (temp)</td>
                  <td style={{ textAlign: 'right' }} className="mono">7 days → durable on use</td>
                </tr>
                <tr>
                  <td style={{ color: 'var(--muted)' }}>Dead letters</td>
                  <td style={{ textAlign: 'right' }} className="mono">30 days</td>
                </tr>
                <tr>
                  <td style={{ color: 'var(--muted)' }}>Zero-retention mode</td>
                  <td style={{ textAlign: 'right' }}>
                    <span className={`chip ${zeroRetention ? 'warn' : 'neutral'}`}>
                      {zeroRetention ? 'on' : 'off'}
                    </span>
                  </td>
                </tr>
                <tr>
                  <td style={{ color: 'var(--muted)' }}>Media stored</td>
                  <td style={{ textAlign: 'right' }} className="mono">
                    {media?.assets ?? 0} assets · {formatBytes(Number(media?.bytes ?? 0))}
                  </td>
                </tr>
              </tbody>
            </table>

            <div
              className="note"
              style={{ marginTop: 'var(--s3)' }}
            >
              Zero-retention is a write-path flag, not a cleanup job. Turning it on means
              history is unavailable, backfill returns ids only, and data already dropped
              cannot be recovered.
            </div>
          </div>
        </div>

        <div className="card" style={{ marginTop: 12 }}>
          <h4>Webhook endpoints · {endpoints.length}</h4>
          {endpoints.length === 0 ? (
            <div className="empty">
              <b>No endpoints registered</b>
              Outbound events are delivered to tenant endpoints with an HMAC signature and a
              dedupe id.
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>URL</th>
                  <th>Events</th>
                  <th>Failures</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {endpoints.map((endpoint) => (
                  <tr key={endpoint.id}>
                    <td className="mono">{endpoint.url}</td>
                    <td className="mono">
                      {endpoint.eventTypes.length === 0 ? 'all' : endpoint.eventTypes.length}
                    </td>
                    <td className="mono">{endpoint.failureStreak}</td>
                    <td>
                      <span className={`chip ${endpoint.isActive ? 'ok' : 'bad'}`}>
                        {endpoint.isActive ? 'active' : 'disabled'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="mono" style={{ marginTop: 10 }}>
            Registrations are SSRF-checked: https only, no localhost or private ranges —
            verified at registration and again at delivery.
          </div>
        </div>

        <div className="cards c3" style={{ marginTop: 12 }}>
          <div className="card">
            <h4>Tenant</h4>
            <div className="mono">{session.scope.tenantId}</div>
            <div style={{ marginTop: 8 }}>
              <span className="chip ok">{tenant?.status ?? 'active'}</span>{' '}
              <span className="chip neutral">{tenant?.plan ?? 'standard'}</span>
            </div>
          </div>
          <div className="card">
            <h4>Profile</h4>
            <div className="mono">{session.profileName ?? '—'}</div>
            <div className="mono" style={{ marginTop: 4 }}>
              {session.profileId ? session.profileId.slice(0, 8) : 'no profile'}
            </div>
          </div>
          <div className="card">
            <h4>Account</h4>
            <div className="mono">{session.user.email}</div>
            <div style={{ marginTop: 8 }}>
              <span className="chip info">{session.role}</span>
            </div>
            <div style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--ink-2)', marginTop: 'var(--s2)' }}>
              Developer tokens are minted from the Developer tokens page.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
