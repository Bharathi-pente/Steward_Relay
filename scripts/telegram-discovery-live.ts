/**
 * Live discovery check against the connected bot.
 *
 * Calls the real getUpdates through the real encryption, and prints the code
 * the UI would show. It does not send anything.
 *
 *   npx tsx scripts/telegram-discovery-live.ts
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { db, pool } from '../packages/core/src/db/client';
import { discoverChats } from '../packages/core/src/services/telegram-discovery';

async function main() {
  const connections = (
    await db.execute(sql`
      SELECT id, tenant_id, bot_username, webhook_status
      FROM telegram_connections
      WHERE status <> 'DISCONNECTED'
      ORDER BY created_at DESC
    `)
  ).rows as unknown as Array<{
    id: string;
    tenant_id: string;
    bot_username: string;
    webhook_status: string;
  }>;

  if (connections.length === 0) {
    console.log('No connected bot.');
    return;
  }

  for (const connection of connections) {
    const scope = { tenantId: connection.tenant_id, profileIds: null, groups: [] as string[] };
    console.log(`\n@${connection.bot_username}  (webhook: ${connection.webhook_status})`);

    try {
      const state = await discoverChats(scope, connection.id);

      console.log(`  mode       ${state.mode}`);
      if (state.code) {
        console.log(`  code       ${state.code}`);
        console.log(`  expires    ${state.expiresAt}`);
      }
      if (state.message) console.log(`  note       ${state.message}`);

      if (state.chats.length === 0) {
        console.log('  chats      none yet — send the code to the bot');
      } else {
        console.log('  chats:');
        for (const chat of state.chats) {
          const state = chat.enabled ? 'enabled' : 'disabled';
          console.log(`    ${chat.chatId}  ${chat.chatType}  ${chat.title ?? ''}  [${state}]`);
        }
      }
    } catch (error) {
      console.log(`  FAILED: ${(error as Error).message}`);
    }
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
