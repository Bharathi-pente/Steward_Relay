import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';
import type { Scope } from './scope';
import { assertTenant } from './scope';

/**
 * Dead letters.
 *
 * Replay is the answer to "we had an outage". Without it, a two-hour queue
 * outage becomes a two-hour gap in every customer's inbox with no recovery path.
 *
 * Replay is bounded and ordered, because a replayed burst must drip rather than
 * flood the same account that just recovered.
 */

export interface DeadLetter {
  id: string;
  kind: string;
  refId: string;
  tenantId: string | null;
  error: string | null;
  attempts: number;
  createdAt: string;
  replayedAt: string | null;
}

interface DeadLetterRow {
  id: string;
  kind: string;
  ref_id: string;
  tenant_id: string | null;
  error: string | null;
  attempts: number;
  created_at: string;
  replayed_at: string | null;
}

function toDeadLetter(r: DeadLetterRow): DeadLetter {
  return {
    id: r.id,
    kind: r.kind,
    refId: r.ref_id,
    tenantId: r.tenant_id,
    error: r.error,
    attempts: r.attempts,
    createdAt: r.created_at,
    replayedAt: r.replayed_at,
  };
}

export async function listDeadLetters(
  scope: Scope,
  limit = 50
): Promise<DeadLetter[]> {
  const result = await db.execute(sql`
    SELECT id, kind, ref_id, tenant_id, error, attempts, created_at, replayed_at
    FROM dead_letters
    WHERE (tenant_id = ${scope.tenantId} OR tenant_id IS NULL)
    ORDER BY created_at DESC
    LIMIT ${limit}
  `);
  return rows<DeadLetterRow>(result).map(toDeadLetter);
}

export async function openDeadLetterCount(scope: Scope): Promise<number> {
  const result = await db.execute(sql`
    SELECT count(*)::int AS n
    FROM dead_letters
    WHERE replayed_at IS NULL AND (tenant_id = ${scope.tenantId} OR tenant_id IS NULL)
  `);
  return rows<{ n: number }>(result)[0]?.n ?? 0;
}

export async function recordDeadLetter(input: {
  kind: 'webhook' | 'outbound' | 'post';
  refId: string;
  tenantId?: string | null;
  payload?: unknown;
  error: string;
  attempts: number;
}): Promise<string> {
  const result = await db.execute(sql`
    INSERT INTO dead_letters (kind, ref_id, tenant_id, payload, error, attempts)
    VALUES (${input.kind}, ${input.refId}, ${input.tenantId ?? null},
            ${input.payload ? JSON.stringify(input.payload) : null}::jsonb,
            ${input.error}, ${input.attempts})
    RETURNING id
  `);
  return rows<{ id: string }>(result)[0]!.id;
}

export interface ReplayTarget {
  eventId: string;
  receivedAt: string;
}

/**
 * Claims dead letters for replay and releases the original events so the worker
 * can pick them up again.
 *
 * The batch size is bounded on purpose: replaying a thousand events at once
 * would trip every provider's rate limit the moment connectivity returns.
 */
export async function claimForReplay(
  scope: Scope,
  limit = 10
): Promise<ReplayTarget[]> {
  const letters = await db.execute(sql`
    WITH due AS (
      SELECT id, kind, ref_id
      FROM dead_letters
      WHERE replayed_at IS NULL
        AND (tenant_id = ${scope.tenantId} OR tenant_id IS NULL)
      ORDER BY created_at
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE dead_letters d
    SET replayed_at = now()
    FROM due
    WHERE d.id = due.id
    RETURNING d.ref_id AS event_id
  `);

  const ids = rows<{ event_id: string }>(letters);

  // Release the original rows so the apply worker will claim them again.
  const released: ReplayTarget[] = [];
  for (const { event_id } of ids) {
    const updated = await db.execute(sql`
      UPDATE webhook_events
      SET dead_lettered_at = NULL, claimed_at = NULL, next_attempt_at = now(), attempts = 0
      WHERE id = ${event_id}
      RETURNING id, received_at
    `);
    const found = rows<{ id: string; received_at: string }>(updated)[0];
    if (found) released.push({ eventId: found.id, receivedAt: found.received_at });
  }

  return released;
}

/** The housekeeping half: a dead letter older than 30 days is pruned. */
export async function pruneDeadLetters(): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM dead_letters WHERE created_at < now() - interval '30 days'
    RETURNING id
  `);
  return rows<{ id: string }>(result).length;
}

/** Guards against a route replaying another tenant's letters. */
export function assertReplayAllowed(scope: Scope, letter: DeadLetter): void {
  if (letter.tenantId) assertTenant(scope, letter.tenantId);
}
