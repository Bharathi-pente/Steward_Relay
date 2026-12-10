import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db/client';
import {
  connectTelegram,
  disconnectTelegram,
  listTelegramConnections,
  reconnectTelegram,
} from './telegram';
import type { TelegramApi } from './telegram-provider';

/**
 * Disconnect and reconnect.
 *
 * The bug this covers: a disconnected connection was excluded from the list, so
 * the UI could not offer reconnect — while connecting the same bot again failed
 * with "already registered" because the bot id stays reserved. The user was
 * left with an error and no way forward.
 */

const TENANT = '00000000-0000-4000-8000-0000000000d5';
const scope = { tenantId: TENANT, profileIds: null, groups: [] as string[] };
const TOKEN = '555000222:AAHreconnect_token_for_tests';

let ready = false;
let botId = 9_770_001;

function makeApi(id: number, overrides: Partial<TelegramApi> = {}): TelegramApi {
  return {
    async getMe() {
      return { id, is_bot: true, first_name: 'Reconnect Bot', username: `reconnect_bot_${id}` };
    },
    async getChat(_t, chatId) {
      return { id: Number(chatId), type: 'private' };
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
    ...overrides,
  };
}

function nextBotId(): number {
  botId += 1;
  return botId;
}

beforeAll(async () => {
  try {
    await db.execute(sql`
      INSERT INTO tenants (id, name) VALUES (${TENANT}, 'Reconnect tenant')
      ON CONFLICT (id) DO NOTHING
    `);
    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (!ready) return;
  await db.execute(sql`DELETE FROM telegram_destinations WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM telegram_connections WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM tenants WHERE id = ${TENANT}`);
  await pool.end();
});

describe('disconnect and reconnect', () => {
  it('hides a disconnected connection by default but lists it on request', async () => {
    if (!ready) return;

    const id = nextBotId();
    const api = makeApi(id);
    const connection = await connectTelegram(scope, { botToken: TOKEN }, api);

    await disconnectTelegram(scope, connection.id, { removeWebhook: false });

    const visible = await listTelegramConnections(scope);
    expect(visible.find((row) => row.id === connection.id)).toBeUndefined();

    // The UI must be able to see it, or reconnect can never be offered.
    const all = await listTelegramConnections(scope, { includeDisconnected: true });
    const found = all.find((row) => row.id === connection.id);
    expect(found).toBeDefined();
    expect(found!.status).toBe('DISCONNECTED');
  });

  it('refuses to connect the same bot twice while the id is reserved', async () => {
    if (!ready) return;

    const id = nextBotId();
    const api = makeApi(id);
    await connectTelegram(scope, { botToken: TOKEN }, api);
    await disconnectTelegram(
      scope,
      (await listTelegramConnections(scope, { includeDisconnected: true }))[0]!.id,
      { removeWebhook: false }
    );

    await expect(connectTelegram(scope, { botToken: TOKEN }, api)).rejects.toMatchObject({
      code: 'BOT_ALREADY_REGISTERED',
    });
  });

  it('restores a disconnected connection with a token for the same bot', async () => {
    if (!ready) return;

    const id = nextBotId();
    const api = makeApi(id);
    const connection = await connectTelegram(scope, { botToken: TOKEN }, api);
    await disconnectTelegram(scope, connection.id, { removeWebhook: false });

    const restored = await reconnectTelegram(scope, connection.id, TOKEN, api);

    expect(restored.id).toBe(connection.id);
    expect(restored.status).toBe('CONNECTED');
    expect(restored.lastValidatedAt).not.toBeNull();

    // It must be visible again without the opt-in flag.
    const visible = await listTelegramConnections(scope);
    expect(visible.find((row) => row.id === connection.id)).toBeDefined();
  });

  it('refuses a token for a different bot', async () => {
    if (!ready) return;

    const id = nextBotId();
    const api = makeApi(id);
    const connection = await connectTelegram(scope, { botToken: TOKEN }, api);
    await disconnectTelegram(scope, connection.id, { removeWebhook: false });

    // A different bot is a new connection, not a rotation.
    await expect(
      reconnectTelegram(scope, connection.id, TOKEN, makeApi(nextBotId()))
    ).rejects.toMatchObject({ code: 'BOT_MISMATCH' });
  });
});
