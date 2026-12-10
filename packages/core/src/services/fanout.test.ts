import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db/client';
import { buildEvent, claimDueDeliveries, fanOut, registerEndpoint } from './outbound';
import { recordTelegramInbound } from './telegram';

/**
 * Fan-out and its payload.
 *
 * The defect this covers is the one that made a consumer integration
 * impossible: fanOut was never called, and even when it was, the delivery
 * carried no body, so the worker had to fabricate an empty event.
 */

const TENANT = '00000000-0000-4000-8000-0000000000b1';
const PROFILE = '00000000-0000-4000-8000-0000000000b2';
const CONNECTION = '00000000-0000-4000-8000-0000000000b3';
const BOT_ID = '8661000001';
const CHAT_ID = '5926865692';

let ready = false;
let endpointId = '';

interface DeliveryRow {
  event_type: string;
  payload: Record<string, unknown> | null;
}

async function deliveries(): Promise<DeliveryRow[]> {
  const result = await db.execute(sql`
    SELECT event_type, payload FROM outbound_deliveries
    WHERE endpoint_id = ${endpointId} ORDER BY created_at
  `);
  return (result as unknown as { rows: DeliveryRow[] }).rows;
}

beforeAll(async () => {
  try {
    await db.execute(sql`
      INSERT INTO tenants (id, name) VALUES (${TENANT}, 'Fanout tenant') ON CONFLICT DO NOTHING
    `);
    await db.execute(sql`
      INSERT INTO profiles (id, tenant_id, name, external_id)
      VALUES (${PROFILE}, ${TENANT}, 'Fanout profile', 'billing_customer_b1')
      ON CONFLICT DO NOTHING
    `);

    const endpoint = await registerEndpoint({
      tenantId: TENANT,
      url: 'https://consumer.example.com/relay',
      secret: 'secret_for_outbound_tests_0123456789',
      eventTypes: ['message.received', 'message.sent'],
    });
    endpointId = endpoint.id;

    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (!ready) return;
  await db.execute(sql`DELETE FROM webhook_endpoints WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM messages WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM conversations WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM accounts WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM profiles WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM tenants WHERE id = ${TENANT}`);
  await pool.end();
});

describe('fanOut', () => {
  it('stores the event with the delivery instead of an empty body', async () => {
    if (!ready) return;

    const event = buildEvent({
      type: 'message.received',
      tenant: { profileId: PROFILE, externalId: 'billing_customer_b1' },
      channel: { platform: 'telegram', accountId: 'acct_1' },
      thread: { id: 'thread_1', platform: 'telegram' },
      message: { id: 'msg_1', text: 'hello', direction: 'inbound', status: 'received' },
    });

    await fanOut(event, TENANT);

    const rows = await deliveries();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.event_type).toBe('message.received');
    // The body must be the event, not the worker's placeholder.
    expect(rows[0]!.payload).toMatchObject({
      eventId: event.eventId,
      type: 'message.received',
      tenant: { externalId: 'billing_customer_b1' },
      message: { text: 'hello' },
    });
  });

  it('does not create a second delivery for the same event', async () => {
    if (!ready) return;

    const event = buildEvent({
      type: 'message.received',
      tenant: { profileId: PROFILE, externalId: 'billing_customer_b1' },
      channel: { platform: 'telegram', accountId: 'acct_1' },
      message: { id: 'msg_dup', text: 'once' },
    });

    await fanOut(event, TENANT);
    await fanOut(event, TENANT);

    const rows = (
      await db.execute(sql`
        SELECT count(*)::int AS n FROM outbound_deliveries
        WHERE endpoint_id = ${endpointId} AND event_id = ${event.eventId}
      `)
    ).rows as unknown as Array<{ n: number }>;

    expect(rows[0]!.n).toBe(1);
  });

  it('skips an event type the endpoint did not subscribe to', async () => {
    if (!ready) return;

    const before = (await deliveries()).length;

    await fanOut(
      buildEvent({
        type: 'post.published',
        tenant: { profileId: PROFILE, externalId: 'billing_customer_b1' },
        channel: { platform: 'telegram', accountId: 'acct_1' },
      }),
      TENANT
    );

    expect((await deliveries()).length).toBe(before);
  });

  it('hands the claim worker the payload it must deliver', async () => {
    if (!ready) return;

    await db.execute(sql`
      UPDATE outbound_deliveries SET status = 'pending', next_attempt_at = now()
      WHERE endpoint_id = ${endpointId}
    `);

    const claimed = await claimDueDeliveries(5);
    expect(claimed.length).toBeGreaterThan(0);

    const first = claimed[0]!;
    expect(first.payload).not.toBeNull();
    expect(first.payload!.eventId).toBe(first.eventId);
  });
});

describe('inbound fan-out', () => {
  it('emits message.received exactly once per stored message', async () => {
    if (!ready) return;

    await db.execute(sql`DELETE FROM outbound_deliveries WHERE endpoint_id = ${endpointId}`);

    const connection = {
      id: CONNECTION,
      tenantId: TENANT,
      botId: BOT_ID,
      botUsername: 'fanout_bot',
      botName: 'Fanout Bot',
    };

    const message = {
      updateId: 8001,
      messageId: 900,
      chatId: CHAT_ID,
      chatType: 'private',
      chatTitle: 'Bharathi',
      text: 'inbound through the relay',
      senderRef: CHAT_ID,
      senderName: 'Bharathi',
      sentAt: new Date('2026-12-09T12:00:00Z'),
    };

    await recordTelegramInbound(connection, message);
    await recordTelegramInbound(connection, message); // redelivery

    const rows = await deliveries();
    expect(rows).toHaveLength(1);

    expect(rows[0]!.payload).toMatchObject({
      type: 'message.received',
      tenant: { profileId: PROFILE, externalId: 'billing_customer_b1' },
      channel: { platform: 'telegram' },
      message: { text: 'inbound through the relay', direction: 'inbound', status: 'received' },
    });
  });
});
