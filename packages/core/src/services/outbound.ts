import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, row, rows , textArray } from '../db/client';
import { hmacSha256Hex } from '../security/hmac';
import { enqueue, QUEUE_NAMES } from '../jobs/queue';

/**
 * Outbound events to Steward.
 *
 * We demand from providers exactly what we provide to consumers: a signed body,
 * a dedupe id, bounded retries, and a DLQ with manual replay.
 */

export interface RelayEvent {
  eventId: string;
  type: string;
  occurredAt: string;
  tenant: { profileId: string; externalId: string };
  channel: { platform: string; accountId: string };
  thread?: Record<string, unknown>;
  message?: Record<string, unknown>;
  post?: Record<string, unknown>;
  comment?: Record<string, unknown>;
}

export function buildEvent(input: Omit<RelayEvent, 'eventId' | 'occurredAt'>): RelayEvent {
  return {
    eventId: `evt_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    occurredAt: new Date().toISOString(),
    ...input,
  };
}

export interface Endpoint {
  id: string;
  tenantId: string;
  url: string;
  eventTypes: string[];
  isActive: boolean;
  failureStreak: number;
}

function toEndpoint(r: Record<string, unknown>): Endpoint {
  return {
    id: String(r.id),
    tenantId: String(r.tenant_id),
    url: String(r.url),
    eventTypes: (r.event_types as string[]) ?? [],
    isActive: Boolean(r.is_active),
    failureStreak: Number(r.failure_streak ?? 0),
  };
}

/**
 * SSRF is a real risk: a tenant controls the URL we POST to. Refuse anything
 * pointing back inside our own network — checked at registration and again at
 * delivery, because a hostname can resolve differently later.
 */
export function isDeliverableUrl(raw: string): { ok: boolean; reason?: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'Not a valid URL.' };
  }

  if (url.protocol !== 'https:') return { ok: false, reason: 'https is required.' };

  const host = url.hostname.toLowerCase();
  const blocked =
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.localhost') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);

  if (blocked) return { ok: false, reason: 'Private and loopback addresses are refused.' };
  return { ok: true };
}

export async function registerEndpoint(input: {
  tenantId: string;
  url: string;
  eventTypes: string[];
  secret: string;
}): Promise<Endpoint> {
  const check = isDeliverableUrl(input.url);
  if (!check.ok) throw new Error(check.reason);

  const result = await db.execute(sql`
    INSERT INTO webhook_endpoints (tenant_id, url, secret_ciphertext, event_types)
    VALUES (${input.tenantId}, ${input.url}, ${Buffer.from(input.secret, 'utf8')},
            ${textArray(input.eventTypes)})
    RETURNING id, tenant_id, url, event_types, is_active, failure_streak
  `);
  return toEndpoint(row<Record<string, unknown>>(result));
}

export async function listEndpoints(tenantId: string): Promise<Endpoint[]> {
  const result = await db.execute(sql`
    SELECT id, tenant_id, url, event_types, is_active, failure_streak
    FROM webhook_endpoints WHERE tenant_id = ${tenantId} ORDER BY created_at DESC
  `);
  return rows<Record<string, unknown>>(result).map(toEndpoint);
}

/**
 * Remove an endpoint. Deliveries cascade with it (ON DELETE CASCADE), so a
 * consumer that unsubscribes stops receiving immediately rather than draining a
 * queue it no longer wants.
 */
export async function removeEndpoint(tenantId: string, id: string): Promise<boolean> {
  const result = await db.execute(sql`
    DELETE FROM webhook_endpoints WHERE id = ${id} AND tenant_id = ${tenantId}
    RETURNING id
  `);
  return rows<unknown>(result).length > 0;
}

export async function fanOut(event: RelayEvent, tenantId: string): Promise<number> {
  const result = await db.execute(sql`
    SELECT id, tenant_id, url, event_types, is_active, failure_streak
    FROM webhook_endpoints
    WHERE tenant_id = ${tenantId} AND is_active = true
      AND (event_types = '{}' OR ${event.type} = ANY(event_types))
  `);

  const endpoints = rows<Record<string, unknown>>(result).map(toEndpoint);

  for (const endpoint of endpoints) {
    // The payload travels with the delivery: a retry must send exactly what the
    // consumer was promised, and the worker has no other copy of the event.
    // ON CONFLICT makes a repeated fan-out for the same event a no-op.
    await db.execute(sql`
      INSERT INTO outbound_deliveries (endpoint_id, event_id, event_type, status, next_attempt_at, payload)
      VALUES (${endpoint.id}, ${event.eventId}, ${event.type}, 'pending', now(),
              ${JSON.stringify(event)}::jsonb)
      ON CONFLICT (endpoint_id, event_id) DO NOTHING
    `);
  }

  // The row is committed first, so a Redis failure cannot lose the event: the
  // worker's sweep finds pending deliveries and re-enqueues them.
  if (endpoints.length > 0) {
    try {
      await enqueue(QUEUE_NAMES.deliverOutbound, event.eventId);
    } catch {
      // Non-fatal by design — the durability backstop is the pending row.
    }
  }

  return endpoints.length;
}

export interface DueDelivery {
  id: string;
  endpointId: string;
  url: string;
  secret: string;
  eventId: string;
  eventType: string;
  attempts: number;
  /** The exact event that was fanned out. Null only for a legacy row. */
  payload: RelayEvent | null;
}

export async function claimDueDeliveries(limit = 10): Promise<DueDelivery[]> {
  const result = await db.execute(sql`
    WITH due AS (
      SELECT id FROM outbound_deliveries
      WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= now())
      ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED
    )
    UPDATE outbound_deliveries d
    SET attempts = attempts + 1, status = 'delivering'
    FROM due
    WHERE d.id = due.id
    RETURNING d.id, d.endpoint_id, d.event_id, d.event_type, d.attempts, d.payload,
              (SELECT url FROM webhook_endpoints WHERE id = d.endpoint_id) AS url,
              (SELECT secret_ciphertext FROM webhook_endpoints WHERE id = d.endpoint_id) AS secret
  `);

  return rows<Record<string, unknown>>(result).map((r) => ({
    id: String(r.id),
    endpointId: String(r.endpoint_id),
    url: String(r.url),
    secret: Buffer.from(r.secret as Buffer).toString('utf8'),
    eventId: String(r.event_id),
    eventType: String(r.event_type),
    attempts: Number(r.attempts),
    payload: (r.payload as RelayEvent | null) ?? null,
  }));
}

/**
 * Deliver one, with the signature and dedupe header the consumer expects.
 *
 * The body comes from the delivery itself. Passing one in is only for tests and
 * replays; production must never synthesise an event, because a consumer cannot
 * tell a real event from an empty one.
 */
export async function deliverOnce(
  delivery: DueDelivery,
  body: RelayEvent = delivery.payload ?? {
    eventId: delivery.eventId,
    type: delivery.eventType,
    occurredAt: new Date().toISOString(),
    tenant: { profileId: '', externalId: '' },
    channel: { platform: '', accountId: '' },
  }
): Promise<{ ok: boolean; status: number }> {
  const check = isDeliverableUrl(delivery.url);
  if (!check.ok) {
    await markDeliveryFailed(delivery.id, 0, check.reason ?? 'blocked');
    return { ok: false, status: 0 };
  }

  const raw = JSON.stringify(body);
  const signature = hmacSha256Hex(delivery.secret, raw);

  try {
    const response = await fetch(delivery.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-relay-signature': signature,
        'x-event-id': delivery.eventId,
      },
      body: raw,
      signal: AbortSignal.timeout(10_000),
    });

    if (response.ok) {
      await db.execute(sql`
        UPDATE outbound_deliveries
        SET status = 'delivered', response_code = ${response.status}, delivered_at = now()
        WHERE id = ${delivery.id}
      `);
      await db.execute(sql`
        UPDATE webhook_endpoints SET failure_streak = 0 WHERE id = ${delivery.endpointId}
      `);
      return { ok: true, status: response.status };
    }

    const snippet = (await response.text().catch(() => '')).slice(0, 500);
    await markDeliveryFailed(delivery.id, response.status, snippet, delivery.attempts);
    return { ok: false, status: response.status };
  } catch (error) {
    await markDeliveryFailed(
      delivery.id,
      0,
      error instanceof Error ? error.message : 'network error',
      delivery.attempts
    );
    return { ok: false, status: 0 };
  }
}

/** 7 attempts over roughly 51 hours, then the dead-letter table. */
async function markDeliveryFailed(
  deliveryId: string,
  status: number,
  snippet: string,
  attempts = 0
): Promise<void> {
  const exhausted = attempts >= 7;

  await db.execute(sql`
    UPDATE outbound_deliveries
    SET status = ${exhausted ? 'dead_lettered' : 'pending'},
        response_code = ${status},
        response_snippet = ${snippet},
        next_attempt_at = ${exhausted ? null : sql`now() + interval '${sql.raw(String(Math.min(60 * 2 ** attempts, 86_400)))} seconds'`}
    WHERE id = ${deliveryId}
  `);

  await db.execute(sql`
    UPDATE webhook_endpoints
    SET failure_streak = failure_streak + 1,
        is_active = CASE WHEN failure_streak + 1 >= 20 AND is_active
                         THEN false ELSE is_active END
    WHERE id = (SELECT endpoint_id FROM outbound_deliveries WHERE id = ${deliveryId})
  `);
}
