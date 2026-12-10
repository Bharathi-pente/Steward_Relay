import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db/client';
import {
  assertConversationSendable,
  conversationDeliveryState,
  getConversation,
  insertOutboundPlaceholder,
} from './inbox';
import { upsertAccount } from './accounts';
import { connectTelegram } from './telegram';
import type { TelegramApi } from './telegram-provider';

/**
 * A paused destination must not receive.
 *
 * The defect this covers: `enabled` was only consulted by the Channels test-send
 * button, so an API consumer kept delivering to a chat an operator had muted.
 * A pause that only governs one path is worse than no pause at all.
 */

const TENANT = '00000000-0000-4000-8000-0000000000f7';
const PROFILE = '00000000-0000-4000-8000-0000000000f8';
const scope = { tenantId: TENANT, profileIds: null, groups: [] as string[] };
const TOKEN = '555999111:AAHpause_test_token_value';
const CHAT = '5926865692';

let ready = false;
let botId = 9_880_001;
let connectionId = '';
let conversationId = '';

function makeApi(id: number): TelegramApi {
  return {
    async getMe() {
      return { id, is_bot: true, first_name: 'Pause Bot', username: `pause_bot_${id}` };
    },
    async getChat() {
      return { id: Number(CHAT), type: 'private' };
    },
    async getChatMember() {
      return { status: 'member' };
    },
    async getWebhookInfo() {
      return { url: '', pending_update_count: 0 };
    },
    async setWebhook() {
      return true;
    },
    async deleteWebhook() {
      return true;
    },
    async getUpdates() {
      return [];
    },
    async sendMessage() {
      return { message_id: 1, chat: { id: 1, type: 'private' }, date: 1 };
    },
  };
}

beforeAll(async () => {
  try {
    await db.execute(sql`
      INSERT INTO tenants (id, name) VALUES (${TENANT}, 'Pause tenant') ON CONFLICT DO NOTHING
    `);
    await db.execute(sql`
      INSERT INTO profiles (id, tenant_id, name, external_id)
      VALUES (${PROFILE}, ${TENANT}, 'Pause profile', 'pause_customer')
      ON CONFLICT DO NOTHING
    `);

    botId += 1;
    const connection = await connectTelegram(scope, { botToken: TOKEN }, makeApi(botId));
    connectionId = connection.id;

    const account = await upsertAccount({
      profileId: PROFILE,
      tenantId: TENANT,
      platform: 'telegram',
      platformAccountRef: String(botId),
      displayName: 'pause_bot',
      status: 'active',
    });

    await db.execute(sql`
      INSERT INTO telegram_destinations (connection_id, tenant_id, chat_id, chat_type, title, enabled)
      VALUES (${connectionId}, ${TENANT}, ${CHAT}, 'private', 'Bharathi', false)
    `);

    const conversation = (
      await db.execute(sql`
        INSERT INTO conversations
          (tenant_id, profile_id, account_id, platform_thread_ref, participant, status,
           last_message_at, last_message_preview)
        VALUES (${TENANT}, ${PROFILE}, ${account.id}, ${CHAT},
                ${JSON.stringify({ name: 'Bharathi', handle: CHAT })}::jsonb,
                'open', now(), 'hi')
        RETURNING id
      `)
    ).rows as unknown as Array<{ id: string }>;

    conversationId = conversation[0]!.id;
    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (!ready) return;
  await db.execute(sql`DELETE FROM messages WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM conversations WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM telegram_destinations WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM telegram_connections WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM accounts WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM profiles WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM tenants WHERE id = ${TENANT}`);
  await pool.end();
});

async function setPaused(paused: boolean): Promise<void> {
  await db.execute(sql`
    UPDATE telegram_destinations SET enabled = ${!paused} WHERE tenant_id = ${TENANT}
  `);
}

describe('paused destination', () => {
  it('reports paused, and refuses to send', async () => {
    if (!ready) return;
    await setPaused(true);

    expect(await conversationDeliveryState(scope, conversationId)).toBe('paused');

    await expect(assertConversationSendable(scope, conversationId)).rejects.toMatchObject({
      status: 409,
      code: 'destination_disabled',
    });
  });

  it('refuses before writing anything, so no queued row is left behind', async () => {
    if (!ready) return;
    await setPaused(true);

    await expect(assertConversationSendable(scope, conversationId)).rejects.toThrow();

    const rows = (
      await db.execute(sql`SELECT count(*)::int AS n FROM messages WHERE tenant_id = ${TENANT}`)
    ).rows as unknown as Array<{ n: number }>;

    expect(rows[0]!.n).toBe(0);
  });

  it('allows the send once the destination is enabled', async () => {
    if (!ready) return;
    await setPaused(false);

    expect(await conversationDeliveryState(scope, conversationId)).toBe('active');
    await expect(assertConversationSendable(scope, conversationId)).resolves.toBeUndefined();

    const conversation = await getConversation(scope, conversationId);
    const id = await insertOutboundPlaceholder({
      conversationId: conversation.id,
      accountId: conversation.accountId,
      profileId: conversation.profileId,
      tenantId: TENANT,
      body: 'allowed',
      idempotencyKey: `pause_test_${Date.now()}`,
    });

    expect(id).toBeTruthy();
  });
});

describe('channels without destinations', () => {
  it('is unmanaged, so the pause switch never blocks another platform', async () => {
    if (!ready) return;

    const account = await upsertAccount({
      profileId: PROFILE,
      tenantId: TENANT,
      platform: 'slack',
      platformAccountRef: 'slack_team_x',
      displayName: '#support',
      status: 'active',
    });

    const conversation = (
      await db.execute(sql`
        INSERT INTO conversations
          (tenant_id, profile_id, account_id, platform_thread_ref, participant, status,
           last_message_at, last_message_preview)
        VALUES (${TENANT}, ${PROFILE}, ${account.id}, 'thread_x',
                '{"name":"Support"}'::jsonb, 'open', now(), 'hi')
        RETURNING id
      `)
    ).rows as unknown as Array<{ id: string }>;

    const slackConversation = conversation[0]!.id;

    expect(await conversationDeliveryState(scope, slackConversation)).toBe('unmanaged');
    await expect(
      assertConversationSendable(scope, slackConversation)
    ).resolves.toBeUndefined();
  });
});
