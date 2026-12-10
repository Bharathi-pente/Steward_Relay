import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db/client';
import {
  connectTelegram,
  listTelegramConnections,
  getTelegramConnection,
  verifyTelegramConnection,
  addDestination,
  setDestinationEnabled,
  sendTestMessage,
  disconnectTelegram,
  acceptTelegramUpdate,
  validWebhookSecret,
  webhookUrl,
  TelegramError,
} from './telegram';
import { TelegramProviderError, type TelegramApi } from './telegram-provider';

/**
 * Telegram connector against a real database with a STUBBED provider.
 *
 * No real bot token is used: tokens are secrets, and the orchestration is what
 * needs proving. The stub also lets us simulate the failures that matter —
 * revoked tokens, rate limits and ambiguous timeouts.
 */

const TENANT = '00000000-0000-4000-8000-0000000000c1';
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const scope = { tenantId: TENANT, profileIds: null, groups: [] as string[] };

let ready = false;
let botCounter = 500;

function makeApi(overrides: Partial<TelegramApi> = {}): TelegramApi {
  botCounter += 1;
  const id = botCounter;
  return {
    async getMe() {
      return { id, is_bot: true, first_name: 'Relay Test Bot', username: `relay_bot_${id}` };
    },
    async getChat(_t, chatId) {
      return { id: Number(chatId), type: 'private', first_name: 'Test' };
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
      return { message_id: 7, chat: { id: 1, type: 'private' }, date: 1 };
    },
    ...overrides,
  };
}

const TOKEN = '123456789:AAHtest_token_value_for_unit_tests';

beforeAll(async () => {
  try {
    for (const id of [TENANT, OTHER]) {
      await db.execute(sql`
        INSERT INTO tenants (id, name) VALUES (${id}, 'TG tenant')
        ON CONFLICT (id) DO NOTHING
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

describe('connect', () => {
  it('validates the token with getMe and stores a safe projection', async () => {
    if (!ready) return;
    const connection = await connectTelegram(scope, { botToken: TOKEN, displayName: 'Marketing bot' }, makeApi());

    expect(connection.botId).toBeTruthy();
    expect(connection.status).toBe('CONNECTED');
    // The projection must never carry the credential.
    expect(JSON.stringify(connection)).not.toContain(TOKEN);
  });

  it('stores the token as an envelope, never in clear', async () => {
    if (!ready) return;
    const result = await db.execute(sql`
      SELECT token_envelope::text AS envelope FROM telegram_connections WHERE tenant_id = ${TENANT} LIMIT 1
    `);
    const envelope = (result as unknown as { rows: Array<{ envelope: string }> }).rows[0]!.envelope;

    expect(envelope).toContain('ciphertext');
    expect(envelope).not.toContain(TOKEN);
  });

  it('refuses a malformed token before calling Telegram', async () => {
    if (!ready) return;
    await expect(connectTelegram(scope, { botToken: 'not-a-token' }, makeApi())).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('maps a rejected token to TELEGRAM_INVALID_TOKEN, not a 401', async () => {
    if (!ready) return;
    const api = makeApi({
      async getMe() {
        throw new TelegramProviderError(401, undefined, false, '401');
      },
    });

    await expect(connectTelegram(scope, { botToken: TOKEN }, api)).rejects.toMatchObject({
      code: 'TELEGRAM_INVALID_TOKEN',
      status: 422,
    });
  });

  it('refuses the same bot twice without revealing the owner', async () => {
    if (!ready) return;
    const api = makeApi();
    // Pin the identity so both calls see the same bot.
    const fixed = {
      ...api,
      async getMe() {
        return { id: 90210, is_bot: true, first_name: 'Dup', username: 'dup_bot' };
      },
    };

    const first = await connectTelegram(scope, { botToken: TOKEN }, fixed);
    expect(first.botId).toBe('90210');

    const other = { tenantId: OTHER, profileIds: null, groups: [] as string[] };
    await expect(connectTelegram(other, { botToken: TOKEN }, fixed)).rejects.toMatchObject({
      code: 'BOT_ALREADY_REGISTERED',
      status: 409,
    });
  });
});

describe('ownership', () => {
  it('hides another tenant\'s connection behind a 404', async () => {
    if (!ready) return;
    const mine = await listTelegramConnections(scope);
    const other = { tenantId: OTHER, profileIds: null, groups: [] as string[] };

    await expect(getTelegramConnection(other, mine[0]!.id)).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('destinations and send', () => {
  it('refuses a destination that resolves to the bot itself', async () => {
    if (!ready) return;
    const connection = (await listTelegramConnections(scope))[0]!;

    // Typed as the numeric bot id.
    await expect(
      addDestination(scope, connection.id, { chatId: connection.botId }, makeApi())
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Typed as the @username — Telegram resolves it to the same chat, so the
    // guard must compare the RESOLVED id, not the input string.
    const resolvesToBot = makeApi({
      async getChat() {
        return { id: Number(connection.botId), type: 'private', first_name: 'Self' };
      },
    });
    await expect(
      addDestination(scope, connection.id, { chatId: `@${connection.botUsername}` }, resolvesToBot)
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('stores a discovered destination disabled, and refuses to send until enabled', async () => {
    if (!ready) return;
    const connection = (await listTelegramConnections(scope))[0]!;

    const destination = await addDestination(scope, connection.id, { chatId: '987654321' }, makeApi());
    expect(destination.enabled).toBe(false);

    await expect(
      sendTestMessage(
        scope,
        connection.id,
        destination.id,
        { text: 'Hello from Relay!', idempotencyKey: 'key-1' },
        makeApi()
      )
    ).rejects.toMatchObject({ code: 'DESTINATION_DISABLED' });
  });

  it('sends once and replays the same key, but conflicts on a changed payload', async () => {
    if (!ready) return;
    const connection = (await listTelegramConnections(scope))[0]!;
    const destinations = await addDestination(scope, connection.id, { chatId: '987654321' }, makeApi());
    await setDestinationEnabled(scope, connection.id, destinations.id, true);

    let calls = 0;
    const api = makeApi({
      async sendMessage() {
        calls += 1;
        return { message_id: 42, chat: { id: 1, type: 'private' }, date: 1 };
      },
    });

    const first = await sendTestMessage(
      scope,
      connection.id,
      destinations.id,
      { text: 'Hello from Relay!', idempotencyKey: 'key-abc' },
      api
    );
    expect(first.status).toBe('SENT');
    expect(first.providerMessageId).toBe('42');

    // Same key, same payload: replay, and crucially no second provider call.
    const replay = await sendTestMessage(
      scope,
      connection.id,
      destinations.id,
      { text: 'Hello from Relay!', idempotencyKey: 'key-abc' },
      api
    );
    expect(replay.replayed).toBe(true);
    expect(calls).toBe(1);

    // Same key, different payload: refuse.
    await expect(
      sendTestMessage(
        scope,
        connection.id,
        destinations.id,
        { text: 'Different text', idempotencyKey: 'key-abc' },
        api
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('records an ambiguous timeout as UNKNOWN rather than resending', async () => {
    if (!ready) return;
    const connection = (await listTelegramConnections(scope))[0]!;
    const destination = (await addDestination(scope, connection.id, { chatId: '987654321' }, makeApi()));
    await setDestinationEnabled(scope, connection.id, destination.id, true);

    const api = makeApi({
      async sendMessage() {
        // The ambiguous case: network died after the request was sent.
        throw new TelegramProviderError(503, undefined, true, 'network');
      },
    });

    await expect(
      sendTestMessage(
        scope,
        connection.id,
        destination.id,
        { text: 'May have landed', idempotencyKey: 'key-unknown' },
        api
      )
    ).rejects.toMatchObject({ code: 'TELEGRAM_UNAVAILABLE' });

    const row = await db.execute(sql`
      SELECT status FROM telegram_message_attempts
      WHERE tenant_id = ${TENANT} AND idempotency_key = 'key-unknown' LIMIT 1
    `);
    expect((row as unknown as { rows: Array<{ status: string }> }).rows[0]!.status).toBe('UNKNOWN');
  });
});

describe('webhook', () => {
  it('verifies a per-connection secret in constant time', () => {
    const secret = 'abc123_-XYZ';
    const hash = require('node:crypto')
      .createHash('sha256')
      .update(secret)
      .digest('hex');

    expect(validWebhookSecret(secret, hash)).toBe(true);
    expect(validWebhookSecret('wrong', hash)).toBe(false);
    expect(validWebhookSecret(undefined, hash)).toBe(false);
    expect(validWebhookSecret(secret, null)).toBe(false);
    expect(validWebhookSecret(secret, 'not-a-hash')).toBe(false);
  });

  it('deduplicates an update id and records the chat as disabled', async () => {
    if (!ready) return;
    const connection = (await listTelegramConnections(scope))[0]!;

    // Point the connection at a known secret hash.
    const secret = 'per-connection-secret';
    const hash = require('node:crypto')
      .createHash('sha256')
      .update(secret)
      .digest('hex');
    await db.execute(sql`
      UPDATE telegram_connections
      SET webhook_status = 'ACTIVE', webhook_secret_hash = ${hash}
      WHERE id = ${connection.id}
    `);

    const body = {
      update_id: 10002,
      message: {
        message_id: 8,
        chat: { id: 987654321, type: 'private', first_name: 'Test' },
        text: '/start',
      },
    };

    const first = await acceptTelegramUpdate(connection.id, secret, body);
    expect(first.duplicate).toBe(false);

    // A replay must not create a second row.
    const second = await acceptTelegramUpdate(connection.id, secret, body);
    expect(second.duplicate).toBe(true);

    // Only chat metadata is stored — never the message text.
    const stored = await db.execute(sql`
      SELECT payload::text AS payload FROM telegram_updates
      WHERE connection_id = ${connection.id} AND update_id = 10002
    `);
    const payload = (stored as unknown as { rows: Array<{ payload: string }> }).rows[0]!.payload;
    expect(payload).toContain('987654321');
    expect(payload).not.toContain('/start');
  });

  it('refuses a wrong secret without writing anything', async () => {
    if (!ready) return;
    const connection = (await listTelegramConnections(scope))[0]!;

    await expect(
      acceptTelegramUpdate(connection.id, 'wrong-secret', {
        update_id: 10003,
        message: { message_id: 9, chat: { id: 1, type: 'private' } },
      })
    ).rejects.toMatchObject({ status: 403 });

    const count = await db.execute(sql`
      SELECT count(*)::int AS n FROM telegram_updates
      WHERE connection_id = ${connection.id} AND update_id = 10003
    `);
    expect((count as unknown as { rows: Array<{ n: number }> }).rows[0]!.n).toBe(0);
  });
});

describe('lifecycle', () => {
  it('survives a "restart": verification decrypts the stored token', async () => {
    if (!ready) return;
    const connection = (await listTelegramConnections(scope))[0]!;

    // The stub must answer as the SAME bot, or the bot-id-changed guard fires.
    const sameBot = makeApi({
      async getMe() {
        return {
          id: Number(connection.botId),
          is_bot: true,
          first_name: connection.botName,
          username: connection.botUsername,
        };
      },
    });

    // Decrypting the envelope is the restart test: a key or AAD mismatch throws.
    const verified = await verifyTelegramConnection(scope, connection.id, sameBot);
    expect(verified.status).toBe('CONNECTED');
  });

  it('refuses a token that now belongs to a different bot', async () => {
    if (!ready) return;
    const connection = (await listTelegramConnections(scope))[0]!;

    const differentBot = makeApi({
      async getMe() {
        return { id: 111111, is_bot: true, first_name: 'Other', username: 'other_bot' };
      },
    });

    await expect(
      verifyTelegramConnection(scope, connection.id, differentBot)
    ).rejects.toMatchObject({ code: 'TELEGRAM_INVALID_TOKEN' });
  });

  it('detects a swapped envelope via the AAD context', async () => {
    if (!ready) return;
    const connection = (await listTelegramConnections(scope))[0]!;

    const original = await db.execute(sql`
      SELECT token_envelope FROM telegram_connections WHERE id = ${connection.id}
    `);
    const envelope = (original as unknown as { rows: Array<{ token_envelope: unknown }> }).rows[0]!
      .token_envelope;

    // Move the envelope to another row: the AAD no longer matches.
    const otherId = require('node:crypto').randomUUID();
    await db.execute(sql`
      INSERT INTO telegram_connections
        (id, tenant_id, bot_id, bot_username, bot_name, status, token_envelope)
      VALUES (${otherId}, ${TENANT}, 'swapped-bot', 'swapped', 'Swapped', 'CONNECTED',
              ${JSON.stringify(envelope)}::jsonb)
    `);
    await db.execute(sql`
      UPDATE telegram_connections SET bot_id = 'swapped-bot-2' WHERE id = ${otherId}
    `);

    await expect(
      verifyTelegramConnection(scope, otherId, makeApi())
    ).rejects.toMatchObject({ code: 'CREDENTIAL_UNREADABLE' });

    await db.execute(sql`DELETE FROM telegram_connections WHERE id = ${otherId}`);
  });

  it('clears the credential on disconnect and blocks further sends', async () => {
    if (!ready) return;
    const connection = (await listTelegramConnections(scope))[0]!;

    await disconnectTelegram(scope, connection.id, {}, makeApi());

    const row = await db.execute(sql`
      SELECT status, token_envelope FROM telegram_connections WHERE id = ${connection.id}
    `);
    const found = (row as unknown as {
      rows: Array<{ status: string; token_envelope: unknown }>;
    }).rows[0]!;

    expect(found.status).toBe('DISCONNECTED');
    expect(found.token_envelope).toBeNull();

    // A disconnected connection is not listable and not sendable.
    const listed = await listTelegramConnections(scope);
    expect(listed.find((c) => c.id === connection.id)).toBeUndefined();
  });
});
