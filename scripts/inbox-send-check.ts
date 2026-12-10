/**
 * Proves the inbox → provider path with a real send.
 *
 * Exercises exactly what the reply action does: resolve the account's
 * credential and hand it to the adapter. Sends one real message to the first
 * conversation, so it is run deliberately, not on a schedule.
 *
 *   npx tsx scripts/inbox-send-check.ts "text to send"
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { db, pool } from '../packages/core/src/db/client';
import { readCredential } from '../packages/core/src/services/accounts';
import { resolve } from '../packages/adapters/src';

async function main() {
  const text = process.argv[2] ?? 'Relay outbound check';

  const conversation = (
    await db.execute(sql`
      SELECT c.id, c.account_id, c.platform_thread_ref, c.participant->>'handle' AS handle,
             a.platform
      FROM conversations c JOIN accounts a ON a.id = c.account_id
      ORDER BY c.last_message_at DESC
      LIMIT 1
    `)
  ).rows as unknown as Array<{
    id: string;
    account_id: string;
    platform_thread_ref: string;
    handle: string;
    platform: string;
  }>;

  if (conversation.length === 0) {
    console.log('no conversation to reply to');
    return;
  }

  const target = conversation[0]!;
  console.log(`conversation ${target.id} · ${target.platform} · ref ${target.handle}`);

  // 1. The credential must resolve even though no `credentials` row exists.
  const credential = await readCredential(target.account_id);
  console.log(`credential resolved · accountRef ${credential.accountRef ?? '(none)'}`);

  // 2. The adapter must accept it.
  const adapter = resolve(target.platform);
  const sent = await adapter.inbox!.send(
    {
      id: target.account_id,
      platform: target.platform as never,
      platformAccountRef: credential.accountRef ?? target.account_id,
    },
    { token: credential.token, accountRef: credential.accountRef },
    { ref: target.handle ?? target.platform_thread_ref },
    { text },
    `check_${Date.now()}`
  );

  console.log(`sent · platform ref ${sent.ref} · status ${sent.status}`);
}

main()
  .catch((error) => {
    console.error(`FAILED: ${(error as Error).message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
