/**
 * Route-level loading state.
 *
 * Without this, navigating between screens shows a blank frame while the server
 * component fetches. A skeleton keeps the layout stable and makes the app feel
 * like it responded immediately.
 */
export default function Loading() {
  return (
    <div className="page">
      <div className="topbar">
        <div className="skeleton" style={{ width: 160, height: 24 }} />
        <div className="skeleton" style={{ width: 110, height: 14, marginTop: 6 }} />
      </div>

      <div className="skeleton" style={{ width: '58%', height: 12, marginBottom: 28 }} />

      <div className="cards c3" style={{ marginBottom: 16 }}>
        {[0, 1, 2].map((key) => (
          <div className="card" key={key}>
            <div className="skeleton" style={{ width: '42%', height: 10, marginBottom: 12 }} />
            <div className="skeleton" style={{ width: '62%', height: 22 }} />
          </div>
        ))}
      </div>

      <div className="card" style={{ padding: 0 }}>
        <div style={{ padding: 16, borderBottom: '1px solid var(--border)' }}>
          <div className="skeleton" style={{ width: '30%', height: 12 }} />
        </div>
        {[0, 1, 2, 3, 4].map((key) => (
          <div
            key={key}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 16,
              padding: '14px 16px',
              borderBottom: '1px solid var(--border)',
            }}
          >
            <div className="skeleton" style={{ width: '28%', height: 12 }} />
            <div className="skeleton" style={{ width: '20%', height: 12 }} />
            <div className="skeleton" style={{ flex: 1, height: 12 }} />
            <div className="skeleton" style={{ width: 56, height: 12 }} />
          </div>
        ))}
      </div>
    </div>
  );
}
