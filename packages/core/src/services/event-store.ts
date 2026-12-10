import { sql } from 'drizzle-orm';
import { db } from '../db/client';

export interface IngestEventInput {
  /** Provider event id. The dedupe key. */
  id: string;
  platform: string;
  eventName: string;
  payload: unknown;
}

export type IngestResult = 'inserted' | 'duplicate';

/**
 * The only write the ingress path is allowed to make.
 *
 * Dedupe happens against `webhook_event_ids` — a small, non-partitioned table —
 * because `webhook_events` is partitioned by month and Postgres requires the
 * partition key in every unique constraint. A composite key there would never
 * catch a replay, since `received_at` differs on every delivery.
 */
export async function ingestEvent(input: IngestEventInput): Promise<IngestResult> {
  const claimed = (await db.execute(sql`
    INSERT INTO webhook_event_ids (id, platform)
    VALUES (${input.id}, ${input.platform})
    ON CONFLICT (id) DO NOTHING
    RETURNING id
  `)) as unknown as { rows: unknown[] };

  if (claimed.rows.length === 0) return 'duplicate';

  await db.execute(sql`
    INSERT INTO webhook_events (id, platform, event_name, payload)
    VALUES (${input.id}, ${input.platform}, ${input.eventName}, ${JSON.stringify(input.payload)}::jsonb)
  `);

  return 'inserted';
}

export interface ClaimedEvent {
  id: string;
  receivedAt: string;
  claimedAt: string;
  platform: string;
  eventName: string;
  payload: Record<string, unknown>;
}

/**
 * Claims one event atomically.
 *
 * The claim happens inside Postgres deliberately: matching on a timestamp
 * round-tripped through a JS Date loses microseconds, and the same row would be
 * re-claimed forever. `FOR UPDATE SKIP LOCKED` makes this safe with several
 * worker replicas.
 */
export async function claimNextEvent(): Promise<ClaimedEvent | null> {
  const result = (await db.execute(sql`
    WITH due AS (
      SELECT id, received_at
      FROM webhook_events
      WHERE applied_at IS NULL
        AND dead_lettered_at IS NULL
        AND claimed_at IS NULL
      ORDER BY received_at
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    UPDATE webhook_events e
    SET claimed_at = now()
    FROM due
    WHERE e.id = due.id AND e.received_at = due.received_at
    RETURNING e.id, e.received_at, e.claimed_at, e.platform, e.event_name, e.payload
  `)) as unknown as {
    rows: Array<{
      id: string;
      received_at: string;
      claimed_at: string;
      platform: string;
      event_name: string;
      payload: Record<string, unknown> | null;
    }>;
  };

  const row = result.rows[0];
  if (!row) return null;

  return {
    id: row.id,
    receivedAt: row.received_at,
    claimedAt: row.claimed_at,
    platform: row.platform,
    eventName: row.event_name,
    payload: row.payload ?? {},
  };
}

export async function markApplied(event: ClaimedEvent): Promise<void> {
  await db.execute(sql`
    UPDATE webhook_events
    SET applied_at = now(), attempts = attempts + 1, claimed_at = NULL
    WHERE id = ${event.id} AND received_at = ${event.receivedAt}::timestamptz
  `);
}

export interface RecordFailureInput {
  event: ClaimedEvent;
  error: string;
  /** When true the event stops being retried and is preserved for replay. */
  deadLetter: boolean;
}

export async function recordFailure(input: RecordFailureInput): Promise<void> {
  await db.execute(sql`
    UPDATE webhook_events
    SET attempts = attempts + 1,
        last_error = ${input.error},
        claimed_at = NULL,
        dead_lettered_at = ${input.deadLetter ? sql`now()` : sql`NULL`}
    WHERE id = ${input.event.id} AND received_at = ${input.event.receivedAt}::timestamptz
  `);
}
