import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, row, rows } from '../db/client';

/**
 * Three layers, because they solve three different problems:
 *   1. Idempotency-Key  → a retried transport, a timeout, a crash
 *   2. request id + body → a retried request that regenerated its key
 *   3. content fingerprint → a human double-tap
 *
 * Only 2xx is stored. A 5xx RELEASES the key because the write may have
 * happened, so the caller must reconcile before retrying.
 */

const TTL_HOURS = 24;

export interface StoredResponse {
  statusCode: number;
  body: unknown;
  resourceId?: string | null;
}

export interface ReplayResult {
  replayed: boolean;
  response?: StoredResponse;
}

function scopeKey(scope: string, key: string): { scope: string; key: string } {
  return { scope, key };
}

export async function lookup(scope: string, key: string): Promise<ReplayResult> {
  const result = await db.execute(sql`
    SELECT status_code, response_body, resource_id
    FROM idempotency_keys
    WHERE scope = ${scope} AND key = ${key} AND expires_at > now()
    LIMIT 1
  `);

  const found = rows<{ status_code: number; response_body: unknown; resource_id: string | null }>(
    result
  )[0];

  if (!found) return { replayed: false };

  return {
    replayed: true,
    response: {
      statusCode: found.status_code,
      body: found.response_body,
      resourceId: found.resource_id,
    },
  };
}

export async function store(
  scope: string,
  key: string,
  requestHash: Buffer | null,
  response: StoredResponse
): Promise<void> {
  // Only 2xx is remembered. Storing a failure turns a retry into a fake success.
  if (response.statusCode < 200 || response.statusCode >= 300) return;

  await db.execute(sql`
    INSERT INTO idempotency_keys
      (scope, key, request_hash, status_code, response_body, resource_id, expires_at)
    VALUES (${scope}, ${key}, ${requestHash}, ${response.statusCode},
            ${JSON.stringify(response.body ?? null)}::jsonb, ${response.resourceId ?? null},
            now() + interval '${sql.raw(String(TTL_HOURS))} hours')
    ON CONFLICT (scope, key) DO NOTHING
  `);
}

/** A 5xx means the write may have happened, so the key must not replay. */
export async function release(scope: string, key: string): Promise<void> {
  await db.execute(sql`
    DELETE FROM idempotency_keys WHERE scope = ${scope} AND key = ${key}
  `);
}

export async function prune(): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM idempotency_keys WHERE expires_at <= now()
  `);
  return rows<unknown>(result).length;
}

export function hashRequest(body: unknown): Buffer {
  return crypto.createHash('sha256').update(JSON.stringify(body ?? null)).digest();
}

export { scopeKey };
