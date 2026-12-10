/**
 * One-shot inbound drain.
 *
 * Pulls pending Telegram updates into the inbox for every connected bot that
 * has no webhook. Safe to run repeatedly: messages are deduplicated.
 *
 *   npx tsx scripts/telegram-inbound-once.ts
 */
import 'dotenv/config';
import { pollTelegramInbound } from '../packages/core/src/services/telegram';
import { db, pool } from '../packages/core/src/db/client';
import { sql } from 'drizzle-orm';

async function main() {
  const result = await pollTelegramInbound();
  console.log(`drained: ${result.processed} message(s) from ${result.connections} bot(s)`);

  const conversations = (
    await db.execute(sql`
      SELECT c.participant->>'name' AS name, c.unread_count, c.last_message_preview,
             a.platform_account_ref AS bot
      FROM conversations c JOIN accounts a ON a.id = c.account_id
      ORDER BY c.last_message_at DESC
      LIMIT 10
    `)
  ).rows as unknown as Array<{
    name: string;
    unread_count: number;
    last_message_preview: string;
    bot: string;
  }>;

  if (conversations.length === 0) {
    console.log('no conversations yet — send a message to the bot from your phone');
  } else {
    console.log('conversations:');
    for (const row of conversations) {
      console.log(`  ${row.name} · ${row.unread_count} unread · "${row.last_message_preview}"`);
    }
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
