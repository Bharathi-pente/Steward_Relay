import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db/client';
import { connectTelegram, listTelegramConnections, TelegramError } from './telegram';
import { discoverChats, resetDiscoveryCode } from './telegram-discovery';
import type { TelegramApi, TelegramUpdate } from './telegram-provider';

/**
 * On-screen discovery.
 *
 * The stub returns a scripted queue of updates so we can prove the cursor, the
 * code match and the bot-self filter without a real bot.
 */

const TENANT = '00000000-0000-4000-8000-0000000000d1';
const OTHER = '00000000-0000-4000-8000-0000000000d2';
const scope = { tenantId: TENANT, profileIds: null, groups: [] as string[] };
const TOKEN = '123456789:AAHdiscoverytoken';

let ready = false;
let botId = 7_000_001;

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
      return { id, is_bot: true, first_name: 'Discovery Bot', username: `disc_bot_${id}` };
    },
    async getChat(_t, chatId) {
      return { id: Number(chatId), type: 'private', first_name: 'Chat' };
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
    async getUpdates(_t, offset) {
      stub.offsetsSeen.push(offset);
      // Mimic Telegram: an offset means "give me updates at or after this id".
      const from = offset ?? 0;
      const out = stub.queue.filter((u) => u.update_id >= from);
      stub.queue = [];
      return out;
    },
    async sendMessage() {
      return { message_id: 1, chat: { id: 1, type: 'private' }, date: 1 };
    },
  };

  return stub;
}

function messageUpdate(updateId: number, chatId: number, text: string): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      chat: { id: chatId, type: 'private', first_name: 'Tester' },
      text,
    },
  };
}

beforeAll(async () => {
  try {
    for (const id of [TENANT, OTHER]) {
      await db.execute(sql`
        INSERT INTO tenants (id, name) VALUES (${id}, 'Discover tenant') ON CONFLICT DO NOTHING
      `);
    }
    ready = true;
  } catch {
    ready = false;
  }
});

afterAll(async () => {
  if (!ready) return;
  await db.execute(sql`DELETE FROM telegram_message_attempts WHERE tenant_id IN (${TENANT}, ${OTHER})`);
  await db.execute(sql`DELETE FROM telegram_updates WHERE tenant_id IN (${TENANT}, ${OTHER})`);
  await db.execute(sql`DELETE FROM telegram_destinations WHERE tenant_id IN (${TENANT}, ${OTHER})`);
  await db.execute(sql`DELETE FROM telegram_connections WHERE tenant_id IN (${TENANT}, ${OTHER})`);
  await pool.end();
});

async function freshConnection(): Promise<{ connectionId: string; botId: string }> {
  const api = makeStub();
  const me = await api.getMe(TOKEN);
  const connection = await connectTelegram(scope, { botToken: TOKEN }, api);
  return { connectionId: connection.id, botId: String(me.id) };
}

describe('code issuance', () => {
  it('issues a short code on the first poll and keeps it stable', async () => {
    if (!ready) return;
    const { connectionId } = await freshConnection();
    const api = makeStub();

    const first = await discoverChats(scope, connectionId, api);
    expect(first.mode).toBe('polling');
    expect(first.code).toMatch(/^RLY-[A-Z0-9]{3}-[A-Z0-9]{3}$/);
    expect(first.connected).toBe(false);

    // Polling again must not rotate the code the user is about to type.
    const second = await discoverChats(scope, connectionId, api);
    expect(second.code).toBe(first.code);
  });

  it('issues a fresh code on demand', async () => {
    if (!ready) return;
    const { connectionId } = await freshConnection();
    const before = await discoverChats(scope, connectionId, makeStub());
    const reset = await resetDiscoveryCode(scope, connectionId);

    expect(reset.code).not.toBe(before.code);
  });

  it('hides another tenant\'s connection behind a 404', async () => {
    if (!ready) return;
    const { connectionId } = await freshConnection();
    const other = { tenantId: OTHER, profileIds: null, groups: [] as string[] };

    await expect(discoverChats(other, connectionId, makeStub())).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('code matching', () => {
  it('connects a chat that sends the code, and clears the code', async () => {
    if (!ready) return;
    const { connectionId } = await freshConnection();

    const initial = await discoverChats(scope, connectionId, makeStub());
    const code = initial.code!;

    // The user sends it exactly as shown.
    const api = makeStub([messageUpdate(9001, 555000111, code)]);
    const after = await discoverChats(scope, connectionId, api);

    const chat = after.chats.find((c) => c.chatId === '555000111');
    expect(chat).toBeDefined();
    expect(chat!.enabled).toBe(true);
    expect(chat!.verified).toBe(true);
    expect(after.connected).toBe(true);
    // Single use: the code is gone.
    expect(after.code).toBeNull();
  });

  it('accepts the code typed loosely (lower case, spaces)', async () => {
    if (!ready) return;
    const { connectionId } = await freshConnection();
    const initial = await discoverChats(scope, connectionId, makeStub());
    const code = initial.code!;

    const loose = code.toLowerCase().replace(/-/g, ' ');
    const after = await discoverChats(
      scope,
      connectionId,
      makeStub([messageUpdate(9101, 555000222, `hey ${loose} thanks`)]
      )
    );

    expect(after.chats.find((c) => c.chatId === '555000222')?.enabled).toBe(true);
  });

  it('records a chat that sends the wrong code, but leaves it disabled', async () => {
    if (!ready) return;
    const { connectionId } = await freshConnection();
    const initial = await discoverChats(scope, connectionId, makeStub());

    const after = await discoverChats(
      scope,
      connectionId,
      makeStub([messageUpdate(9201, 555000333, 'just saying hi')])
    );

    const chat = after.chats.find((c) => c.chatId === '555000333');
    expect(chat).toBeDefined();
    expect(chat!.enabled).toBe(false);
    expect(after.connected).toBe(false);
    // The code must survive a wrong message.
    expect(after.code).toBe(initial.code);
  });

  it('never records the bot itself as a destination', async () => {
    if (!ready) return;
    const { connectionId, botId: ownId } = await freshConnection();
    const initial = await discoverChats(scope, connectionId, makeStub());

    const after = await discoverChats(
      scope,
      connectionId,
      makeStub([messageUpdate(9301, Number(ownId), initial.code!)])
    );

    expect(after.chats.find((c) => c.chatId === ownId)).toBeUndefined();
  });

  it('never stores message text', async () => {
    if (!ready) return;
    const { connectionId } = await freshConnection();
    const initial = await discoverChats(scope, connectionId, makeStub());

    await discoverChats(
      scope,
      connectionId,
      makeStub([messageUpdate(9401, 555000444, `secret words ${initial.code}`)]
      )
    );

    const rowsInDb = await db.execute(sql`
      SELECT coalesce(payload::text, '') AS p FROM telegram_updates
      WHERE tenant_id = ${TENANT}
    `);
    const text = (rowsInDb as unknown as { rows: Array<{ p: string }> }).rows
      .map((r) => r.p)
      .join(' ');
    expect(text).not.toContain('secret words');
  });
});

describe('cursor', () => {
  it('advances the offset so the same update is not replayed', async () => {
    if (!ready) return;
    const { connectionId } = await freshConnection();
    await discoverChats(scope, connectionId, makeStub());

    // A message that does NOT match, so the connection stays open and polling
    // continues — a match would end discovery and stop getUpdates.
    await discoverChats(
      scope,
      connectionId,
      makeStub([messageUpdate(9501, 555000555, 'just saying hi')])
    );

    // The next poll must start at 9502 or later, not replay 9501.
    const pollAgain = makeStub();
    await discoverChats(scope, connectionId, pollAgain);
    expect(pollAgain.offsetsSeen[0]).toBeGreaterThanOrEqual(9502);
  });

  it('stops issuing codes once a chat is connected', async () => {
    if (!ready) return;
    const { connectionId } = await freshConnection();
    const initial = await discoverChats(scope, connectionId, makeStub());

    await discoverChats(
      scope,
      connectionId,
      makeStub([messageUpdate(9601, 555000666, initial.code!)])
    );

    const after = await discoverChats(scope, connectionId, makeStub());
    expect(after.connected).toBe(true);
    expect(after.code).toBeNull();
  });
});

describe('webhook mode', () => {
  it('reports push mode when a webhook is active and never polls', async () => {
    if (!ready) return;
    const { connectionId } = await freshConnection();

    await db.execute(sql`
      UPDATE telegram_connections SET webhook_status = 'ACTIVE' WHERE id = ${connectionId}
    `);

    const api = makeStub();
    const state = await discoverChats(scope, connectionId, api);

    expect(state.mode).toBe('webhook');
    expect(state.code).toBeNull();
    expect(api.offsetsSeen).toHaveLength(0);
  });
});
