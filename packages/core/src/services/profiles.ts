import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, row, rows } from '../db/client';
import type { Scope } from './scope';
import { assertProfile, assertTenant } from './scope';

/**
 * One profile per end customer, keyed on Steward's own customer id.
 *
 * Onboarding is idempotent by `external_id`: a retried signup inserts nothing
 * and returns the existing row. That is what makes a create that timed out on
 * the caller's side safe to send again.
 */

export interface Profile {
  id: string;
  tenantId: string;
  externalId: string;
  name: string;
  timezone: string;
  createdAt: string;
}

export class ConflictError extends Error {
  readonly status = 409;
  readonly code = 'conflict';
  constructor(message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

export class NotFoundError extends Error {
  readonly status = 404;
  readonly code = 'not_found';
  constructor(message = 'Not found.') {
    super(message);
  }
}

interface ProfileRow {
  id: string;
  tenant_id: string;
  external_id: string;
  name: string;
  timezone: string;
  created_at: string;
}

function toProfile(r: ProfileRow): Profile {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    externalId: r.external_id,
    name: r.name,
    timezone: r.timezone,
    createdAt: r.created_at,
  };
}

export async function createProfile(input: {
  tenantId: string;
  externalId: string;
  name: string;
  timezone?: string;
}): Promise<{ profile: Profile; created: boolean }> {
  const existing = await findProfileByExternalId(input.tenantId, input.externalId);
  if (existing) return { profile: existing, created: false };

  try {
    const created = await db.execute(sql`
      INSERT INTO profiles (tenant_id, external_id, name, timezone)
      VALUES (${input.tenantId}, ${input.externalId}, ${input.name}, ${input.timezone ?? 'UTC'})
      RETURNING id, tenant_id, external_id, name, timezone, created_at
    `);
    return { profile: toProfile(row<ProfileRow>(created)), created: true };
  } catch (error) {
    // A concurrent signup won the race; return theirs rather than failing.
    const raced = await findProfileByExternalId(input.tenantId, input.externalId);
    if (raced) return { profile: raced, created: false };
    throw error;
  }
}

export async function findProfileByExternalId(
  tenantId: string,
  externalId: string
): Promise<Profile | null> {
  const result = await db.execute(sql`
    SELECT id, tenant_id, external_id, name, timezone, created_at
    FROM profiles
    WHERE tenant_id = ${tenantId} AND external_id = ${externalId} AND deleted_at IS NULL
    LIMIT 1
  `);
  const found = rows<ProfileRow>(result)[0];
  return found ? toProfile(found) : null;
}

export async function getProfile(scope: Scope, profileId: string): Promise<Profile> {
  const result = await db.execute(sql`
    SELECT id, tenant_id, external_id, name, timezone, created_at
    FROM profiles
    WHERE id = ${profileId} AND tenant_id = ${scope.tenantId} AND deleted_at IS NULL
    LIMIT 1
  `);
  const profile = toProfile(row<ProfileRow>(result));

  // Re-check the scope even though the query was already scoped.
  assertProfile(scope, profile.id);
  assertTenant(scope, profile.tenantId);

  return profile;
}

export async function listProfiles(scope: Scope): Promise<Profile[]> {
  const result = await db.execute(sql`
    SELECT id, tenant_id, external_id, name, timezone, created_at
    FROM profiles
    WHERE tenant_id = ${scope.tenantId} AND deleted_at IS NULL
    ORDER BY created_at
  `);

  return rows<ProfileRow>(result)
    .map(toProfile)
    .filter((p) => scope.profileIds === null || scope.profileIds.includes(p.id));
}

export async function updateProfile(
  scope: Scope,
  profileId: string,
  input: { name?: string; timezone?: string; messageRetentionDays?: number | null }
): Promise<Profile> {
  await getProfile(scope, profileId);

  const result = await db.execute(sql`
    UPDATE profiles
    SET name = COALESCE(${input.name ?? null}, name),
        timezone = COALESCE(${input.timezone ?? null}, timezone),
        updated_at = now()
    WHERE id = ${profileId} AND tenant_id = ${scope.tenantId}
    RETURNING id, tenant_id, external_id, name, timezone, created_at
  `);

  return toProfile(row<ProfileRow>(result));
}

/**
 * A profile with active accounts cannot be deleted — leaving them behind would
 * orphan credentials.
 */
export async function deleteProfile(scope: Scope, profileId: string): Promise<void> {
  await getProfile(scope, profileId);

  const active = await db.execute(sql`
    SELECT count(*)::int AS n
    FROM accounts
    WHERE profile_id = ${profileId} AND status <> 'disconnected'
  `);
  const count = rows<{ n: number }>(active)[0]?.n ?? 0;
  if (count > 0) {
    throw new ConflictError(
      `${count} account${count === 1 ? '' : 's'} still connected. Disconnect them first.`,
      { connectedAccounts: count }
    );
  }

  await db.execute(sql`
    UPDATE profiles SET deleted_at = now(), updated_at = now()
    WHERE id = ${profileId} AND tenant_id = ${scope.tenantId}
  `);
}

/** Used by the event worker: an inbound event resolves to a profile by external id. */
export async function resolveProfileByExternalId(externalId: string): Promise<Profile | null> {
  const result = await db.execute(sql`
    SELECT id, tenant_id, external_id, name, timezone, created_at
    FROM profiles
    WHERE external_id = ${externalId} AND deleted_at IS NULL
    LIMIT 1
  `);
  const found = rows<ProfileRow>(result)[0];
  return found ? toProfile(found) : null;
}

export function hashContent(parts: Array<string | null | undefined>): Buffer {
  const normalised = parts
    .filter((p): p is string => typeof p === 'string')
    .map((p) => p.trim().toLowerCase())
    .join('\u0000');
  return crypto.createHash('sha256').update(normalised).digest();
}
