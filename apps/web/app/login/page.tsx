import { redirect } from 'next/navigation';
import { getSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

const MESSAGES: Record<string, string> = {
  invalid: 'Email or password is incorrect.',
  missing: 'Enter your email and password.',
};

/**
 * Account sign-in.
 *
 * A plain HTML form posting to /api/auth/login — no server action, so a stale
 * browser bundle cannot produce "Server Action was not found".
 */
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const session = await getSession();
  if (session) redirect('/inbox');

  const { error } = await searchParams;
  const message = error ? (MESSAGES[error] ?? 'Sign in failed.') : null;

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        background: 'var(--bg)',
        padding: 20,
      }}
    >
      <div style={{ display: 'grid', gap: 18, justifyItems: 'center', width: 'min(400px, 94vw)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div className="brand-mark">SR</div>
          <div>
            <div className="brand-name">Steward Relay</div>
            <div className="brand-sub">Message integration platform</div>
          </div>
        </div>

        <form method="post" action="/api/auth/login" style={{ width: '100%' }}>
          <div className="card" style={{ width: '100%', padding: 20 }}>
            <h4 style={{ marginBottom: 14, fontSize: 13 }}>Sign in</h4>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <input
                className="field"
                name="email"
                type="email"
                autoComplete="email"
                placeholder="you@company.com"
              />
              <input
                className="field"
                name="password"
                type="password"
                autoComplete="current-password"
                placeholder="Password"
              />
            </div>

            {message ? (
              <div className="feedback bad" style={{ marginTop: 10 }}>
                {message}
              </div>
            ) : null}

            <button className="btn primary" type="submit" style={{ width: '100%', marginTop: 14 }}>
              Sign in
            </button>

            <div className="hint" style={{ marginTop: 14 }}>
              No account yet? Create one with{' '}
              <code className="mono">npm run user:create</code>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
