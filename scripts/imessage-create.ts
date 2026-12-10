/**
 * Create an iMessage connection for local verification.
 *
 * Prints the connection id and webhook path so a synthetic LoopMessage event can
 * be posted to the ingress. Idempotent enough for a demo: it will create a new
 * connection each run, which is fine — the Channels page lists them all.
 *
 *   npx tsx scripts/imessage-create.ts "label"
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { db, pool } from '../packages/core/src/db/client';
import { connectImessage, imessageWebhookUrl } from '../packages/core/src/services/imessage';

const TENANT = '00000000-0000-4000-8000-0000000000aa';
const API_KEY = 'lm_sandbox_test_key_1234567890';
const SECRET = 'e'.repeat(64);

async function main() {
  const label = process.argv[2] ?? 'LoopMessage sandbox';

  const connection = await connectImessage(
    { tenantId: TENANT, profileIds: null, groups: [] },
    { apiKey: API_KEY, webhookSecret: SECRET, displayName: label }
  );

  console.log(`connection   ${connection.id}`);
  console.log(`webhook      ${imessageWebhookUrl(connection.id)}`);
  console.log(`secret       ${SECRET}`);
  console.log('');
  console.log('Synthetic event:');
  console.log(
    `  curl -X POST "${imessageWebhookUrl(connection.id)}" -H "Authorization: ${SECRET}" -H "content-type: application/json" -d '{"event":"message_inbound","webhook_id":"wh_demo_1","message_id":"m_demo_1","contact":"you@example.com","text":"Hello Relay sandbox"}'`
  );

  const count = (
    await db.execute(sql`SELECT count(*)::int AS n FROM imessage_connections WHERE tenant_id = ${TENANT}`)
  ).rows as unknown as Array<{ n: number }>;
  console.log(`\ntotal iMessage connections: ${count[0]!.n}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
