import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';

/**
 * Durable Bluesky DM cursor.
 *
 * The provider cursor is opaque and is never derived from a message id. It is
 * written only after a poll's items are durably ingested, so a crash replays
 * the same page and deduplication absorbs it.
 */

export interface BlueskyInboxState {
  cursor: string | null;
  bootstrapped: boolean;
}

export async function getBlueskyInboxState(accountId: string): Promise<BlueskyInboxState> {
  const found = rows<{ cursor: string | null; bootstrapped: boolean }>(
    await db.execute(sql`
      SELECT cursor, bootstrapped
      FROM bluesky_inbox_state
      WHERE account_id = ${accountId}
      LIMIT 1
    `)
  )[0];

  return {
    cursor: found?.cursor ?? null,
    bootstrapped: found?.bootstrapped ?? false,
  };
}

export async function markBlueskySyncSuccess(
  accountId: string,
  tenantId: string,
  cursor: string | null
): Promise<void> {
  await db.execute(sql`
    INSERT INTO bluesky_inbox_state
      (account_id, tenant_id, cursor, bootstrapped, last_success_at,
       failure_count, last_error, updated_at)
    VALUES (${accountId}, ${tenantId}, ${cursor}, true, now(), 0, NULL, now())
    ON CONFLICT (account_id) DO UPDATE SET
      tenant_id       = EXCLUDED.tenant_id,
      cursor          = COALESCE(EXCLUDED.cursor, bluesky_inbox_state.cursor),
      bootstrapped    = true,
      last_success_at = now(),
      failure_count   = 0,
      last_error      = NULL,
      updated_at      = now()
  `);
}

export async function recordBlueskySyncFailure(
  accountId: string,
  tenantId: string,
  error: string
): Promise<void> {
  const message = error.slice(0, 500);

  await db.execute(sql`
    INSERT INTO bluesky_inbox_state
      (account_id, tenant_id, cursor, bootstrapped, last_success_at,
       failure_count, last_error, updated_at)
    VALUES (${accountId}, ${tenantId}, NULL, false, NULL, 1, ${message}, now())
    ON CONFLICT (account_id) DO UPDATE SET
      tenant_id     = EXCLUDED.tenant_id,
      failure_count = bluesky_inbox_state.failure_count + 1,
      last_error    = ${message},
      updated_at    = now()
  `);
}
