import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, row, rows , textArray } from '../db/client';
import type { Scope } from '../services/scope';
import { ScopeError } from '../services/scope';

/**
 * API keys are hashed at rest and shown exactly once, at creation. Comparison
 * is by hash, never by prefix.
 */

export type Permission = 'read' | 'write';

export interface ApiKey {
  id: string;
  tenantId: string;
  name: string;
  keyPrefix: string;
  scope: string;
  profileIds: string[] | null;
  permission: Permission;
  disabledGroups: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
}

export function hashKey(plaintext: string): string {
  return crypto.createHash('sha256').update(plaintext).digest('hex');
}

export function generateKey(): { plaintext: string; prefix: string; hash: string } {
  const secret = crypto.randomBytes(32).toString('base64url');
  const plaintext = `sk_live_${secret}`;
  return {
    plaintext,
    prefix: plaintext.slice(0, 12),
    hash: hashKey(plaintext),
  };
}

export async function createApiKey(input: {
  tenantId: string;
  name: string;
  scope: 'tenant' | 'profiles';
  profileIds?: string[];
  permission?: Permission;
  disabledGroups?: string[];
  expiresInDays?: number;
}): Promise<{ apiKey: ApiKey; plaintext: string }> {
  const generated = generateKey();

  if (input.scope === 'profiles' && !input.profileIds?.length) {
    throw new ScopeError('A profile-scoped key needs at least one profile.');
  }

  // A nested sql fragment cannot be used as a bare value: it interpolates as an
  // empty string. Compute the instant up front instead.
  const expiresAt = input.expiresInDays
    ? new Date(Date.now() + input.expiresInDays * 86_400_000)
    : null;

  const result = await db.execute(sql`
    INSERT INTO api_keys
      (tenant_id, name, key_hash, key_prefix, scope, profile_ids, permission,
       disabled_groups, expires_at)
    VALUES (${input.tenantId}, ${input.name}, ${generated.hash}, ${generated.prefix},
            ${input.scope}, ${textArray(input.profileIds, 'uuid')},
            ${input.permission ?? 'write'},
            ${textArray(input.disabledGroups)}, ${expiresAt})
    RETURNING id, tenant_id, name, key_prefix, scope, profile_ids, permission,
              disabled_groups, expires_at, last_used_at
  `);

  return {
    apiKey: toApiKey(row<Record<string, unknown>>(result)),
    // Shown exactly once. Never retrievable again.
    plaintext: generated.plaintext,
  };
}

function toApiKey(r: Record<string, unknown>): ApiKey {
  return {
    id: String(r.id),
    tenantId: String(r.tenant_id),
    name: String(r.name),
    keyPrefix: String(r.key_prefix),
    scope: String(r.scope),
    profileIds: (r.profile_ids as string[] | null) ?? null,
    permission: (r.permission as Permission) ?? 'write',
    disabledGroups: (r.disabled_groups as string[]) ?? [],
    expiresAt: (r.expires_at as string | null) ?? null,
    lastUsedAt: (r.last_used_at as string | null) ?? null,
  };
}

export interface ResolvedKey {
  apiKey: ApiKey;
  scope: Scope;
}

/** Resolves a bearer token to a Scope. Returns null rather than throwing. */
export async function resolveApiKey(plaintext: string): Promise<ResolvedKey | null> {
  const result = await db.execute(sql`
    SELECT id, tenant_id, name, key_prefix, scope, profile_ids, permission,
           disabled_groups, expires_at, last_used_at
    FROM api_keys
    WHERE key_hash = ${hashKey(plaintext)}
      AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > now())
    LIMIT 1
  `);

  // Must NOT throw on a miss: an unknown key is a null, not an error.
  const found = rows<Record<string, unknown>>(result)[0];
  if (!found) return null;

  const apiKey = toApiKey(found);

  await db.execute(sql`UPDATE api_keys SET last_used_at = now() WHERE id = ${apiKey.id}`);

  return {
    apiKey,
    scope: {
      tenantId: apiKey.tenantId,
      profileIds: apiKey.scope === 'profiles' ? apiKey.profileIds : null,
      groups: apiKey.disabledGroups,
    },
  };
}

export async function listApiKeys(tenantId: string): Promise<ApiKey[]> {
  const result = await db.execute(sql`
    SELECT id, tenant_id, name, key_prefix, scope, profile_ids, permission,
           disabled_groups, expires_at, last_used_at
    FROM api_keys WHERE tenant_id = ${tenantId} AND revoked_at IS NULL
    ORDER BY created_at DESC
  `);
  return rows<Record<string, unknown>>(result).map(toApiKey);
}

export async function revokeApiKey(tenantId: string, id: string): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE api_keys SET revoked_at = now()
    WHERE id = ${id} AND tenant_id = ${tenantId} AND revoked_at IS NULL
  `);
  return rows<unknown>(result).length > 0;
}

/**
 * A read-only key must never send or publish. This is checked in the handler
 * before the domain logic runs.
 */
export function assertWritable(permission: Permission): void {
  if (permission !== 'write') {
    throw new ScopeError('This key is read-only.');
  }
}
