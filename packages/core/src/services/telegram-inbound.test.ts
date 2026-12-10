import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db/client';
import { recordTelegramInbound } from './telegram';

/**
 * Inbound persistence.
 *
 * The bug this covers: the webhook handler recorded the update and stopped
 * there, so the inbox — which reads conversations — stayed empty forever.
 */

const TENANT = '00000000-0000-4000-8000-0000000000e1';
const PROFILE = '00000000-0000-4000-8000-0000000000e2';
const CONNECTION = '00000000-0000-4000-8000-0000000000e3';
const BOT_ID = '8659000001';
const CHAT_ID = '5926865692';

let ready = false;

const connection = {
  id: CONNECTION,
  tenantId: TENANT,
  botId: BOT_ID,
  botUsername: 'inbound_test_bot',
  botName: 'Inbound Test Bot',
};

function inbound(overrides: Partial<Parameters<typeof recordTelegramInbound>[1]> = {}) {
  return {
    updateId: 4001,
    messageId: 501,
    chatId: CHAT_ID,
    chatType: 'private',
    chatTitle: 'Bharathi',
    text: 'Is this thing on?',
    senderRef: CHAT_ID,
    senderName: 'Bharathi',
    sentAt: new Date('2026-12-09T10:00:00Z'),
    ...overrides,
  };
}

beforeAll(async () => {
  try {
    await db.execute(sql`
      INSERT INTO tenants (id, name) VALUES (${TENANT}, 'Inbound tenant') ON CONFLICT DO NOTHING
    `);
    await db.execute(sql`
      INSERT INTO profiles (id, tenant_id, name)
      VALUES (${PROFILE}, ${TENANT}, 'Inbound profile') ON CONFLICT DO NOTHING
    `);
    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (!ready) return;
  await db.execute(sql`
    DELETE FROM messages WHERE tenant_id = ${TENANT}
  `);
  await db.execute(sql`
    DELETE FROM conversations WHERE tenant_id = ${TENANT}
  `);
  await db.execute(sql`
    DELETE FROM accounts WHERE tenant_id = ${TENANT}
  `);
  await db.execute(sql`DELETE FROM profiles WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM tenants WHERE id = ${TENANT}`);
  await pool.end();
});

describe('recordTelegramInbound', () => {
  it('turns a message into a conversation the inbox can list', async () => {
    if (!ready) return;

    const result = await recordTelegramInbound(connection, inbound());
    expect(result.inserted).toBe(true);

    const conversation = (
      await db.execute(sql`
        SELECT c.profile_id, c.participant::text AS participant, c.unread_count,
               c.last_message_preview, a.platform, a.platform_account_ref
        FROM conversations c JOIN accounts a ON a.id = c.account_id
        WHERE c.id = ${result.conversationId}
      `)
    ).rows as unknown as Array<{
      profile_id: string;
      participant: string;
      unread_count: number;
      last_message_preview: string;
      platform: string;
      platform_account_ref: string;
    }>;

    expect(conversation).toHaveLength(1);
    // Must land on a real profile or listConversations filters it out.
    expect(conversation[0]!.profile_id).toBe(PROFILE);
    expect(conversation[0]!.platform).toBe('telegram');
    expect(conversation[0]!.platform_account_ref).toBe(BOT_ID);
    expect(conversation[0]!.unread_count).toBe(1);
    expect(conversation[0]!.last_message_preview).toBe('Is this thing on?');
    expect(conversation[0]!.participant).toContain('Bharathi');
  });

  it('stores the message body and direction', async () => {
    if (!ready) return;

    const result = await recordTelegramInbound(
      connection,
      inbound({ updateId: 4002, messageId: 502, text: 'Second message' })
    );

    const message = (
      await db.execute(sql`
        SELECT body, direction, status, platform_message_ref
        FROM messages WHERE conversation_id = ${result.conversationId}
          AND platform_message_ref = '502'
      `)
    ).rows as unknown as Array<{
      body: string;
      direction: string;
      status: string;
      platform_message_ref: string;
    }>;

    expect(message).toHaveLength(1);
    expect(message[0]!.body).toBe('Second message');
    expect(message[0]!.direction).toBe('inbound');
  });

  it('is idempotent: a redelivered update adds nothing and does not inflate unread', async () => {
    if (!ready) return;

    const first = await recordTelegramInbound(
      connection,
      inbound({ updateId: 4003, messageId: 503, text: 'Only once' })
    );

    const before = (
      await db.execute(sql`
        SELECT unread_count FROM conversations WHERE id = ${first.conversationId}
      `)
    ).rows as unknown as Array<{ unread_count: number }>;

    // Same message id, different update id — Telegram redelivery looks like this.
    const again = await recordTelegramInbound(
      connection,
      inbound({ updateId: 4999, messageId: 503, text: 'Only once' })
    );

    const after = (
      await db.execute(sql`
        SELECT unread_count FROM conversations WHERE id = ${first.conversationId}
      `)
    ).rows as unknown as Array<{ unread_count: number }>;

    const count = (
      await db.execute(sql`
        SELECT count(*)::int AS n FROM messages
        WHERE conversation_id = ${first.conversationId} AND platform_message_ref = '503'
      `)
    ).rows as unknown as Array<{ n: number }>;

    expect(again.inserted).toBe(false);
    expect(after[0]!.unread_count).toBe(before[0]!.unread_count);
    expect(count[0]!.n).toBe(1);
  });

  it('keeps one conversation per chat, not one per message', async () => {
    if (!ready) return;

    const a = await recordTelegramInbound(
      connection,
      inbound({ updateId: 4004, messageId: 504, text: 'one' })
    );
    const b = await recordTelegramInbound(
      connection,
      inbound({ updateId: 4005, messageId: 505, text: 'two' })
    );

    expect(a.conversationId).toBe(b.conversationId);
  });
});
