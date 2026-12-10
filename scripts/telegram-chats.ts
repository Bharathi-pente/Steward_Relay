/**
 * Discover Telegram chat ids for a bot you already connected in Relay.
 *
 * It uses the token Relay has stored (decrypting it in memory), so you never
 * paste a secret into a terminal or a browser URL.
 *
 *   1. Open your bot in Telegram and press Start (send /start).
 *   2. Run: npm run telegram:chats
 *
 * If the bot has a webhook registered, Telegram will not serve getUpdates.
 * The script says so rather than silently returning an empty list.
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { db, pool } from '../packages/core/src/db/client';
import { open, telegramContext } from '../packages/core/src/security/vault';

interface Row {
  id: string;
  tenant_id: string;
  bot_id: string;
  bot_username: string;
  token_envelope: {
    ciphertext: string;
    iv: string;
    tag: string;
    keyId: string;
  } | null;
}

async function main() {
  const rows = (
    await db.execute(sql`
      SELECT id, tenant_id, bot_id, bot_username, token_envelope
      FROM telegram_connections
      WHERE status <> 'DISCONNECTED'
      ORDER BY created_at DESC
    `)
  ).rows as unknown as Row[];

  if (rows.length === 0) {
    console.log('No Telegram bot is connected in Relay yet.');
    console.log('Connect one at http://localhost:3000/channels, then run this again.');
    return;
  }

  for (const row of rows) {
    console.log(`\n@${row.bot_username}  (bot id ${row.bot_id})`);

    if (!row.token_envelope) {
      console.log('  no stored credential — reconnect the bot');
      continue;
    }

    let token: string;
    try {
      token = open(
        {
          ciphertext: Buffer.from(row.token_envelope.ciphertext, 'base64'),
          nonce: Buffer.from(row.token_envelope.iv, 'base64'),
          tag: Buffer.from(row.token_envelope.tag, 'base64'),
          keyRef: row.token_envelope.keyId,
        },
        telegramContext(row.tenant_id, row.id)
      );
    } catch {
      console.log('  could not decrypt the stored token (wrong encryption key?)');
      continue;
    }

    // A registered webhook and getUpdates are mutually exclusive.
    const hook = await call<{ url?: string; pending_update_count?: number }>(
      token,
      'getWebhookInfo'
    );
    if (hook.url) {
      console.log(`  a webhook is registered (${hook.url})`);
      console.log('  → getUpdates is unavailable while a webhook exists.');
      console.log('  → in Relay, use "Enable inbound webhook" and send /start; the chat');
      console.log('    appears as a destination automatically.');
      continue;
    }

    const updates = await call<unknown[]>(token, 'getUpdates', {
      timeout: 0,
      limit: 100,
      allowed_updates: ['message', 'channel_post', 'my_chat_member'],
    });

    if (!Array.isArray(updates) || updates.length === 0) {
      console.log('  no recent updates.');
      console.log('  → open the bot in Telegram, press Start, send /start, then run again.');
      console.log('  → for a group: add the bot, then send /start@' + row.bot_username);
      continue;
    }

    const seen = new Map<string, string>();
    for (const raw of updates) {
      const update = raw as {
        message?: { chat?: Chat };
        channel_post?: { chat?: Chat };
        my_chat_member?: { chat?: Chat };
      };
      const chat = update.message?.chat ?? update.channel_post?.chat ?? update.my_chat_member?.chat;
      if (!chat?.id) continue;

      const label = chat.title ?? chat.first_name ?? chat.username ?? 'unknown';
      seen.set(String(chat.id), `${chat.type}  ${label}`);
    }

    if (seen.size === 0) {
      console.log('  updates found, but none carried a chat id.');
      continue;
    }

    console.log('  chat ids:');
    for (const [id, label] of seen) {
      console.log(`    ${id}   ${label}`);
    }
    console.log('  → paste the id into Channels → "Add chat", then Enable it.');
  }
}

interface Chat {
  id: number;
  type: string;
  title?: string;
  first_name?: string;
  username?: string;
}

async function call<T>(token: string, method: string, body?: unknown): Promise<T> {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(10_000),
  });

  const payload = (await response.json()) as {
    ok: boolean;
    result?: T;
    description?: string;
  };

  if (!payload.ok) {
    // Never echo the request URL: it contains the token.
    throw new Error(`Telegram ${method} failed: ${payload.description ?? response.status}`);
  }
  return payload.result as T;
}

main()
  .catch((error) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
