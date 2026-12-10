import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { db, pool } from '../packages/core/src/db/client';
import { signInUser, resolveUserSession } from '../packages/core/src/security/auth';
import { createApiKey, resolveApiKey } from '../packages/core/src/security/api-keys';

const pass: string[] = [];
const fail: string[] = [];
const check = (n: string, ok: boolean, d = '') => {
  (ok ? pass : fail).push(n);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? ` — ${d}` : ''}`);
};

async function main() {
  // 1. Wrong password is refused.
  const bad = await signInUser('admin@acme.test', 'wrong-password');
  check('wrong password refused', !bad.ok, bad.message);

  // 2. Correct password produces a session.
  const good = await signInUser('admin@acme.test', 'relay12345');
  check('correct password signs in', good.ok && Boolean(good.sessionId));
  check('role resolved from membership', good.signedIn?.membership.role === 'owner',
    good.signedIn?.membership.role);

  // 3. Session resolves back to a user + tenant.
  const resolved = good.sessionId ? await resolveUserSession(good.sessionId) : null;
  check('session resolves to user', Boolean(resolved?.user.email), resolved?.user.email);
  check('session carries tenant scope', Boolean(resolved?.scope.tenantId));

  // 4. Unknown email gives the same message as a wrong password (no enumeration).
  const unknown = await signInUser('nobody@nowhere.test', 'whatever123');
  check(
    'unknown email indistinguishable from wrong password',
    unknown.message === bad.message,
    unknown.message
  );

  // 5. A developer token authenticates API-style access.
  const tenantId = resolved!.scope.tenantId;
  const { apiKey, plaintext } = await createApiKey({
    tenantId,
    name: 'flow-test',
    scope: 'tenant',
    permission: 'write',
  });
  check('token generated with prefix', plaintext.startsWith('sk_live_'), apiKey.keyPrefix);

  const authd = await resolveApiKey(plaintext);
  check('token resolves to a scope', Boolean(authd?.scope.tenantId));
  check('token scope matches user tenant', authd?.scope.tenantId === tenantId);

  // 6. A revoked token stops working.
  await db.execute(sql`UPDATE api_keys SET revoked_at = now() WHERE id = ${apiKey.id}`);
  const afterRevoke = await resolveApiKey(plaintext);
  check('revoked token is refused', afterRevoke === null);

  // 7. Only the hash is stored.
  const stored = await db.execute(sql`
    SELECT key_hash FROM api_keys WHERE id = ${apiKey.id}
  `);
  const hash = (stored as unknown as { rows: Array<{ key_hash: string }> }).rows[0]!.key_hash;
  check('plaintext is never stored', !hash.includes(plaintext));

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
