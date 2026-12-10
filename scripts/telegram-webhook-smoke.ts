/**
 * Live smoke test for the per-connection Telegram webhook.
 *
 * Proves the ingress route: valid secret → 200 and one stored update;
 * replay → duplicate; wrong secret → 403 and nothing written.
 *
 * Run: npx tsx scripts/telegram-webhook-smoke.ts
 */
import 'dotenv/config';
import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, pool } from '../packages/core/src/db/client';

const TENANT = '00000000-0000-4000-8000-0000000000c1';
const INGRESS = 'http://localhost:4000';
const SECRET = 'smoke-secret-value';

const pass: string[] = [];
const fail: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  (ok ? pass : fail).push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

async function main() {
  // A connection with a known secret hash.
  await db.execute(sql`
    INSERT INTO tenants (id, name) VALUES (${TENANT}, 'TG smoke') ON CONFLICT DO NOTHING
  `);

  const existing = (
    await db.execute(sql`
      SELECT id FROM telegram_connections WHERE tenant_id = ${TENANT} AND status = 'CONNECTED' LIMIT 1
    `)
  ).rows[0] as { id: string } | undefined;

  const connectionId = existing?.id ?? crypto.randomUUID();
  const secretHash = crypto.createHash('sha256').update(SECRET).digest('hex');

  if (!existing) {
    await db.execute(sql`
      INSERT INTO telegram_connections
        (id, tenant_id, bot_id, bot_username, bot_name, status, webhook_status, webhook_secret_hash, token_envelope)
      VALUES (${connectionId}, ${TENANT}, ${'smoke_' + Date.now()}, 'smoke_bot', 'Smoke Bot',
              'CONNECTED', 'ACTIVE', ${secretHash}, '{}'::jsonb)
    `);
  } else {
    await db.execute(sql`
      UPDATE telegram_connections
      SET webhook_status = 'ACTIVE', webhook_secret_hash = ${secretHash}
      WHERE id = ${connectionId}
    `);
  }

  const updateId = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({
    update_id: updateId,
    message: {
      message_id: 1,
      chat: { id: 987654321, type: 'private', first_name: 'Smoke' },
      text: '/start',
    },
  });

  const post = async (secret: string | null) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (secret) headers['x-telegram-bot-api-secret-token'] = secret;
    const response = await fetch(`${INGRESS}/api/webhooks/telegram/${connectionId}`, {
      method: 'POST',
      headers,
      body,
    });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };

  const first = await post(SECRET);
  check('valid secret accepted', first.status === 200, `status ${first.status}`);

  const replay = await post(SECRET);
  check('replay acknowledged as duplicate', replay.json.duplicate === true);

  const forged = await post('wrong-secret');
  check('forged secret refused', forged.status === 403, `status ${forged.status}`);

  const missing = await post(null);
  check('missing secret refused', missing.status === 403, `status ${missing.status}`);

  // Exactly one row despite the replay.
  const rows = (
    await db.execute(sql`
      SELECT count(*)::int AS n FROM telegram_updates
      WHERE connection_id = ${connectionId} AND update_id = ${updateId}
    `)
  ).rows[0] as { n: number };
  check('exactly one stored update', rows.n === 1, `${rows.n} rows`);

  // Only chat metadata stored, never the message text.
  const payload = (
    await db.execute(sql`
      SELECT payload::text AS p FROM telegram_updates
      WHERE connection_id = ${connectionId} AND update_id = ${updateId} LIMIT 1
    `)
  ).rows[0] as { p: string } | undefined;
  check('message text not persisted', !!payload && !payload.p.includes('/start'));

  // Discovery row exists and is disabled.
  const dest = (
    await db.execute(sql`
      SELECT enabled FROM telegram_destinations
      WHERE connection_id = ${connectionId} AND chat_id = '987654321' LIMIT 1
    `)
  ).rows[0] as { enabled: boolean } | undefined;
  check('destination discovered disabled', dest?.enabled === false);

  console.log(`\n${pass.length} passed, ${fail.length} failed`);
  if (fail.length) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
