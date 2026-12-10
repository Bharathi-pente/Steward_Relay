/**
 * Send one iMessage through Relay's own connector.
 *
 * Operationally useful (and used to verify the Inbox): it files the message in
 * the conversation history, so the thread appears in Relay just as it appears in
 * LoopMessage.
 *
 *   npx tsx scripts/imessage-send.ts "text"
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { db, pool } from '../packages/core/src/db/client';
import { sendImessageTest } from '../packages/core/src/services/imessage';

const TENANT = '00000000-0000-4000-8000-0000000000aa';

async function main() {
  const text = process.argv[2] ?? 'Hello from Steward Relay';

  const connection = (
    await db.execute(sql`
      SELECT id FROM imessage_connections
      WHERE tenant_id = ${TENANT} AND status = 'CONNECTED'
      ORDER BY created_at DESC LIMIT 1
    `)
  ).rows as unknown as Array<{ id: string }>;

  if (connection.length === 0) {
    console.log('no connected iMessage account');
    return;
  }

  const contact = (
    await db.execute(sql`
      SELECT id, contact FROM imessage_contacts
      WHERE connection_id = ${connection[0]!.id} AND enabled = true
      ORDER BY last_seen_at DESC LIMIT 1
    `)
  ).rows as unknown as Array<{ id: string; contact: string }>;

  if (contact.length === 0) {
    console.log('no enabled contact — add one in Relay → Channels');
    return;
  }

  const result = await sendImessageTest(
    { tenantId: TENANT, profileIds: null, groups: [] },
    connection[0]!.id,
    contact[0]!.id,
    { text }
  );

  console.log(`sent to ${contact[0]!.contact} · provider id ${result.providerMessageId}`);
}

main()
  .catch((error) => {
    console.error(`FAILED: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
