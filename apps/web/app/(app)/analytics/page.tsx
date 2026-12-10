import Link from 'next/link';
import { getDashboard } from '@relay/core';
import { requireSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

/**
 * Analytics.
 *
 * Served from Relay's own store, never a live platform read. When nothing has
 * synced yet the screen says so — it does not render a grid of zeroes, which
 * reads as "we measured nothing" rather than "we have not measured yet".
 */
export default async function AnalyticsPage() {
  const session = await requireSession();

  const dashboard = session.profileId
    ? await getDashboard(session.scope, session.profileId, { compare: true })
    : null;

  const totals = dashboard?.totals ?? {};
  const previous = dashboard?.previousTotals;
  const daily = dashboard?.daily ?? [];

  const hasData =
    daily.length > 0 ||
    (totals.impressions ?? 0) > 0 ||
    (totals.reach ?? 0) > 0 ||
    (totals.engagement ?? 0) > 0;

  return (
    <>
      <div className="topbar">
        <h2>Analytics</h2>
        <span className="sub">Cached, explicitly stale</span>
        <div className="spacer" />
        <span className="chip info">
          {dashboard?.dataAsOf
            ? `data as of ${new Date(dashboard.dataAsOf).toLocaleString()}`
            : 'no sync yet'}
        </span>
      </div>

      <div className="page">
        <p className="lede">
          Served from Relay&apos;s own store, never a live platform read. Every panel carries a
          timestamp — a dashboard that hides staleness is a dashboard that lies.
        </p>

        {!hasData ? (
          <div className="card empty">
            <b>No metrics yet</b>
            Analytics fill in after the first sync of a connected channel. A pending channel shows
            a spinner, never a zero.
            <div>
              <Link className="btn primary" href="/channels">
                View connected channels
              </Link>
            </div>
          </div>
        ) : (
          <>
            <div className="cards c3">
              <Kpi label="Impressions" value={totals.impressions ?? 0} prev={previous?.impressions} />
              <Kpi label="Reach" value={totals.reach ?? 0} prev={previous?.reach} />
              <Kpi label="Engagement" value={totals.engagement ?? 0} prev={previous?.engagement} />
              <div className="card">
                <h4>Engagement rate</h4>
                <div className="kpi">
                  {totals.engagementRate ?? 0}
                  <small>%</small>
                </div>
              </div>
              <div className="card">
                <h4>Followers</h4>
                <div className="kpi">{dashboard?.followers.current ?? 0}</div>
                <div className="mono">{dashboard?.followers.gained ?? 0} gained</div>
              </div>
              <div className="card">
                <h4>Sync status</h4>
                {Object.keys(dashboard?.syncStatus ?? {}).length === 0 ? (
                  <div className="mono">no accounts connected</div>
                ) : (
                  Object.entries(dashboard!.syncStatus).map(([platform, state]) => (
                    <div
                      key={platform}
                      style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}
                    >
                      <span className="mono">{platform}</span>
                      <span className={`chip ${state === 'synced' ? 'ok' : 'warn'}`}>{state}</span>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="card" style={{ marginTop: 12 }}>
              <h4>Daily series · {daily.length} days</h4>
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Impressions</th>
                    <th>Reach</th>
                    <th>Likes</th>
                    <th>Comments</th>
                  </tr>
                </thead>
                <tbody>
                  {daily.slice(-14).map((point) => (
                    <tr key={point.date}>
                      <td className="mono">{point.date}</td>
                      <td>{point.impressions}</td>
                      <td>{point.reach}</td>
                      <td>{point.likes}</td>
                      <td>{point.comments}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </>
  );
}

function Kpi({ label, value, prev }: { label: string; value: number; prev?: number }) {
  const delta =
    prev === undefined || prev === 0 ? null : Math.round(((value - prev) / prev) * 1000) / 10;

  return (
    <div className="card">
      <h4>{label}</h4>
      <div className="kpi">{value.toLocaleString()}</div>
      {delta !== null ? (
        <div className="mono" style={{ color: delta >= 0 ? 'var(--ok)' : 'var(--bad)' }}>
          {delta >= 0 ? '▲' : '▼'} {Math.abs(delta)}% vs previous period
        </div>
      ) : null}
    </div>
  );
}
