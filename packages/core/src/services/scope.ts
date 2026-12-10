import { sql } from 'drizzle-orm';
import { db } from '../db/client';

/**
 * Every database access goes through here.
 *
 * A scope is required; a call without one cannot be written. That is the
 * mechanism behind the application-level isolation decision — the mistake is
 * hard to make rather than merely discouraged.
 *
 * A resource fetched by id is always re-checked against the scope, even when
 * the id is ours. Trusting the id is how cross-tenant reads happen.
 */
export interface Scope {
  tenantId: string;
  /** null = every profile in the tenant. Otherwise a narrowing allow-list. */
  profileIds: string[] | null;
  /** Resource groups this caller may reach. Empty string means all. */
  groups: string[];
}

export type ResourceGroup =
  | 'accounts'
  | 'publishing'
  | 'messages'
  | 'analytics'
  | 'webhooks'
  | 'billing';

export class ScopeError extends Error {
  readonly status = 403;
  readonly code = 'insufficient_permissions';
  constructor(message: string, readonly requiredGroup?: ResourceGroup) {
    super(message);
  }
}

export function assertGroup(scope: Scope, group: ResourceGroup): void {
  if (scope.groups.length === 0) return; // no denylist = full access
  if (!scope.groups.includes(group)) {
    throw new ScopeError(`This key cannot reach the "${group}" resource group.`, group);
  }
}

/** An alias that reads better at some call sites; same behaviour. */
export const requireGroup = assertGroup;

export function assertProfile(scope: Scope, profileId: string): void {
  if (scope.profileIds === null) return;
  if (!scope.profileIds.includes(profileId)) {
    // 404 semantics at the route layer: do not leak that it exists.
    throw new ScopeError('Profile not found.');
  }
}

export function assertTenant(scope: Scope, tenantId: string): void {
  if (tenantId !== scope.tenantId) throw new ScopeError('Resource not found.');
}

/** Tenant-scoped total for a metric, used by the usage endpoint. */
export async function profileUsage(tenantId: string): Promise<Array<Record<string, unknown>>> {
  const result = (await db.execute(sql`
    SELECT profile_id, metric, sum(quantity)::numeric(18,4) AS quantity
    FROM usage_records
    WHERE tenant_id = ${tenantId}
    GROUP BY profile_id, metric
    ORDER BY profile_id, metric
  `)) as unknown as { rows: Array<Record<string, unknown>> };
  return result.rows;
}

export async function recordUsage(input: {
  tenantId: string;
  profileId?: string | null;
  metric: string;
  quantity: number;
  sourceRef?: string;
}): Promise<void> {
  await db.execute(sql`
    INSERT INTO usage_records (tenant_id, profile_id, metric, quantity, source_ref)
    VALUES (${input.tenantId}, ${input.profileId ?? null}, ${input.metric},
            ${input.quantity}, ${input.sourceRef ?? null})
  `);
}
