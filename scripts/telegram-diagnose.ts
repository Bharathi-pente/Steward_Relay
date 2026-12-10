/**
 * Telegram send diagnostics.
 *
 * Prints the REAL provider description for each step, because "destination
 * unavailable" is a category, not a cause. The token is never printed.
 *
 *   npx tsx scripts/telegram-diagnose.ts <chatId>
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { db, pool } from '../packages/core/src/db/client';
import { open, telegramContext } from '../packages/core/src/security/vault';

interface Row {
  id: string;
  tenant_id: string;
  bot_username: string;
  token_envelope: {
    ciphertext: string;
    iv: string;
    tag: string;
    keyId: string;
  } | null;
}

async function main() {
  const chatId = process.argv[2];
  if (!chatId) {
    console.error('Usage: npx tsx scripts/telegram-diagnose.ts <chatId>');
    process.exitCode = 1;
    return;
  }

  const row = (
    await db.execute(sql`
      SELECT id, tenant_id, bot_username, token_envelope
      FROM telegram_connections
      WHERE status <> 'DISCONNECTED'
      ORDER BY created_at DESC LIMIT 1
    `)
  ).rows[0] as unknown as Row | undefined;

  if (!row?.token_envelope) {
    console.error('No connected bot with a stored credential.');
    process.exitCode = 1;
    return;
  }

  const token = open(
    {
      ciphertext: Buffer.from(row.token_envelope.ciphertext, 'base64'),
      nonce: Buffer.from(row.token_envelope.iv, 'base64'),
      tag: Buffer.from(row.token_envelope.tag, 'base64'),
      keyRef: row.token_envelope.keyId,
    },
    telegramContext(row.tenant_id, row.id)
  );

  console.log(`bot     @${row.bot_username}`);
  console.log(`chat id ${chatId}\n`);

  const me = await call(token, 'getMe');
  if (me.ok) {
    const bot = me.result as { id: number; username?: string };
    console.log(`getMe           ok — bot id ${bot.id} (@${bot.username})`);
  } else {
    console.log(`getMe           FAILED — ${me.description}`);
  }

  const chat = await call(token, 'getChat', { chat_id: chatId });
  console.log(
    chat.ok
      ? `getChat         ok — ${JSON.stringify(chat.result)}`
      : `getChat         FAILED — ${chat.description}`
  );

  const hook = await call(token, 'getWebhookInfo');
  if (hook.ok) {
    const info = hook.result as { url?: string; pending_update_count?: number };
    console.log(`webhook         ${info.url ? info.url : 'none'} (pending ${info.pending_update_count ?? 0})`);
  }

  // The actual send. This is where the real reason appears.
  const sent = await call(token, 'sendMessage', {
    chat_id: chatId,
    text: 'Relay diagnostic message',
  });

  if (sent.ok) {
    const message = sent.result as { message_id: number };
    console.log(`sendMessage     ok — message_id ${message.message_id}`);
  } else {
    console.log(`sendMessage     FAILED — error_code ${sent.error_code}`);
    console.log(`                description: ${sent.description}`);
    console.log(`\nThat description is the actual cause. The generic Relay message`);
    console.log(`"destination unavailable" maps both 400 and 403 here.`);
  }
}

interface Envelope {
  ok: boolean;
  result?: unknown;
  error_code?: number;
  description?: string;
}

async function call(token: string, method: string, body?: unknown): Promise<Envelope> {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(10_000),
  });
  return (await response.json()) as Envelope;
}

main()
  .catch((error) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
