import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';
import { publicBaseUrl } from '../config';
import { readCredential } from './accounts';

/**
 * LINE webhook support.
 *
 * The connection id in the URL is Relay's account id, never the channel secret.
 * Ingress resolves the active LINE account and its sealed channel secret here,
 * then the adapter verifies and parses the raw request.
 */

export class LineWebhookError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'FORBIDDEN',
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'LineWebhookError';
  }
}

export interface LineWebhookConnection {
  accountId: string;
  tenantId: string;
  profileId: string;
  botUserId: string;
  channelSecret: string;
}

export function lineWebhookUrl(accountId: string): string {
  // Resolved per call so a quick-tunnel hostname change is picked up immediately.
  return `${publicBaseUrl()}/api/webhooks/line/${accountId}`;
}

export async function resolveLineWebhookConnection(
  connectionId: string
): Promise<LineWebhookConnection> {
  // Account ids are UUIDs. Refuse a malformed path before Postgres sees it so
  // an unknown webhook URL gets a clean 404 rather than a 500 cast error.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(connectionId)) {
    throw new LineWebhookError('NOT_FOUND', 404, 'Not found.');
  }

  const found = rows<{
    id: string;
    tenant_id: string;
    profile_id: string;
    platform_account_ref: string;
    status: string;
  }>(
    await db.execute(sql`
      SELECT id, tenant_id, profile_id, platform_account_ref, status
      FROM accounts
      WHERE id = ${connectionId} AND platform = 'line'
      LIMIT 1
    `)
  )[0];

  if (!found || found.status !== 'active') {
    throw new LineWebhookError('NOT_FOUND', 404, 'Not found.');
  }

  let credential;
  try {
    credential = await readCredential(found.id);
  } catch {
    throw new LineWebhookError('FORBIDDEN', 403, 'Forbidden.');
  }

  const channelSecret = credential.extra?.channelSecret;
  if (!channelSecret) {
    throw new LineWebhookError('FORBIDDEN', 403, 'Forbidden.');
  }

  return {
    accountId: found.id,
    tenantId: found.tenant_id,
    profileId: found.profile_id,
    botUserId: found.platform_account_ref,
    channelSecret,
  };
}

export async function markLineWebhookVerified(accountId: string): Promise<void> {
  await db.execute(sql`
    UPDATE accounts
    SET webhook_verified_at = now()
    WHERE id = ${accountId} AND platform = 'line'
  `);
}
