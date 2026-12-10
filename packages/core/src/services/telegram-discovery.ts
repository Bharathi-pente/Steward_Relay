import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, rows } from '../db/client';
import { open, telegramContext } from '../security/vault';
import { TelegramProviderError, telegramApi, type TelegramApi } from './telegram-provider';
import { TelegramError, recordTelegramInbound } from './telegram';
import type { Scope } from './scope';

/**
 * On-screen chat discovery.
 *
 * The user is shown a short code and asked to send it to the bot. We poll
 * Telegram's getUpdates with a stored cursor, match the code, and record the
 * chat. No CLI, no copy-pasting an id.
 *
 * Why a code rather than "any chat that messages the bot": enabling a
 * destination is what authorises sending, so an open policy would let anyone
 * who finds the bot make a tenant's bot message them. The code proves the
 * person holding the phone is the person looking at the screen.
 */

const CODE_TTL_MINUTES = 15;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface DiscoveredChat {
  chatId: string;
  chatType: string;
  title: string | null;
  enabled: boolean;
  /** True when this poll matched the code. */
  verified: boolean;
}

export interface DiscoveryState {
  /** Code to send, or null when a webhook handles discovery or it was used. */
  code: string | null;
  expiresAt: string | null;
  botUsername: string;
  botId: string;
  /** 'polling' = reading getUpdates; 'webhook' = updates arrive by push. */
  mode: 'polling' | 'webhook';
  chats: DiscoveredChat[];
  connected: boolean;
  message?: string;
}

function generateCode(): string {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (const byte of bytes) out += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return `RLY-${out.slice(0, 3)}-${out.slice(3)}`;
}

/** Codes are compared without punctuation or spaces, so "rly 7kq 4m2" matches. */
function normalise(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

interface ConnectionRow {
  id: string;
  tenant_id: string;
  bot_id: string;
  bot_username: string;
  bot_name: string;
  webhook_status: string;
  discovery_code: string | null;
  discovery_expires_at: string | null;
  update_offset: string | null;
  token_envelope: unknown;
}

async function loadConnection(scope: Scope, connectionId: string): Promise<ConnectionRow> {
  const found = rows<ConnectionRow>(
    await db.execute(sql`
      SELECT id, tenant_id, bot_id, bot_username, bot_name, webhook_status,
             discovery_code, discovery_expires_at, update_offset, token_envelope
      FROM telegram_connections
      WHERE id = ${connectionId} AND tenant_id = ${scope.tenantId}
      LIMIT 1
    `)
  )[0];

  // 404 rather than 403: a foreign id must not confirm it exists.
  if (!found) throw new TelegramError('NOT_FOUND', 404, 'Connection not found.');
  return found;
}

function tokenFor(row: ConnectionRow): string {
  const envelope = row.token_envelope as {
    ciphertext: string;
    iv: string;
    tag: string;
    keyId: string;
  } | null;

  if (!envelope) throw new TelegramError('DISCONNECTED', 409, 'This connection has no credential.');

  try {
    return open(
      {
        ciphertext: Buffer.from(envelope.ciphertext, 'base64'),
        nonce: Buffer.from(envelope.iv, 'base64'),
        tag: Buffer.from(envelope.tag, 'base64'),
        keyRef: envelope.keyId,
      },
      telegramContext(row.tenant_id, row.id)
    );
  } catch {
    throw new TelegramError(
      'CREDENTIAL_UNREADABLE',
      500,
      'The stored token could not be decrypted. Reconnect the bot.'
    );
  }
}

async function listChats(
  scope: Scope,
  connectionId: string,
  verified: Set<string>
): Promise<DiscoveredChat[]> {
  const found = rows<{
    chat_id: string;
    chat_type: string;
    title: string | null;
    enabled: boolean;
  }>(
    await db.execute(sql`
      SELECT chat_id, chat_type, title, enabled
      FROM telegram_destinations
      WHERE connection_id = ${connectionId} AND tenant_id = ${scope.tenantId}
      ORDER BY created_at DESC
    `)
  );

  return found.map((row) => ({
    chatId: row.chat_id,
    chatType: row.chat_type,
    title: row.title,
    enabled: row.enabled,
    verified: verified.has(row.chat_id),
  }));
}

/**
 * Poll discovery state.
 *
 * Safe to call every couple of seconds: it only advances the cursor and upserts
 * chat metadata. Message text is matched in memory and never persisted.
 */
export async function discoverChats(
  scope: Scope,
  connectionId: string,
  api: TelegramApi = telegramApi
): Promise<DiscoveryState> {
  const connection = await loadConnection(scope, connectionId);

  // A webhook means updates arrive by push; getUpdates would answer 409.
  if (connection.webhook_status === 'ACTIVE') {
    const chats = await listChats(scope, connectionId, new Set());
    return {
      code: null,
      expiresAt: null,
      botUsername: connection.bot_username,
      botId: connection.bot_id,
      mode: 'webhook',
      chats,
      connected: chats.some((chat) => chat.enabled),
      message: chats.some((chat) => chat.enabled)
        ? undefined
        : 'Inbound webhook is active — send any message to the bot and the chat appears here.',
    };
  }

  // Already connected and no code was explicitly requested? Do not issue one
  // nobody is waiting for. A code set by "New code" is honoured, so a second
  // chat can still be added.
  const requestedCode =
    connection.discovery_code &&
    connection.discovery_expires_at &&
    new Date(connection.discovery_expires_at).getTime() > Date.now();

  const existing = await listChats(scope, connectionId, new Set());
  if (existing.some((chat) => chat.enabled) && !requestedCode) {
    return {
      code: null,
      expiresAt: null,
      botUsername: connection.bot_username,
      botId: connection.bot_id,
      mode: 'polling',
      chats: existing,
      connected: true,
    };
  }

  // Ensure a live code.
  let code = connection.discovery_code;
  let expiresAt = connection.discovery_expires_at;
  const expired =
    !code || !expiresAt || new Date(expiresAt).getTime() < Date.now();

  if (expired) {
    code = generateCode();
    expiresAt = new Date(Date.now() + CODE_TTL_MINUTES * 60_000).toISOString();
    await db.execute(sql`
      UPDATE telegram_connections
      SET discovery_code = ${code}, discovery_expires_at = ${expiresAt}
      WHERE id = ${connectionId}
    `);
  }

  const token = tokenFor(connection);
  const offset = connection.update_offset ? Number(connection.update_offset) : undefined;

  let updates;
  try {
    updates = await api.getUpdates(token, offset);
  } catch (error) {
    // 409 = a webhook appeared underneath us. Degrade quietly to push mode.
    if (error instanceof TelegramProviderError && error.code === 409) {
      const chats = await listChats(scope, connectionId, new Set());
      return {
        code: null,
        expiresAt: null,
        botUsername: connection.bot_username,
        botId: connection.bot_id,
        mode: 'webhook',
        chats,
        connected: chats.some((chat) => chat.enabled),
        message: 'This bot now has a webhook registered, so updates arrive by push.',
      };
    }
    throw error;
  }

  const verified = new Set<string>();
  let highest = offset ? offset - 1 : 0;
  let matched = false;

  for (const update of updates) {
    highest = Math.max(highest, update.update_id);

    const chat = update.message?.chat ?? update.channel_post?.chat ?? update.my_chat_member?.chat;
    if (!chat?.id) continue;

    const chatId = String(chat.id);
    // The bot itself is never a destination — the classic mistake.
    if (chatId === connection.bot_id) continue;

    await db.execute(sql`
      INSERT INTO telegram_destinations
        (connection_id, tenant_id, chat_id, chat_type, title, enabled)
      VALUES (${connectionId}, ${scope.tenantId}, ${chatId}, ${chat.type},
              ${chat.title ?? chat.first_name ?? null}, false)
      ON CONFLICT (connection_id, chat_id) DO UPDATE SET last_seen_at = now()
    `);

    const text = update.message?.text ?? update.channel_post?.text ?? '';

    // Persist the message here too. This poll and the worker's inbound drain
    // share one getUpdates cursor, so whichever runs first must not swallow a
    // message the other would have filed.
    const message = update.message ?? update.channel_post;
    if (message) {
      const sender = (message as { from?: { id?: number; first_name?: string; last_name?: string; username?: string } })
        .from;

      await recordTelegramInbound(
        {
          id: connection.id,
          tenantId: connection.tenant_id,
          botId: connection.bot_id,
          botUsername: connection.bot_username,
          botName: connection.bot_name,
        },
        {
          updateId: update.update_id,
          messageId: message.message_id ?? null,
          chatId,
          chatType: chat.type,
          chatTitle: chat.title ?? chat.first_name ?? null,
          text: text || null,
          senderRef: sender?.id !== undefined ? String(sender.id) : null,
          senderName: sender
            ? [sender.first_name, sender.last_name].filter(Boolean).join(' ') ||
              sender.username ||
              null
            : null,
          sentAt: message.date ? new Date(message.date * 1000) : new Date(),
        }
      ).catch((error: unknown) => {
        // Discovery must still work — connecting a chat is not blocked by a
        // workspace that has nowhere to file the message yet.
        console.error(`[telegram-discovery] could not file message: ${(error as Error).message}`);
      });
    }

    if (text && normalise(text).includes(normalise(code!))) {
      // Sending the code IS the explicit confirmation, so enable it here.
      await db.execute(sql`
        UPDATE telegram_destinations
        SET enabled = true
        WHERE connection_id = ${connectionId} AND chat_id = ${chatId}
      `);
      verified.add(chatId);
      matched = true;
    }
  }

  if (highest > 0) {
    await db.execute(sql`
      UPDATE telegram_connections SET update_offset = ${highest + 1}
      WHERE id = ${connectionId}
    `);
  }

  if (matched) {
    // Single use: a leaked code cannot attach a second chat.
    await db.execute(sql`
      UPDATE telegram_connections
      SET discovery_code = NULL, discovery_expires_at = NULL
      WHERE id = ${connectionId}
    `);
    code = null;
    expiresAt = null;
  }

  const chats = await listChats(scope, connectionId, verified);

  return {
    code,
    expiresAt,
    botUsername: connection.bot_username,
    botId: connection.bot_id,
    mode: 'polling',
    chats,
    connected: chats.some((chat) => chat.enabled),
    message: matched ? 'Chat connected.' : undefined,
  };
}

/** A fresh code, for connecting an additional chat. */
export async function resetDiscoveryCode(
  scope: Scope,
  connectionId: string
): Promise<{ code: string; expiresAt: string }> {
  await loadConnection(scope, connectionId);

  const code = generateCode();
  const expiresAt = new Date(Date.now() + CODE_TTL_MINUTES * 60_000).toISOString();

  await db.execute(sql`
    UPDATE telegram_connections
    SET discovery_code = ${code}, discovery_expires_at = ${expiresAt}
    WHERE id = ${connectionId} AND tenant_id = ${scope.tenantId}
  `);

  return { code, expiresAt };
}
