import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { resolveUserSession, type Role, type Scope, type User } from '@relay/core';

export const SESSION_COOKIE = 'relay_session';

export interface Session {
  scope: Scope;
  user: User;
  role: Role;
  profileId: string | null;
  profileName: string | null;
}

/**
 * Resolves the signed-in user from the session cookie.
 *
 * The cookie holds an opaque session id. Everything else — tenant, role, scope —
 * is re-read on every request, so a role change or a removed membership takes
 * effect immediately.
 */
export async function getSession(): Promise<Session | null> {
  const store = await cookies();
  const sessionId = store.get(SESSION_COOKIE)?.value;
  if (!sessionId) return null;

  const signedIn = await resolveUserSession(sessionId);
  if (!signedIn) return null;

  const { db, schema } = await import('@relay/core');
  const { and, eq, isNull } = await import('drizzle-orm');

  const profile = await db
    .select({ id: schema.profiles.id, name: schema.profiles.name })
    .from(schema.profiles)
    .where(
      and(
        eq(schema.profiles.tenantId, signedIn.membership.tenantId),
        isNull(schema.profiles.deletedAt)
      )
    )
    .limit(1);

  return {
    scope: signedIn.scope,
    user: signedIn.user,
    role: signedIn.membership.role,
    profileId: profile[0]?.id ?? null,
    profileName: profile[0]?.name ?? null,
  };
}

/** Pages call this: unauthenticated visitors go to /login. */
export async function requireSession(): Promise<Session> {
  const session = await getSession();
  if (!session) redirect('/login');
  return session;
}
