import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';
import { config, publicBaseUrl } from '../config';
import { open, seal, telegramContext } from '../security/vault';
import { TelegramProviderError, telegramApi, type TelegramApi } from './telegram-provider';
import { upsertAccount } from './accounts';
import { buildEvent, fanOut } from './outbound';
import type { Scope } from './scope';
import { assertTenant } from './scope';

/**
 * Telegram connector.
 *
 * One bot = one connection, because a bot carries exactly one webhook. That is
 * why `bot_id` is globally unique rather than unique per tenant: a silent
 * takeover would otherwise be possible.
 */

export type ConnectionStatus = 'CONNECTED' | 'INVALID' | 'DISCONNECTED';
export type WebhookStatus = 'NOT_CONFIGURED' | 'EXTERNAL' | 'PENDING' | 'ACTIVE' | 'ERROR';

export interface TelegramConnection {
  id: string;
  tenantId: string;
  botId: string;
  botUsername: string;
  botName: string;
  displayName: string | null;
  status: ConnectionStatus;
  webhookStatus: WebhookStatus;
  lastValidatedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface TelegramDestination {
  id: string;
  connectionId: string;
  chatId: string;
  chatType: 'private' | 'group' | 'supergroup' | 'channel';
  title: string | null;
  enabled: boolean;
  lastSeenAt: string;
}

export class TelegramError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'TelegramError';
  }
}

/** No credential column is ever in this projection. */
const CONNECTION_COLUMNS = sql`
  id, tenant_id, bot_id, bot_username, bot_name, display_name, status,
  webhook_status, last_validated_at, last_error, created_at
`;

interface ConnectionRow {
  id: string;
  tenant_id: string;
  bot_id: string;
  bot_username: string;
  bot_name: string;
  display_name: string | null;
  status: ConnectionStatus;
  webhook_status: WebhookStatus;
  last_validated_at: string | null;
  last_error: string | null;
  created_at: string;
}

interface DestinationRow {
  id: string;
  connection_id: string;
  chat_id: string;
  chat_type: TelegramDestination['chatType'];
  title: string | null;
  enabled: boolean;
  last_seen_at: string;
}

function toConnection(r: ConnectionRow): TelegramConnection {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    botId: r.bot_id,
    botUsername: r.bot_username,
    botName: r.bot_name,
    displayName: r.display_name,
    status: r.status,
    webhookStatus: r.webhook_status,
    lastValidatedAt: r.last_validated_at,
    lastError: r.last_error,
    createdAt: r.created_at,
  };
}

function toDestination(r: DestinationRow): TelegramDestination {
  return {
    id: r.id,
    connectionId: r.connection_id,
    chatId: r.chat_id,
    chatType: r.chat_type,
    title: r.title,
    enabled: r.enabled,
    lastSeenAt: r.last_seen_at,
  };
}

/**
 * Telegram's own description, appended to a safe fallback.
 *
 * Provider descriptions never contain the token, and hiding them turns a
 * one-line fix ("bot was blocked by the user") into a guessing game.
 */
function detail(error: TelegramProviderError, fallback: string): string {
  const description = error.description?.trim();
  if (!description || /^\d+$/.test(description)) return fallback;
  return `${fallback} Telegram said: "${description.slice(0, 160)}"`;
}

/** Maps a provider failure to a safe, documented Relay error. */
function providerError(error: unknown): TelegramError {
  // An error we already classified must pass through unchanged, or a precise
  // "invalid token" becomes a vague "unavailable" on the way out.
  if (error instanceof TelegramError) return error;

  if (!(error instanceof TelegramProviderError)) {
    return new TelegramError('TELEGRAM_UNAVAILABLE', 502, 'Telegram is unavailable.');
  }

  if (error.code === 401 || error.code === 404) {
    return new TelegramError(
      'TELEGRAM_INVALID_TOKEN',
      422,
      'Telegram could not validate this bot token.'
    );
  }
  if (error.code === 403) {
    return new TelegramError(
      'TELEGRAM_DESTINATION_UNAVAILABLE',
      422,
      detail(error, 'Telegram refused this destination. Check the bot is a member and can post.')
    );
  }
  if (error.code === 400) {
    return new TelegramError(
      'TELEGRAM_DESTINATION_UNAVAILABLE',
      422,
      detail(error, 'Telegram rejected the destination. Check the chat id and that the bot was started.')
    );
  }
  if (error.code === 429) {
    return new TelegramError('TELEGRAM_RATE_LIMITED', 429, 'Telegram rate limit reached.', {
      retryAfter: error.retryAfter,
    });
  }
  return new TelegramError('TELEGRAM_UNAVAILABLE', 502, 'Telegram did not respond in time.');
}

async function ownedConnection(
  scope: Scope,
  connectionId: string
): Promise<ConnectionRow> {
  const result = await db.execute(sql`
    SELECT ${CONNECTION_COLUMNS}
    FROM telegram_connections
    WHERE id = ${connectionId} AND tenant_id = ${scope.tenantId}
    LIMIT 1
  `);

  const found = rows<ConnectionRow>(result)[0];
  // 404, never 403: a foreign id must not confirm it exists.
  if (!found) throw new TelegramError('NOT_FOUND', 404, 'Connection not found.');

  assertTenant(scope, found.tenant_id);
  return found;
}

/** Decrypts the token for this exact connection. Fails on a swapped envelope. */
async function tokenFor(row: ConnectionRow): Promise<string> {
  const result = await db.execute(sql`
    SELECT token_envelope FROM telegram_connections WHERE id = ${row.id} LIMIT 1
  `);
  const envelope = rows<{ token_envelope: unknown }>(result)[0]?.token_envelope;
  if (!envelope) throw new TelegramError('DISCONNECTED', 409, 'This connection has no credential.');

  try {
    const e = envelope as {
      ciphertext: string;
      iv: string;
      tag: string;
      keyId: string;
    };
    return open(
      {
        ciphertext: Buffer.from(e.ciphertext, 'base64'),
        nonce: Buffer.from(e.iv, 'base64'),
        tag: Buffer.from(e.tag, 'base64'),
        keyRef: e.keyId,
      },
      telegramContext(row.tenant_id, row.id)
    );
  } catch {
    throw new TelegramError('CREDENTIAL_UNREADABLE', 500, 'The stored credential could not be read.');
  }
}

function sealToken(token: string, tenantId: string, connectionId: string) {
  const sealed = seal(token, telegramContext(tenantId, connectionId));
  return {
    ciphertext: sealed.ciphertext.toString('base64'),
    iv: sealed.nonce.toString('base64'),
    tag: sealed.tag.toString('base64'),
    keyId: sealed.keyRef,
  };
}

// ─────────────────────────────── connect ───────────────────────────────

export async function connectTelegram(
  scope: Scope,
  input: { botToken: string; displayName?: string },
  api: TelegramApi = telegramApi
): Promise<TelegramConnection> {
  const botToken = input.botToken.trim();

  // Pattern check is preliminary only; getMe is authoritative.
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) {
    throw new TelegramError('INVALID_INPUT', 400, 'That does not look like a bot token.');
  }

  let bot;
  try {
    bot = await api.getMe(botToken);
  } catch (error) {
    throw providerError(error);
  }

  if (!bot.is_bot || !Number.isSafeInteger(bot.id) || !bot.username) {
    throw new TelegramError('TELEGRAM_INVALID_TOKEN', 422, 'Unexpected bot identity.');
  }

  const botId = String(bot.id);

  // Global because the webhook is bot-wide. Never reveal the owning tenant.
  const taken = rows<{ id: string }>(
    await db.execute(sql`SELECT id FROM telegram_connections WHERE bot_id = ${botId} LIMIT 1`)
  )[0];
  if (taken) {
    throw new TelegramError(
      'BOT_ALREADY_REGISTERED',
      409,
      'This bot is already registered. Use reconnect on the existing connection.'
    );
  }

  // Detect a webhook owned by someone else before we store anything.
  let webhookStatus: WebhookStatus = 'NOT_CONFIGURED';
  try {
    const hook = await api.getWebhookInfo(botToken);
    if (hook.url) webhookStatus = 'EXTERNAL';
  } catch {
    // A webhook probe failure is not fatal to connecting.
  }

  // The id is generated here so the token can be sealed with an AAD that already
  // includes it — the row is therefore inserted complete, never half-built.
  const connectionId = crypto.randomUUID();

  const created = rows<ConnectionRow>(
    await db.execute(sql`
      INSERT INTO telegram_connections
        (id, tenant_id, bot_id, bot_username, bot_name, display_name, status,
         webhook_status, token_envelope, last_validated_at)
      VALUES (${connectionId}, ${scope.tenantId}, ${botId}, ${bot.username}, ${bot.first_name},
              ${input.displayName?.trim() || null}, 'CONNECTED', ${webhookStatus},
              ${JSON.stringify(sealToken(botToken, scope.tenantId, connectionId))}::jsonb, now())
      RETURNING ${CONNECTION_COLUMNS}
    `)
  )[0]!;

  return toConnection(created);
}

/**
 * List connections.
 *
 * Disconnected rows are excluded by default because they are not usable, but a
 * bot id stays reserved after a disconnect (one bot, one webhook). Callers that
 * offer reconnection must pass `includeDisconnected`, otherwise the very row
 * that needs fixing is invisible and the connect form answers "already
 * registered" with nothing to act on.
 */
export async function listTelegramConnections(
  scope: Scope,
  options: { includeDisconnected?: boolean } = {}
): Promise<TelegramConnection[]> {
  const result = await db.execute(sql`
    SELECT ${CONNECTION_COLUMNS}
    FROM telegram_connections
    WHERE tenant_id = ${scope.tenantId}
      ${options.includeDisconnected ? sql`` : sql`AND status <> 'DISCONNECTED'`}
    ORDER BY created_at DESC
  `);
  return rows<ConnectionRow>(result).map(toConnection);
}

export async function getTelegramConnection(
  scope: Scope,
  connectionId: string
): Promise<TelegramConnection> {
  return toConnection(await ownedConnection(scope, connectionId));
}

/** Re-validates the stored token and refreshes safe metadata. */
export async function verifyTelegramConnection(
  scope: Scope,
  connectionId: string,
  api: TelegramApi = telegramApi
): Promise<TelegramConnection> {
  const row = await ownedConnection(scope, connectionId);

  let token: string;
  try {
    token = await tokenFor(row);
  } catch (error) {
    await markInvalid(row.id, 'credential unreadable');
    throw error;
  }

  try {
    const bot = await api.getMe(token);
    // A different bot id behind the same row is a tampering signal.
    if (String(bot.id) !== row.bot_id) {
      await markInvalid(row.id, 'bot id changed');
      throw new TelegramError('TELEGRAM_INVALID_TOKEN', 422, 'This token belongs to another bot.');
    }

    const updated = rows<ConnectionRow>(
      await db.execute(sql`
        UPDATE telegram_connections
        SET status = 'CONNECTED', last_validated_at = now(), last_error = NULL, updated_at = now()
        WHERE id = ${row.id}
        RETURNING ${CONNECTION_COLUMNS}
      `)
    )[0]!;
    return toConnection(updated);
  } catch (error) {
    // A transient outage must not invalidate a working credential.
    const mapped = providerError(error);
    if (mapped.code === 'TELEGRAM_INVALID_TOKEN') {
      await markInvalid(row.id, 'token rejected by Telegram');
    }
    throw mapped;
  }
}

async function markInvalid(connectionId: string, reason: string): Promise<void> {
  await db.execute(sql`
    UPDATE telegram_connections
    SET status = 'INVALID', last_error = ${reason}, updated_at = now()
    WHERE id = ${connectionId}
  `);
}

/**
 * Replace the token on an existing connection.
 *
 * The replacement must authenticate as the SAME bot: a different bot is a new
 * connection, not a token rotation. Re-sealing uses the same AAD, so the
 * envelope stays bound to this row.
 */
export async function reconnectTelegram(
  scope: Scope,
  connectionId: string,
  botToken: string,
  api: TelegramApi = telegramApi
): Promise<TelegramConnection> {
  const row = await ownedConnection(scope, connectionId);
  const token = botToken.trim();

  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
    throw new TelegramError('INVALID_INPUT', 400, 'That does not look like a bot token.');
  }

  let bot;
  try {
    bot = await api.getMe(token);
  } catch (error) {
    throw providerError(error);
  }

  if (String(bot.id) !== row.bot_id) {
    throw new TelegramError(
      'BOT_MISMATCH',
      409,
      'This token belongs to a different bot. Create a new connection instead.'
    );
  }

  const updated = rows<ConnectionRow>(
    await db.execute(sql`
      UPDATE telegram_connections
      SET token_envelope = ${JSON.stringify(sealToken(token, scope.tenantId, row.id))}::jsonb,
          status = 'CONNECTED',
          last_validated_at = now(),
          last_error = NULL,
          updated_at = now()
      WHERE id = ${row.id}
      RETURNING ${CONNECTION_COLUMNS}
    `)
  )[0]!;

  return toConnection(updated);
}

// ───────────────────────────── destinations ────────────────────────────

export async function listDestinations(
  scope: Scope,
  connectionId: string
): Promise<TelegramDestination[]> {
  await ownedConnection(scope, connectionId);

  const result = await db.execute(sql`
    SELECT id, connection_id, chat_id, chat_type, title, enabled, last_seen_at
    FROM telegram_destinations
    WHERE connection_id = ${connectionId} AND tenant_id = ${scope.tenantId}
    ORDER BY created_at DESC
  `);
  return rows<DestinationRow>(result).map(toDestination);
}

/**
 * Resolves a chat through Telegram and stores it DISABLED.
 *
 * Enabling is a separate, explicit act — a chat sending a message must never be
 * enough to make it a destination.
 */
export async function addDestination(
  scope: Scope,
  connectionId: string,
  input: { chatId: string },
  api: TelegramApi = telegramApi
): Promise<TelegramDestination> {
  const row = await ownedConnection(scope, connectionId);
  const chatId = input.chatId.trim();

  // Group/channel ids are negative; never strip the minus sign.
  if (!/^-?\d{1,20}$/.test(chatId) && !/^@[A-Za-z0-9_]{5,32}$/.test(chatId)) {
    throw new TelegramError('INVALID_INPUT', 400, 'That is not a valid chat id.');
  }

  // A very common mistake: pasting the bot's own id from getMe. Telegram will
  // refuse the send, so catch it here with an explanation instead.
  if (chatId === row.bot_id) {
    throw new TelegramError(
      'INVALID_INPUT',
      400,
      `${chatId} is this bot's own id. The chat id is your own id (or a negative group/channel id) — run "npm run telegram:chats" to find it.`
    );
  }

  const token = await tokenFor(row);

  let chat;
  try {
    chat = await api.getChat(token, chatId);
  } catch (error) {
    throw providerError(error);
  }

  // Check the RESOLVED id, not just what was typed: `@botusername`, the numeric
  // bot id and a forwarded message all resolve to the same chat, and Telegram
  // refuses a bot messaging itself.
  if (String(chat.id) === row.bot_id) {
    throw new TelegramError(
      'INVALID_INPUT',
      400,
      `That resolves to this bot itself (${chat.id}). Add your own chat instead — your user id, or a negative group/channel id. Run "npm run telegram:chats" after messaging the bot.`
    );
  }

  // Verify the bot can actually reach it before offering it.
  try {
    await api.getChatMember(token, String(chat.id), row.bot_id);
  } catch {
    // Private chats have no membership record; the send test is the real check.
  }

  const stored = rows<DestinationRow>(
    await db.execute(sql`
      INSERT INTO telegram_destinations
        (connection_id, tenant_id, chat_id, chat_type, title, enabled)
      VALUES (${row.id}, ${scope.tenantId}, ${String(chat.id)}, ${chat.type},
              ${chat.title ?? chat.first_name ?? null}, false)
      ON CONFLICT (connection_id, chat_id) DO UPDATE SET
        chat_type = EXCLUDED.chat_type,
        title = COALESCE(EXCLUDED.title, telegram_destinations.title),
        last_seen_at = now()
      RETURNING id, connection_id, chat_id, chat_type, title, enabled, last_seen_at
    `)
  )[0]!;

  return toDestination(stored);
}

/** Explicit enable/disable. Scoped to the connection and the tenant. */
export async function setDestinationEnabled(
  scope: Scope,
  connectionId: string,
  destinationId: string,
  enabled: boolean
): Promise<TelegramDestination> {
  await ownedConnection(scope, connectionId);

  const updated = rows<DestinationRow>(
    await db.execute(sql`
      UPDATE telegram_destinations
      SET enabled = ${enabled}
      WHERE id = ${destinationId}
        AND connection_id = ${connectionId}
        AND tenant_id = ${scope.tenantId}
      RETURNING id, connection_id, chat_id, chat_type, title, enabled, last_seen_at
    `)
  )[0];

  if (!updated) throw new TelegramError('NOT_FOUND', 404, 'Destination not found.');
  return toDestination(updated);
}

// ───────────────────────────── test message ────────────────────────────

export interface SendResult {
  status: 'SENT' | 'PENDING' | 'UNKNOWN' | 'FAILED';
  providerMessageId?: string;
  destinationId: string;
  replayed?: boolean;
}

/**
 * Send a test message, idempotently.
 *
 * Telegram has no idempotency key, so one is reserved here: a repeated key with
 * the same payload returns the original result, and a repeated key with a
 * different payload is a conflict. A timeout is recorded UNKNOWN — never blindly
 * retried, because the message may have landed.
 */
export async function sendTestMessage(
  scope: Scope,
  connectionId: string,
  destinationId: string,
  input: { text: string; idempotencyKey: string },
  api: TelegramApi = telegramApi
): Promise<SendResult> {
  const row = await ownedConnection(scope, connectionId);
  const text = input.text.trim();

  if (!text || text.length > 500) {
    throw new TelegramError('INVALID_INPUT', 400, 'Text must be 1–500 characters.');
  }

  const destination = rows<DestinationRow>(
    await db.execute(sql`
      SELECT id, connection_id, chat_id, chat_type, title, enabled, last_seen_at
      FROM telegram_destinations
      WHERE id = ${destinationId}
        AND connection_id = ${connectionId}
        AND tenant_id = ${scope.tenantId}
      LIMIT 1
    `)
  )[0];

  if (!destination) throw new TelegramError('NOT_FOUND', 404, 'Destination not found.');
  // A disabled destination must never reach the provider.
  if (!destination.enabled) {
    throw new TelegramError('DESTINATION_DISABLED', 409, 'Enable this destination first.');
  }

  const requestHash = crypto
    .createHash('sha256')
    .update(`${scope.tenantId}|${connectionId}|${destinationId}|${text}`)
    .digest('hex');

  // Atomic reservation: the unique key decides the race, not a read-then-write.
  const reserved = rows<{
    id: string;
    request_hash: string;
    status: SendResult['status'];
    provider_message_id: string | null;
  }>(
    await db.execute(sql`
      INSERT INTO telegram_message_attempts
        (tenant_id, connection_id, destination_id, idempotency_key, request_hash, status)
      VALUES (${scope.tenantId}, ${connectionId}, ${destinationId},
              ${input.idempotencyKey}, ${requestHash}, 'PENDING')
      ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
      RETURNING id, request_hash, status, provider_message_id
    `)
  )[0];

  if (!reserved) {
    const existing = rows<{
      request_hash: string;
      status: SendResult['status'];
      provider_message_id: string | null;
    }>(
      await db.execute(sql`
        SELECT request_hash, status, provider_message_id
        FROM telegram_message_attempts
        WHERE tenant_id = ${scope.tenantId} AND idempotency_key = ${input.idempotencyKey}
        LIMIT 1
      `)
    )[0]!;

    // Same key, different intent: refuse rather than send something unexpected.
    if (existing.request_hash !== requestHash) {
      throw new TelegramError(
        'IDEMPOTENCY_CONFLICT',
        409,
        'This idempotency key was used for a different message.'
      );
    }

    return {
      status: existing.status,
      providerMessageId: existing.provider_message_id ?? undefined,
      destinationId,
      replayed: true,
    };
  }

  try {
    const token = await tokenFor(row);
    const sent = await api.sendMessage(token, destination.chat_id, text);

    await finalize(reserved.id, 'SENT', String(sent.message_id), null);
    return { status: 'SENT', providerMessageId: String(sent.message_id), destinationId };
  } catch (error) {
    const mapped = providerError(error);
    const ambiguous = error instanceof TelegramProviderError && error.ambiguous;

    // Ambiguous means we genuinely do not know. Record it; do not resend.
    await finalize(
      reserved.id,
      ambiguous ? 'UNKNOWN' : 'FAILED',
      null,
      mapped.code
    );
    throw mapped;
  }
}

async function finalize(
  attemptId: string,
  status: SendResult['status'],
  providerMessageId: string | null,
  errorCode: string | null
): Promise<void> {
  await db.execute(sql`
    UPDATE telegram_message_attempts
    SET status = ${status},
        provider_message_id = ${providerMessageId},
        error_code = ${errorCode},
        updated_at = now()
    WHERE id = ${attemptId}
  `);
}

// ────────────────────────────── webhook ────────────────────────────────

export function webhookUrl(connectionId: string): string {
  // Resolved per call so a tunnel hostname change is picked up without a restart.
  return `${publicBaseUrl()}/api/webhooks/telegram/${connectionId}`;
}

/**
 * Register a Relay-owned webhook.
 *
 * Refuses when the bot already points somewhere else: silently taking over
 * another service's webhook would break someone else's integration.
 */
export async function enableWebhook(
  scope: Scope,
  connectionId: string,
  api: TelegramApi = telegramApi
): Promise<{ webhookStatus: WebhookStatus; url: string }> {
  const row = await ownedConnection(scope, connectionId);
  const token = await tokenFor(row);
  const url = webhookUrl(row.id);

  let currentUrl = '';
  try {
    currentUrl = (await api.getWebhookInfo(token)).url ?? '';
  } catch {
    /* treat an unreadable status as unset */
  }

  if (currentUrl && currentUrl !== url) {
    throw new TelegramError(
      'WEBHOOK_CONFLICT',
      409,
      'This bot already has a webhook registered elsewhere. Remove it in BotFather or the other service first.'
    );
  }

  const secret = crypto.randomBytes(32).toString('base64url');
  const secretHash = crypto.createHash('sha256').update(secret).digest('hex');

  // Persist PENDING before the remote call so early deliveries are accepted.
  await db.execute(sql`
    UPDATE telegram_connections
    SET webhook_status = 'PENDING', webhook_secret_hash = ${secretHash}, updated_at = now()
    WHERE id = ${row.id}
  `);

  try {
    await api.setWebhook(token, {
      url,
      secretToken: secret,
      allowedUpdates: ['message', 'channel_post', 'my_chat_member'],
    });
  } catch (error) {
    await db.execute(sql`
      UPDATE telegram_connections
      SET webhook_status = 'ERROR', last_error = 'webhook registration failed', updated_at = now()
      WHERE id = ${row.id}
    `);
    throw providerError(error);
  }

  await db.execute(sql`
    UPDATE telegram_connections SET webhook_status = 'ACTIVE', updated_at = now()
    WHERE id = ${row.id}
  `);

  return { webhookStatus: 'ACTIVE', url };
}

export async function disableWebhook(
  scope: Scope,
  connectionId: string,
  api: TelegramApi = telegramApi
): Promise<void> {
  const row = await ownedConnection(scope, connectionId);
  const token = await tokenFor(row);

  try {
    await api.deleteWebhook(token);
  } catch (error) {
    throw providerError(error);
  }

  await db.execute(sql`
    UPDATE telegram_connections
    SET webhook_status = 'NOT_CONFIGURED', webhook_secret_hash = NULL, updated_at = now()
    WHERE id = ${row.id}
  `);
}

export async function webhookStatus(
  scope: Scope,
  connectionId: string,
  api: TelegramApi = telegramApi
): Promise<{ webhookStatus: WebhookStatus; pending: number; lastErrorAt: string | null }> {
  const row = await ownedConnection(scope, connectionId);
  const token = await tokenFor(row);

  try {
    const info = await api.getWebhookInfo(token);
    return {
      webhookStatus: info.url ? (info.url === webhookUrl(row.id) ? 'ACTIVE' : 'EXTERNAL') : 'NOT_CONFIGURED',
      pending: info.pending_update_count,
      lastErrorAt: info.last_error_date
        ? new Date(info.last_error_date * 1000).toISOString()
        : null,
    };
  } catch {
    return { webhookStatus: row.webhook_status, pending: 0, lastErrorAt: null };
  }
}

/** Local disconnect. Never claims remote cleanup it did not perform. */
export async function disconnectTelegram(
  scope: Scope,
  connectionId: string,
  options: { removeWebhook?: boolean } = {},
  api: TelegramApi = telegramApi
): Promise<void> {
  const row = await ownedConnection(scope, connectionId);

  let remoteCleaned = false;
  if (options.removeWebhook) {
    try {
      const token = await tokenFor(row);
      const info = await api.getWebhookInfo(token);
      // Only remove a webhook that is ours.
      if (info.url === webhookUrl(row.id)) {
        await api.deleteWebhook(token);
        remoteCleaned = true;
      }
    } catch {
      remoteCleaned = false;
    }
  }

  await db.execute(sql`
    UPDATE telegram_destinations SET enabled = false
    WHERE connection_id = ${row.id} AND tenant_id = ${scope.tenantId}
  `);

  await db.execute(sql`
    UPDATE telegram_connections
    SET status = 'DISCONNECTED',
        token_envelope = NULL,
        webhook_secret_hash = NULL,
        webhook_status = ${remoteCleaned ? 'NOT_CONFIGURED' : row.webhook_status},
        last_error = ${options.removeWebhook && !remoteCleaned ? 'webhook cleanup unconfirmed' : null},
        updated_at = now()
    WHERE id = ${row.id}
  `);
}

// ─────────────────────────── inbound webhook ───────────────────────────

export interface InboundUpdate {
  connectionId: string;
  tenantId: string;
  updateId: number;
  eventType: string;
  chatId: string | null;
  chatType: string | null;
  title: string | null;
}

/**
 * Verify a per-connection secret against its stored hash.
 *
 * Constant-time; a missing or malformed hash fails closed.
 */
export function validWebhookSecret(provided: string | undefined, storedHash: string | null): boolean {
  if (
    typeof provided !== 'string' ||
    !/^[A-Za-z0-9_-]{1,256}$/.test(provided) ||
    !storedHash ||
    !/^[a-f0-9]{64}$/i.test(storedHash)
  ) {
    return false;
  }

  const actual = crypto.createHash('sha256').update(provided).digest();
  const expected = Buffer.from(storedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * Record one inbound message as a conversation + message row.
 *
 * Telegram has no `accounts` row of its own — the bot *is* the account — so it
 * is provisioned on the first inbound message. Recording the update alone is
 * not enough: the inbox reads conversations, so without this nothing is ever
 * listed no matter how many messages arrive.
 *
 * Idempotent: the (conversation, platform message reference) index absorbs a
 * redelivered update, and the unread counter only moves for a genuinely new
 * message.
 */
export interface TelegramInbound {
  updateId: number;
  messageId: number | null;
  chatId: string;
  chatType: string;
  chatTitle: string | null;
  text: string | null;
  senderRef: string | null;
  senderName: string | null;
  sentAt: Date;
}

const TELEGRAM_CAPABILITIES = {
  features: { typing: true, readReceipts: false, edit: true, reactions: false },
  rules: { replyWindowHours: null },
};

async function profileForTenant(
  tenantId: string
): Promise<{ id: string; externalId: string } | null> {
  const found = rows<{ id: string; external_id: string }>(
    await db.execute(sql`
      SELECT id, external_id FROM profiles
      WHERE tenant_id = ${tenantId} AND deleted_at IS NULL
      ORDER BY created_at ASC
      LIMIT 1
    `)
  )[0];

  return found ? { id: found.id, externalId: found.external_id } : null;
}

export async function recordTelegramInbound(
  connection: {
    id: string;
    tenantId: string;
    botId: string;
    botUsername: string;
    botName: string;
  },
  message: TelegramInbound
): Promise<{ conversationId: string; inserted: boolean }> {
  const profile = await profileForTenant(connection.tenantId);

  if (!profile) {
    throw new TelegramError(
      'NO_PROFILE',
      409,
      'This workspace has no profile, so there is nowhere to file the message.'
    );
  }

  const profileId = profile.id;

  const account = await upsertAccount({
    profileId,
    tenantId: connection.tenantId,
    platform: 'telegram',
    platformAccountRef: connection.botId,
    displayName: connection.botUsername,
    username: connection.botUsername,
    status: 'active',
    capabilities: TELEGRAM_CAPABILITIES,
  });

  // A caption-only post or a sticker has no text; show something rather than
  // an empty bubble.
  const preview = (message.text ?? 'Attachment').slice(0, 140);

  const conversation = rows<{ id: string }>(
    await db.execute(sql`
      INSERT INTO conversations
        (tenant_id, profile_id, account_id, platform_thread_ref, participant, status,
         last_message_at, last_message_preview)
      VALUES
        (${connection.tenantId}, ${profileId}, ${account.id}, ${message.chatId},
         ${JSON.stringify({ name: message.chatTitle, handle: message.chatId })}::jsonb,
         'open', ${message.sentAt.toISOString()}, ${preview})
      ON CONFLICT (account_id, platform_thread_ref) DO UPDATE SET
        last_message_at = GREATEST(conversations.last_message_at, EXCLUDED.last_message_at),
        updated_at = now()
      RETURNING id
    `)
  )[0];

  if (!conversation) {
    throw new TelegramError('INBOUND_FAILED', 500, 'Could not resolve the conversation.');
  }

  const reference =
    message.messageId !== null ? String(message.messageId) : `tg_${message.updateId}`;

  const inserted = rows<{ id: string }>(
    await db.execute(sql`
      INSERT INTO messages
        (conversation_id, account_id, profile_id, tenant_id, platform_message_ref,
         direction, status, body, attachments, sender_ref, sender_name,
         idempotency_key, sent_at)
      VALUES
        (${conversation.id}, ${account.id}, ${profileId}, ${connection.tenantId}, ${reference},
         'inbound', 'received', ${message.text}, '[]'::jsonb,
         ${message.senderRef}, ${message.senderName},
         ${`tg:${connection.id}:${reference}`}, ${message.sentAt.toISOString()})
      ON CONFLICT (conversation_id, platform_message_ref) DO NOTHING
      RETURNING id
    `)
  );

  // Only a genuinely new message moves the preview and the unread counter.
  if (inserted.length > 0) {
    await db.execute(sql`
      UPDATE conversations
      SET last_message_preview = ${preview},
          unread_count = unread_count + 1,
          updated_at = now()
      WHERE id = ${conversation.id}
    `);

    // Tell the tenant's endpoints. This is the single choke point every
    // transport funnels through (webhook, worker drain, connect-chat poller),
    // and the insert above is already deduplicated, so this fires exactly once
    // per real message.
    await fanOut(
      buildEvent({
        type: 'message.received',
        tenant: { profileId, externalId: profile.externalId },
        channel: { platform: 'telegram', accountId: account.id },
        thread: { id: conversation.id, platform: 'telegram', ref: message.chatId },
        message: {
          id: inserted[0]!.id,
          ref: reference,
          direction: 'inbound',
          text: message.text,
          status: 'received',
          senderName: message.senderName,
          sentAt: message.sentAt.toISOString(),
        },
      }),
      connection.tenantId
    ).catch((error: unknown) => {
      // A delivery problem must not stop the message from being stored, and the
      // worker's sweep would recover the row anyway.
      console.error(`[telegram] fan-out failed: ${(error as Error).message}`);
    });
  }

  return { conversationId: conversation.id, inserted: inserted.length > 0 };
}

export interface TelegramDrainResult {
  processed: number;
  skipped: 'not-connected' | 'webhook-conflict' | null;
}

/**
 * Pull pending updates for one connection into the inbox.
 *
 * A webhook needs a public HTTPS URL, and in local development there is none —
 * Telegram will never POST to localhost. Pulling is the other half of the same
 * API: same updates, same persistence, no tunnel required.
 *
 * The two transports are mutually exclusive by Telegram's own rule — calling
 * getUpdates while a webhook is registered answers 409 — so this refuses to run
 * for an active webhook rather than fighting it.
 */
export async function drainTelegramUpdates(
  connectionId: string,
  api: TelegramApi = telegramApi
): Promise<TelegramDrainResult> {
  const row = rows<{
    id: string;
    tenant_id: string;
    bot_id: string;
    bot_username: string;
    bot_name: string;
    update_offset: string | null;
  }>(
    await db.execute(sql`
      SELECT id, tenant_id, bot_id, bot_username, bot_name, update_offset
      FROM telegram_connections
      WHERE id = ${connectionId} AND status = 'CONNECTED' AND webhook_status <> 'ACTIVE'
      LIMIT 1
    `)
  )[0];

  if (!row) return { processed: 0, skipped: 'not-connected' };

  const token = await tokenFor(row as unknown as ConnectionRow);
  const offset = row.update_offset ? Number(row.update_offset) : undefined;

  let updates;
  try {
    updates = await api.getUpdates(token, offset);
  } catch (error) {
    if (error instanceof TelegramProviderError && error.code === 409) {
      // A webhook appeared underneath us; the caller should let it take over.
      return { processed: 0, skipped: 'webhook-conflict' };
    }
    throw error;
  }

  let highest = offset ? offset - 1 : 0;
  let processed = 0;

  for (const update of updates) {
    highest = Math.max(highest, update.update_id);

    const message = update.message ?? update.channel_post;
    const chat = message?.chat;
    if (!message || !chat?.id || !chat.type) continue;
    if (String(chat.id) === row.bot_id) continue;

    await db.execute(sql`
      INSERT INTO telegram_destinations
        (connection_id, tenant_id, chat_id, chat_type, title, enabled)
      VALUES (${row.id}, ${row.tenant_id}, ${String(chat.id)}, ${chat.type},
              ${chat.title ?? chat.first_name ?? null}, false)
      ON CONFLICT (connection_id, chat_id) DO UPDATE SET last_seen_at = now()
    `);

    const sender = (
      message as { from?: { id?: number; first_name?: string; last_name?: string; username?: string } }
    ).from;

    await recordTelegramInbound(
      {
        id: row.id,
        tenantId: row.tenant_id,
        botId: row.bot_id,
        botUsername: row.bot_username,
        botName: row.bot_name,
      },
      {
        updateId: update.update_id,
        messageId: message.message_id ?? null,
        chatId: String(chat.id),
        chatType: chat.type,
        chatTitle: chat.title ?? chat.first_name ?? null,
        text: message.text ?? null,
        senderRef: sender?.id !== undefined ? String(sender.id) : null,
        senderName: sender
          ? [sender.first_name, sender.last_name].filter(Boolean).join(' ') || sender.username || null
          : null,
        sentAt: message.date ? new Date(message.date * 1000) : new Date(),
      }
    );

    processed += 1;
  }

  if (highest > 0) {
    await db.execute(sql`
      UPDATE telegram_connections SET update_offset = ${highest + 1} WHERE id = ${row.id}
    `);
  }

  return { processed, skipped: null };
}

/** Drain every connected bot that has no webhook. Safe to run on a timer. */
export async function pollTelegramInbound(
  api: TelegramApi = telegramApi
): Promise<{ connections: number; processed: number }> {
  const candidates = rows<{ id: string }>(
    await db.execute(sql`
      SELECT id FROM telegram_connections
      WHERE status = 'CONNECTED' AND webhook_status <> 'ACTIVE'
      ORDER BY created_at
      LIMIT 20
    `)
  );

  let processed = 0;
  let connections = 0;

  for (const candidate of candidates) {
    try {
      const result = await drainTelegramUpdates(candidate.id, api);
      if (result.processed > 0) connections += 1;
      processed += result.processed;
    } catch (error) {
      // One unreachable bot must not stop the others.
      console.error(`[telegram-poll] ${candidate.id}: ${(error as Error).message}`);
    }
  }

  return { connections, processed };
}

/**
 * Accept one inbound update.
 *
 * Durable before acknowledging: if the insert fails, the caller must answer
 * non-2xx so Telegram retries. Dedupe is the composite primary key.
 */
export async function acceptTelegramUpdate(
  connectionId: string,
  secret: string | undefined,
  body: unknown
): Promise<{ duplicate: boolean }> {
  const found = rows<{
    id: string;
    tenant_id: string;
    bot_id: string;
    bot_username: string;
    bot_name: string;
    webhook_secret_hash: string | null;
    status: ConnectionStatus;
  }>(
    await db.execute(sql`
      SELECT id, tenant_id, bot_id, bot_username, bot_name, webhook_secret_hash, status
      FROM telegram_connections WHERE id = ${connectionId} LIMIT 1
    `)
  )[0];

  // Generic refusal: never reveal whether the connection exists or the id is wrong.
  if (!found || found.status === 'DISCONNECTED') {
    throw new TelegramError('NOT_FOUND', 404, 'Not found.');
  }
  if (!validWebhookSecret(secret, found.webhook_secret_hash)) {
    throw new TelegramError('FORBIDDEN', 403, 'Forbidden.');
  }

  const update = body as {
    update_id?: unknown;
    message?: {
      message_id?: number;
      date?: number;
      text?: string;
      caption?: string;
      chat?: { id?: number; type?: string; title?: string; first_name?: string };
      from?: { id?: number; first_name?: string; last_name?: string; username?: string };
    };
    channel_post?: {
      message_id?: number;
      date?: number;
      text?: string;
      caption?: string;
      chat?: { id?: number; type?: string; title?: string; first_name?: string };
      from?: { id?: number; first_name?: string; last_name?: string; username?: string };
    };
    my_chat_member?: { chat?: { id?: number; type?: string; title?: string; first_name?: string } };
  };

  if (!update || typeof update !== 'object') {
    throw new TelegramError('INVALID_INPUT', 400, 'Invalid update body.');
  }

  const updateId = update.update_id;
  if (typeof updateId !== 'number' || !Number.isSafeInteger(updateId) || updateId < 0) {
    throw new TelegramError('INVALID_INPUT', 400, 'Invalid update id.');
  }

  // Only the event families we registered for.
  const eventType = update.message
    ? 'message'
    : update.channel_post
      ? 'channel_post'
      : update.my_chat_member
        ? 'my_chat_member'
        : null;

  if (!eventType) {
    // Acknowledge authentic-but-unsupported types without storing anything.
    return { duplicate: false };
  }

  const chat = update.message?.chat ?? update.channel_post?.chat ?? update.my_chat_member?.chat;
  const chatId = chat?.id !== undefined ? String(chat.id) : null;

  const inserted = rows<{ update_id: string }>(
    await db.execute(sql`
      INSERT INTO telegram_updates
        (connection_id, tenant_id, update_id, event_type, payload, processing_status)
      VALUES (${found.id}, ${found.tenant_id}, ${updateId}, ${eventType},
              ${JSON.stringify({ chatId, chatType: chat?.type ?? null })}::jsonb, 'PENDING')
      ON CONFLICT (connection_id, update_id) DO NOTHING
      RETURNING update_id
    `)
  );

  if (inserted.length === 0) return { duplicate: true };

  // Discovery only: record the chat, DISABLED. Never auto-enable.
  if (chatId && chat?.type) {
    await db.execute(sql`
      INSERT INTO telegram_destinations
        (connection_id, tenant_id, chat_id, chat_type, title, enabled)
      VALUES (${found.id}, ${found.tenant_id}, ${chatId}, ${chat.type},
              ${chat.title ?? chat.first_name ?? null}, false)
      ON CONFLICT (connection_id, chat_id) DO UPDATE SET last_seen_at = now()
    `);
  }

  // An actual message must become a conversation row, or the inbox never
  // shows it — recording the update alone only proves it arrived.
  const inbound = update.message ?? update.channel_post;

  if (inbound && chatId && chat?.type) {
    const sender = inbound.from;
    const senderName = sender
      ? [sender.first_name, sender.last_name].filter(Boolean).join(' ') || sender.username || null
      : null;

    await recordTelegramInbound(
      {
        id: found.id,
        tenantId: found.tenant_id,
        botId: found.bot_id,
        botUsername: found.bot_username,
        botName: found.bot_name,
      },
      {
        updateId,
        messageId: inbound.message_id ?? null,
        chatId,
        chatType: chat.type,
        chatTitle: chat.title ?? chat.first_name ?? null,
        text: inbound.text ?? inbound.caption ?? null,
        senderRef: sender?.id !== undefined ? String(sender.id) : null,
        senderName,
        sentAt: inbound.date ? new Date(inbound.date * 1000) : new Date(),
      }
    ).catch((error: unknown) => {
      // No profile is a permanent configuration state: retrying will never fix
      // it, so acknowledge the update and keep the record rather than have
      // Telegram redeliver forever. Anything else is transient and must
      // surface, so the ingress answers non-2xx and Telegram retries.
      if (error instanceof TelegramError && error.code === 'NO_PROFILE') {
        console.error('[telegram-webhook] no profile to file the message against');
        return;
      }
      throw error;
    });
  }

  await db.execute(sql`
    UPDATE telegram_updates SET processing_status = 'PROCESSED'
    WHERE connection_id = ${found.id} AND update_id = ${updateId}
  `);

  return { duplicate: false };
}
