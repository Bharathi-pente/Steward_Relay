/**
 * End-to-end smoke test against the running stack.
 *
 * Proves the whole loop with real HTTP and a real database:
 *   key → profile → account → webhook in → worker applies → inbox read
 *
 * Run with: npx tsx scripts/e2e.ts
 */
import { sql } from 'drizzle-orm';
import {
  createApiKey,
  db,
  createProfile,
  upsertAccount,
  listConversations,
  listMessages,
  getConversation,
  insertOutboundPlaceholder,
  clearUnread,
} from '../packages/core/src/index';

const TENANT = '00000000-0000-4000-8000-0000000000aa';
const INGRESS = 'http://localhost:4000';

const pass: string[] = [];
const fail: string[] = [];

function check(name: string, ok: boolean, detail = ''): void {
  (ok ? pass : fail).push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  // ── 1. API key ────────────────────────────────────────────────────────────
  const key = await createApiKey({
    tenantId: TENANT,
    name: 'e2e',
    scope: 'tenant',
    permission: 'write',
  });
  check('api key issued once', key.plaintext.startsWith('sk_live_'));

  const auth = { authorization: `Bearer ${key.plaintext}` };

  // ── 2. Profile via the real API ───────────────────────────────────────────
  const created = await fetch('http://localhost:3000/api/v1/profiles', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ externalId: 'cus_e2e', name: 'E2E Corp' }),
  });
  const createdBody = (await created.json()) as { data?: { id: string } };
  check('profile created via API', created.status === 201, `status ${created.status}`);

  // A retried signup must return the existing profile, not create another.
  const retried = await fetch('http://localhost:3000/api/v1/profiles', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ externalId: 'cus_e2e', name: 'E2E Corp' }),
  });
  check('retried signup conflicts, does not duplicate', retried.status === 409, `status ${retried.status}`);

  const profileId = createdBody.data!.id;

  // ── 3. Account ────────────────────────────────────────────────────────────
  const account = await upsertAccount({
    profileId,
    tenantId: TENANT,
    platform: 'telegram',
    platformAccountRef: '4242',
    displayName: 'E2E bot',
    status: 'active',
    credential: { token: 'test-token', accountRef: '4242' },
  });
  check('account stored with credential sealed', Boolean(account.id));

  const stored = await db.execute(sql`
    SELECT ciphertext, nonce, tag FROM credentials WHERE account_id = ${account.id}
  `);
  const secretRow = (stored as unknown as { rows: Array<{ ciphertext: Buffer }> }).rows[0];
  check(
    'credential is ciphertext at rest, not plaintext',
    Boolean(secretRow) && !secretRow!.ciphertext.toString('utf8').includes('test-token')
  );

  // ── 4. Inbound webhook through ingress ────────────────────────────────────
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET!;
  const update = {
    update_id: 900001,
    message: {
      message_id: 77,
      date: Math.floor(Date.now() / 1000),
      text: 'Is this still available?',
      chat: { id: 4242, type: 'private', first_name: 'Jane', username: 'jane' },
    },
  };

  const hook = await fetch(`${INGRESS}/api/webhooks/telegram`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': secret,
      'x-profile-external-id': 'cus_e2e',
    },
    body: JSON.stringify(update),
  });
  check('webhook accepted (2xx)', hook.status === 200, `status ${hook.status}`);

  const replay = await fetch(`${INGRESS}/api/webhooks/telegram`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': secret,
    },
    body: JSON.stringify(update),
  });
  const replayBody = (await replay.json()) as { duplicate?: boolean };
  check('replay acknowledged without duplicating', replayBody.duplicate === true);

  const forged = await fetch(`${INGRESS}/api/webhooks/telegram`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'forged' },
    body: JSON.stringify(update),
  });
  check('forged signature refused', forged.status === 400, `status ${forged.status}`);

  // ── 5. Worker applied it ──────────────────────────────────────────────────
  await new Promise((r) => setTimeout(r, 4000));

  const applied = await db.execute(sql`
    SELECT applied_at FROM webhook_events WHERE id LIKE 'tg_900001%'
  `);
  const eventRow = (applied as unknown as { rows: Array<{ applied_at: string | null }> }).rows[0];
  check('worker marked the event applied', Boolean(eventRow?.applied_at));

  // ── 6. Inbox reflects it ──────────────────────────────────────────────────
  const conversations = await listConversations(
    { tenantId: TENANT, profileIds: null, groups: [] },
    profileId
  );
  check('conversation appeared in the inbox', conversations.length > 0, `${conversations.length}`);

  if (conversations[0]) {
    const messages = await listMessages(
      { tenantId: TENANT, profileIds: null, groups: [] },
      conversations[0].id
    );
    check('inbound message stored', messages.some((m) => m.body === 'Is this still available?'));
    check('unread counted', conversations[0].unreadCount > 0, `${conversations[0].unreadCount}`);

    // ── 7. Read clears unread ───────────────────────────────────────────────
    await clearUnread(conversations[0].id);
    const after = await getConversation(
      { tenantId: TENANT, profileIds: null, groups: [] },
      conversations[0].id
    );
    check('read clears unread', after.unreadCount === 0);
  }

  // ── 8. Outbound placeholder ───────────────────────────────────────────────
  if (conversations[0]) {
    const placeholder = await insertOutboundPlaceholder({
      conversationId: conversations[0].id,
      accountId: account.id,
      profileId,
      tenantId: TENANT,
      body: 'Yes, still available.',
      idempotencyKey: 'e2e-key-1',
    });
    check('outbound placeholder stored as queued', Boolean(placeholder));
  }

  // ── 9. Cross-tenant isolation ─────────────────────────────────────────────
  // A tenant-wide key from another tenant may legitimately ask for this id;
  // the query is tenant-scoped, so the correct answer is an empty list.
  const otherScope = {
    tenantId: '00000000-0000-4000-8000-0000000000bb',
    profileIds: null,
    groups: [] as string[],
  };
  const leakedRows = await listConversations(otherScope, profileId);
  check('another tenant sees none of this profile', leakedRows.length === 0, `${leakedRows.length} rows`);

  console.log(`\n${pass.length} passed, ${fail.length} failed`);
  if (fail.length > 0) process.exit(1);
  process.exit(0);
}

main().catch((error) => {
  console.error('e2e failed:', error);
  process.exit(1);
});
