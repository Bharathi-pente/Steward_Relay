import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db/client';
import { connectTelegram, drainTelegramUpdates } from './telegram';
import { readCredential } from './accounts';
import type { TelegramApi, TelegramUpdate } from './telegram-provider';

/**
 * The pull transport.
 *
 * A webhook needs a public HTTPS URL; in development there is none. This proves
 * the other half of the same API: reading getUpdates and filing the message
 * where the inbox will find it.
 */

const TENANT = '00000000-0000-4000-8000-0000000000f1';
const PROFILE = '00000000-0000-4000-8000-0000000000f2';
const scope = { tenantId: TENANT, profileIds: null, groups: [] as string[] };
const TOKEN = '777000111:AAHdraintoken';

let ready = false;
let botId = 9_400_001;

interface Stub extends TelegramApi {
  queue: TelegramUpdate[];
  offsetsSeen: Array<number | undefined>;
}

function makeStub(updates: TelegramUpdate[] = []): Stub {
  botId += 1;
  const id = botId;

  const stub: Stub = {
    queue: [...updates],
    offsetsSeen: [],
    async getMe() {
      return { id, is_bot: true, first_name: 'Drain Bot', username: `drain_bot_${id}` };
    },
    async getChat() {
      return { id: 1, type: 'private', first_name: 'Chat' };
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
    async getUpdates(_token, offset) {
      stub.offsetsSeen.push(offset);
      const from = offset ?? 0;
      const out = stub.queue.filter((update) => update.update_id >= from);
      stub.queue = [];
      return out;
    },
    async sendMessage() {
      return { message_id: 1, chat: { id: 1, type: 'private' }, date: 1 };
    },
  };

  return stub;
}

beforeAll(async () => {
  try {
    await db.execute(sql`
      INSERT INTO tenants (id, name) VALUES (${TENANT}, 'Drain tenant') ON CONFLICT DO NOTHING
    `);
    await db.execute(sql`
      INSERT INTO profiles (id, tenant_id, name)
      VALUES (${PROFILE}, ${TENANT}, 'Drain profile') ON CONFLICT DO NOTHING
    `);
    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (!ready) return;
  await db.execute(sql`DELETE FROM messages WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM conversations WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM accounts WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM telegram_destinations WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM telegram_updates WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM telegram_connections WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM profiles WHERE tenant_id = ${TENANT}`);
  await db.execute(sql`DELETE FROM tenants WHERE id = ${TENANT}`);
  await pool.end();
});

async function connected(): Promise<string> {
  const api = makeStub();
  const connection = await connectTelegram(scope, { botToken: TOKEN }, api);
  return connection.id;
}

describe('drainTelegramUpdates', () => {
  it('files an inbound message so the inbox has something to list', async () => {
    if (!ready) return;

    const connectionId = await connected();

    const api = makeStub([
      {
        update_id: 7001,
        message: {
          message_id: 311,
          date: 1_800_000_000,
          text: 'hello from the phone',
          chat: { id: 555000777, type: 'private', first_name: 'Bharathi' },
        },
      },
    ]);

    const result = await drainTelegramUpdates(connectionId, api);
    expect(result.processed).toBe(1);

    const conversation = (
      await db.execute(sql`
        SELECT c.id, c.last_message_preview, c.unread_count, c.profile_id
        FROM conversations c
        WHERE c.tenant_id = ${TENANT}
      `)
    ).rows as unknown as Array<{
      id: string;
      last_message_preview: string;
      unread_count: number;
      profile_id: string;
    }>;

    expect(conversation).toHaveLength(1);
    expect(conversation[0]!.profile_id).toBe(PROFILE);
    expect(conversation[0]!.last_message_preview).toBe('hello from the phone');
    expect(conversation[0]!.unread_count).toBe(1);

    const message = (
      await db.execute(sql`
        SELECT body, direction FROM messages
        WHERE conversation_id = ${conversation[0]!.id}
      `)
    ).rows as unknown as Array<{ body: string; direction: string }>;

    expect(message).toHaveLength(1);
    expect(message[0]!.body).toBe('hello from the phone');
    expect(message[0]!.direction).toBe('inbound');
  });

  it('advances the cursor so the next drain does not replay it', async () => {
    if (!ready) return;

    const connectionId = await connected();

    await drainTelegramUpdates(
      connectionId,
      makeStub([
        {
          update_id: 7101,
          message: {
            message_id: 401,
            date: 1_800_000_100,
            text: 'first',
            chat: { id: 555000888, type: 'private' },
          },
        },
      ])
    );

    const second = makeStub();
    await drainTelegramUpdates(connectionId, second);

    expect(second.offsetsSeen[0]).toBeGreaterThanOrEqual(7102);
  });

  it('never files the bot itself', async () => {
    if (!ready) return;

    const connectionId = await connected();

    // The bot's own id is not a chat we can send to, and Telegram refuses it.
    const own = (
      await db.execute(sql`
        SELECT bot_id FROM telegram_connections WHERE id = ${connectionId}
      `)
    ).rows as unknown as Array<{ bot_id: string }>;

    const api = makeStub([
      {
        update_id: 7201,
        message: {
          message_id: 501,
          date: 1_800_000_200,
          text: 'talking to myself',
          chat: { id: Number(own[0]!.bot_id), type: 'private' },
        },
      },
    ]);

    await drainTelegramUpdates(connectionId, api);

    const conversations = (
      await db.execute(sql`
        SELECT count(*)::int AS n FROM conversations WHERE tenant_id = ${TENANT}
      `)
    ).rows as unknown as Array<{ n: number }>;

    expect(conversations[0]!.n).toBe(0);
  });

  it('does nothing when a webhook owns the connection', async () => {
    if (!ready) return;

    const connectionId = await connected();
    await db.execute(sql`
      UPDATE telegram_connections SET webhook_status = 'ACTIVE' WHERE id = ${connectionId}
    `);

    const api = makeStub([
      {
        update_id: 7301,
        message: {
          message_id: 601,
          date: 1_800_000_300,
          text: 'should not be read',
          chat: { id: 555000999, type: 'private' },
        },
      },
    ]);

    const result = await drainTelegramUpdates(connectionId, api);

    expect(result.processed).toBe(0);
    expect(api.offsetsSeen).toHaveLength(0);
  });
});

describe('credential resolution', () => {
  it('resolves a bot account credential from the connection, not a credentials row', async () => {
    if (!ready) return;

    const connectionId = await connected();

    // A bot account is provisioned by the inbound path, so it has no
    // `credentials` row — the reply path must still find its token.
    await drainTelegramUpdates(
      connectionId,
      makeStub([
        {
          update_id: 7401,
          message: {
            message_id: 701,
            date: 1_800_000_400,
            text: 'provision me',
            chat: { id: 555000123, type: 'private' },
          },
        },
      ])
    );

    const account = (
      await db.execute(sql`
        SELECT a.id, a.platform_account_ref, t.bot_id
        FROM accounts a
        JOIN telegram_connections t ON t.bot_id = a.platform_account_ref
        WHERE a.tenant_id = ${TENANT} AND a.platform = 'telegram'
        LIMIT 1
      `)
    ).rows as unknown as Array<{ id: string; platform_account_ref: string; bot_id: string }>;

    expect(account).toHaveLength(1);

    const credential = await readCredential(account[0]!.id);
    expect(credential.token).toBe(TOKEN);
    expect(credential.accountRef).toBe(account[0]!.bot_id);
  });
});
