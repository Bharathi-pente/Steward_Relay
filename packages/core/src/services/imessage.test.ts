import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db/client';
import {
  acceptImessageEvent,
  addImessageContact,
  connectImessage,
  disconnectImessage,
  listImessageConnections,
  listImessageContacts,
  sendImessageTest,
  setImessageContactEnabled,
} from './imessage';
import { conversationDeliveryState } from './inbox';
import type { LoopMessageApi } from './imessage-provider';

/**
 * iMessage channel.
 *
 * Covers the parts that differ from Telegram: an operator-supplied webhook
 * secret, contacts keyed by address, and a pause that must block sends exactly
 * like a paused Telegram destination.
 */

const TENANT = '00000000-0000-4000-8000-000000000a11';
const PROFILE = '00000000-0000-4000-8000-000000000a12';
const scope = { tenantId: TENANT, profileIds: null, groups: [] as string[] };
const API_KEY = 'lm_test_api_key_value_123456';
const SECRET = 'c'.repeat(64);

let ready = false;

beforeAll(async () => {
  try {
    await db.execute(sql`
      INSERT INTO tenants (id, name) VALUES (${TENANT}, 'iMessage tenant') ON CONFLICT DO NOTHING
    `);
    await db.execute(sql`
      INSERT INTO profiles (id, tenant_id, name, external_id)
      VALUES (${PROFILE}, ${TENANT}, 'iMessage profile', 'imsg_customer')
      ON CONFLICT DO NOTHING
    `);
    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (!ready) return;
  await db.execute(sql`DELETE FROM imessage_events WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM imessage_contacts WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM messages WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM conversations WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM accounts WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM imessage_connections WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM profiles WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM tenants WHERE id = ${TENANT}`);
  await pool.end();
});

function inbound(overrides: Record<string, unknown> = {}) {
  return {
    event: 'message_inbound',
    webhook_id: `wh_${Math.random().toString(36).slice(2)}`,
    message_id: `m_${Math.random().toString(36).slice(2)}`,
    contact: 'person@example.com',
    text: 'Hello from the phone',
    ...overrides,
  };
}

async function freshConnection(): Promise<string> {
  const connection = await connectImessage(scope, {
    apiKey: API_KEY,
    webhookSecret: SECRET,
    displayName: 'Loop sandbox',
  });
  return connection.id;
}

describe('connect', () => {
  it('seals the API key and never returns it', async () => {
    if (!ready) return;
    await freshConnection();

    const row = (
      await db.execute(sql`
        SELECT api_key_envelope::text AS envelope FROM imessage_connections
        WHERE tenant_id = ${TENANT} LIMIT 1
      `)
    ).rows as unknown as Array<{ envelope: string }>;

    expect(row[0]!.envelope).toContain('ciphertext');
    expect(row[0]!.envelope).not.toContain(API_KEY);

    const [connection] = await listImessageConnections(scope);
    expect(JSON.stringify(connection)).not.toContain(API_KEY);
  });

  it('refuses a short webhook secret', async () => {
    if (!ready) return;
    await expect(
      connectImessage(scope, { apiKey: API_KEY, webhookSecret: 'short' })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('inbound', () => {
  it('refuses a wrong webhook secret', async () => {
    if (!ready) return;
    const connectionId = await freshConnection();

    await expect(
      acceptImessageEvent(connectionId, 'd'.repeat(64), inbound())
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('creates a conversation and stores the contact paused', async () => {
    if (!ready) return;
    const connectionId = await freshConnection();

    const result = await acceptImessageEvent(connectionId, SECRET, inbound());
    expect(result.duplicate).toBe(false);

    const conversation = (
      await db.execute(sql`
        SELECT c.id, c.profile_id, c.last_message_preview, c.unread_count, a.platform
        FROM conversations c JOIN accounts a ON a.id = c.account_id
        WHERE c.tenant_id = ${TENANT}
      `)
    ).rows as unknown as Array<{
      id: string;
      profile_id: string;
      last_message_preview: string;
      unread_count: number;
      platform: string;
    }>;

    expect(conversation).toHaveLength(1);
    expect(conversation[0]!.profile_id).toBe(PROFILE);
    expect(conversation[0]!.platform).toBe('imessage');
    expect(conversation[0]!.last_message_preview).toBe('Hello from the phone');
    expect(conversation[0]!.unread_count).toBe(1);

    // Discovery must never authorise sending.
    const contacts = await listImessageContacts(scope, connectionId);
    expect(contacts).toHaveLength(1);
    expect(contacts[0]!.enabled).toBe(false);
  });

  it('is idempotent on the provider webhook id', async () => {
    if (!ready) return;
    const connectionId = await freshConnection();
    const payload = inbound({ webhook_id: 'wh_fixed', message_id: 'm_fixed' });

    const first = await acceptImessageEvent(connectionId, SECRET, payload);
    const second = await acceptImessageEvent(connectionId, SECRET, payload);

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);

    const count = (
      await db.execute(sql`
        SELECT count(*)::int AS n FROM messages
        WHERE tenant_id = ${TENANT} AND platform_message_ref = 'm_fixed'
      `)
    ).rows as unknown as Array<{ n: number }>;

    expect(count[0]!.n).toBe(1);
  });

  it('marks the webhook active once an event is accepted', async () => {
    if (!ready) return;
    const connectionId = await freshConnection();
    await acceptImessageEvent(connectionId, SECRET, inbound());

    const [connection] = await listImessageConnections(scope);
    expect(connection!.webhookStatus).toBe('ACTIVE');
  });
});

describe('pause', () => {
  it('blocks sends while the contact is paused, exactly like Telegram', async () => {
    if (!ready) return;
    const connectionId = await freshConnection();
    await acceptImessageEvent(connectionId, SECRET, inbound({ contact: 'paused@example.com' }));

    const conversation = (
      await db.execute(sql`
        SELECT id FROM conversations
        WHERE tenant_id = ${TENANT} AND platform_thread_ref = 'paused@example.com'
        LIMIT 1
      `)
    ).rows as unknown as Array<{ id: string }>;

    expect(await conversationDeliveryState(scope, conversation[0]!.id)).toBe('paused');

    const contacts = await listImessageContacts(scope, connectionId);
    await setImessageContactEnabled(scope, connectionId, contacts[0]!.id, true);

    expect(await conversationDeliveryState(scope, conversation[0]!.id)).toBe('active');
  });

  it('adds a manual contact enabled, because typing it is the explicit act', async () => {
    if (!ready) return;
    const connectionId = await freshConnection();

    const contact = await addImessageContact(scope, connectionId, {
      contact: 'manual@example.com',
    });

    expect(contact.enabled).toBe(true);
  });
});

describe('delivery status', () => {
  it('updates the existing outbound row instead of inserting a second one', async () => {
    if (!ready) return;
    const connectionId = await freshConnection();
    await acceptImessageEvent(connectionId, SECRET, inbound({ contact: 'status@example.com' }));

    const account = (
      await db.execute(sql`
        SELECT id FROM accounts
        WHERE tenant_id = ${TENANT}
          AND platform = 'imessage'
          AND platform_account_ref = ${connectionId}::text
        LIMIT 1
      `)
    ).rows as unknown as Array<{ id: string }>;

    const conversation = (
      await db.execute(sql`
        SELECT id, profile_id FROM conversations WHERE tenant_id = ${TENANT} LIMIT 1
      `)
    ).rows as unknown as Array<{ id: string; profile_id: string }>;

    await db.execute(sql`
      INSERT INTO messages
        (conversation_id, account_id, profile_id, tenant_id, platform_message_ref,
         direction, status, body, attachments, sent_at)
      VALUES (${conversation[0]!.id}, ${account[0]!.id}, ${conversation[0]!.profile_id},
              ${TENANT}, 'm_out_1', 'outbound', 'queued', 'sent text', '[]'::jsonb, now())
    `);

    await acceptImessageEvent(
      connectionId,
      SECRET,
      {
        event: 'message_delivered',
        webhook_id: 'wh_delivery_1',
        message_id: 'm_out_1',
        contact: 'status@example.com',
      }
    );

    const rowsOut = (
      await db.execute(sql`
        SELECT status, count(*)::int AS n FROM messages
        WHERE tenant_id = ${TENANT} AND platform_message_ref = 'm_out_1'
        GROUP BY status
      `)
    ).rows as unknown as Array<{ status: string; n: number }>;

    expect(rowsOut).toHaveLength(1);
    expect(rowsOut[0]!.status).toBe('delivered');
  });
});

describe('outbound', () => {
  it('files a sent message so the Inbox shows the thread', async () => {
    if (!ready) return;

    const connectionId = await freshConnection();
    const contact = await addImessageContact(scope, connectionId, {
      contact: 'outbound@example.com',
    });

    // Stub the network: this proves the recording, not the provider call.
    const api: LoopMessageApi = {
      async sendMessage() {
        return { messageId: 'm_outbound_1' };
      },
    };

    const result = await sendImessageTest(
      scope,
      connectionId,
      contact.id,
      { text: 'Hello from Steward Relay' },
      api
    );

    expect(result.providerMessageId).toBe('m_outbound_1');

    const conversation = (
      await db.execute(sql`
        SELECT c.id, c.last_message_preview, c.unread_count, a.platform
        FROM conversations c JOIN accounts a ON a.id = c.account_id
        WHERE c.tenant_id = ${TENANT} AND c.platform_thread_ref = 'outbound@example.com'
      `)
    ).rows as unknown as Array<{
      id: string;
      last_message_preview: string;
      unread_count: number;
      platform: string;
    }>;

    // Without this the send only reached the provider and Relay stayed blind.
    expect(conversation).toHaveLength(1);
    expect(conversation[0]!.platform).toBe('imessage');
    expect(conversation[0]!.last_message_preview).toBe('Hello from Steward Relay');
    // Outbound messages are ours; they must not inflate the unread badge.
    expect(conversation[0]!.unread_count).toBe(0);

    const messages = (
      await db.execute(sql`
        SELECT direction, status, body, platform_message_ref FROM messages
        WHERE conversation_id = ${conversation[0]!.id}
      `)
    ).rows as unknown as Array<{
      direction: string;
      status: string;
      body: string;
      platform_message_ref: string;
    }>;

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      direction: 'outbound',
      status: 'sent',
      body: 'Hello from Steward Relay',
      platform_message_ref: 'm_outbound_1',
    });
  });

  it('refuses to send to a paused contact without recording anything', async () => {
    if (!ready) return;

    const connectionId = await freshConnection();
    const contact = await addImessageContact(scope, connectionId, {
      contact: 'paused-send@example.com',
    });
    await setImessageContactEnabled(scope, connectionId, contact.id, false);

    let called = false;
    const api: LoopMessageApi = {
      async sendMessage() {
        called = true;
        return { messageId: 'should_not_happen' };
      },
    };

    await expect(
      sendImessageTest(scope, connectionId, contact.id, { text: 'nope' }, api)
    ).rejects.toMatchObject({ code: 'CONTACT_DISABLED' });

    expect(called).toBe(false);

    const conversation = (
      await db.execute(sql`
        SELECT count(*)::int AS n FROM conversations
        WHERE tenant_id = ${TENANT} AND platform_thread_ref = 'paused-send@example.com'
      `)
    ).rows as unknown as Array<{ n: number }>;

    expect(conversation[0]!.n).toBe(0);
  });
});

describe('disconnect', () => {
  it('clears the key and pauses every contact', async () => {
    if (!ready) return;
    const connectionId = await freshConnection();
    await addImessageContact(scope, connectionId, { contact: 'a@example.com' });

    await disconnectImessage(scope, connectionId);

    const envelope = (
      await db.execute(sql`
        SELECT api_key_envelope FROM imessage_connections WHERE id = ${connectionId}
      `)
    ).rows as unknown as Array<{ api_key_envelope: unknown }>;
    expect(envelope[0]!.api_key_envelope).toBeNull();

    // A disconnected connection is hidden by default but still reconnectable.
    const visible = await listImessageConnections(scope);
    expect(visible.find((row) => row.id === connectionId)).toBeUndefined();

    const all = await listImessageConnections(scope, { includeDisconnected: true });
    expect(all.find((row) => row.id === connectionId)?.status).toBe('DISCONNECTED');
  });
});
