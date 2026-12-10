import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';
import { hashPassword, verifyPassword } from './passwords';
import { ScopeError, type Scope } from '../services/scope';

/**
 * Account auth.
 *
 * A user signs in with email + password and reaches a tenant through a
 * membership. Developer tokens are a separate concept, minted from inside the
 * account — they authenticate API calls, never the browser.
 */

const SESSION_TTL_DAYS = 7;

export type Role = 'owner' | 'admin' | 'agent' | 'viewer';

export interface User {
  id: string;
  email: string;
  name: string | null;
}

export interface Membership {
  tenantId: string;
  role: Role;
}

export interface SessionRecord {
  id: string;
  userId: string;
  tenantId: string;
  expiresAt: string;
}

export interface SignedIn {
  session: SessionRecord;
  user: User;
  membership: Membership;
  scope: Scope;
}

function toUser(r: Record<string, unknown>): User {
  return {
    id: String(r.id),
    email: String(r.email),
    name: (r.name as string | null) ?? null,
  };
}

export async function createUser(input: {
  email: string;
  password: string;
  name?: string;
  tenantId?: string;
  role?: Role;
}): Promise<{ user: User; tenantId: string }> {
  const email = input.email.trim().toLowerCase();
  if (!email.includes('@')) throw new Error('That does not look like an email address.');
  if (input.password.length < 8) throw new Error('Use at least 8 characters for the password.');

  const existing = rows<{ id: string }>(
    await db.execute(sql`SELECT id FROM users WHERE lower(email) = ${email} LIMIT 1`)
  )[0];
  if (existing) throw new Error('A user with that email already exists.');

  const tenantId =
    input.tenantId ??
    rows<{ id: string }>(
      await db.execute(sql`SELECT id FROM tenants ORDER BY created_at LIMIT 1`)
    )[0]?.id;

  if (!tenantId) throw new Error('No tenant exists yet. Create one first.');

  const created = rows<{ id: string }>(
    await db.execute(sql`
      INSERT INTO users (email, name, password_hash)
      VALUES (${email}, ${input.name ?? null}, ${hashPassword(input.password)})
      RETURNING id
    `)
  )[0]!;

  await db.execute(sql`
    INSERT INTO memberships (tenant_id, user_id, role)
    VALUES (${tenantId}, ${created.id}, ${input.role ?? 'owner'})
    ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role
  `);

  return { user: { id: created.id, email, name: input.name ?? null }, tenantId };
}

export interface SignInOutcome {
  ok: boolean;
  sessionId?: string;
  signedIn?: SignedIn;
  message?: string;
}

/**
 * Sign in with email + password.
 *
 * The failure message is deliberately identical for "unknown email" and "wrong
 * password" so the form cannot be used to enumerate accounts.
 */
export async function signInUser(
  email: string,
  password: string,
  userAgent?: string
): Promise<SignInOutcome> {
  const normalised = email.trim().toLowerCase();

  const found = rows<{
    id: string;
    email: string;
    name: string | null;
    password_hash: string | null;
  }>(
    await db.execute(sql`
      SELECT id, email, name, password_hash
      FROM users
      WHERE lower(email) = ${normalised} AND deleted_at IS NULL
      LIMIT 1
    `)
  )[0];

  if (!found || !verifyPassword(password, found.password_hash)) {
    return { ok: false, message: 'Email or password is incorrect.' };
  }

  const membership = rows<{ tenant_id: string; role: string }>(
    await db.execute(sql`
      SELECT tenant_id, role FROM memberships
      WHERE user_id = ${found.id}
      ORDER BY created_at LIMIT 1
    `)
  )[0];

  if (!membership) {
    return { ok: false, message: 'This account is not attached to a tenant.' };
  }

  const session = rows<{ id: string; expires_at: string }>(
    await db.execute(sql`
      INSERT INTO sessions (user_id, tenant_id, user_agent, expires_at)
      VALUES (${found.id}, ${membership.tenant_id}, ${userAgent ?? null},
              now() + interval '${sql.raw(String(SESSION_TTL_DAYS))} days')
      RETURNING id, expires_at
    `)
  )[0]!;

  const user = toUser(found as unknown as Record<string, unknown>);
  const role = membership.role as Role;

  return {
    ok: true,
    sessionId: session.id,
    signedIn: {
      session: {
        id: session.id,
        userId: user.id,
        tenantId: membership.tenant_id,
        expiresAt: session.expires_at,
      },
      user,
      membership: { tenantId: membership.tenant_id, role },
      scope: scopeFor(membership.tenant_id, role),
    },
  };
}

/**
 * Role → scope. Only an owner or admin may mint developer tokens; an agent can
 * converse but must not hand out credentials.
 */
export function scopeFor(tenantId: string, role: Role): Scope {
  const groups =
    role === 'owner' || role === 'admin'
      ? []
      : role === 'agent'
        ? ['billing']
        : ['billing', 'accounts', 'webhooks'];

  return { tenantId, profileIds: null, groups };
}

export function canManageTokens(role: Role): boolean {
  return role === 'owner' || role === 'admin';
}

export function canWrite(role: Role): boolean {
  return role !== 'viewer';
}

export async function resolveUserSession(sessionId: string): Promise<SignedIn | null> {
  if (!sessionId) return null;

  const found = rows<Record<string, unknown>>(
    await db.execute(sql`
      SELECT s.id, s.user_id, s.tenant_id, s.expires_at,
             u.email, u.name, m.role
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      JOIN memberships m ON m.user_id = s.user_id AND m.tenant_id = s.tenant_id
      WHERE s.id = ${sessionId}
        AND s.expires_at > now()
        AND u.deleted_at IS NULL
      LIMIT 1
    `)
  )[0];

  if (!found) return null;

  const role = String(found.role) as Role;

  return {
    session: {
      id: String(found.id),
      userId: String(found.user_id),
      tenantId: String(found.tenant_id),
      expiresAt: String(found.expires_at),
    },
    user: toUser(found),
    membership: { tenantId: String(found.tenant_id), role },
    scope: scopeFor(String(found.tenant_id), role),
  };
}

export async function destroySession(id: string): Promise<void> {
  await db.execute(sql`DELETE FROM sessions WHERE id = ${id}`);
}

export function assertCanManageTokens(role: Role): void {
  if (!canManageTokens(role)) {
    throw new ScopeError('Only an owner or admin can manage developer tokens.');
  }
}
