/**
 * The token CLI.
 *
 * This is the only place a token is ever displayed in plaintext. It is printed
 * once, then stored only as a hash.
 *
 *   npm run token:create -- --name "My laptop"
 *   npm run token:create -- --name "Acme read-only" --read-only --profile <id>
 *   npm run token:list
 *   npm run token:revoke -- --id <keyId>
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { db, pool } from '../packages/core/src/db/client';
import {
  createApiKey,
  listApiKeys,
  revokeApiKey,
} from '../packages/core/src/security/api-keys';

const DEFAULT_TENANT = '00000000-0000-4000-8000-0000000000aa';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function ensureTenant(): Promise<string> {
  const id = arg('tenant') ?? DEFAULT_TENANT;
  const name = arg('tenant-name') ?? 'Acme Corp';

  await db.execute(sql`
    INSERT INTO tenants (id, name) VALUES (${id}, ${name})
    ON CONFLICT (id) DO NOTHING
  `);
  return id;
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'create';

  if (command === 'list') {
    const keys = await listApiKeys(await ensureTenant());
    if (keys.length === 0) {
      console.log('No tokens yet. Create one:');
      console.log('  npm run token:create -- --name "My token"');
      return;
    }
    console.log(`${keys.length} token(s):\n`);
    for (const key of keys) {
      const state = key.permission === 'read' ? 'read-only' : 'write';
      console.log(`  ${key.name}`);
      console.log(`    id      ${key.id}`);
      console.log(`    prefix  ${key.keyPrefix}…`);
      console.log(`    grant   ${key.scope} · ${state}`);
      console.log(`    used    ${key.lastUsedAt ?? 'never'}`);
      console.log('');
    }
    return;
  }

  if (command === 'revoke') {
    const id = arg('id');
    if (!id) {
      console.error('Usage: npm run token:revoke -- --id <keyId>');
      process.exitCode = 1;
      return;
    }
    const ok = await revokeApiKey(await ensureTenant(), id);
    console.log(ok ? `Revoked ${id}. Its sessions are dead immediately.` : `No token with id ${id}.`);
    return;
  }

  // create
  const name = arg('name');
  if (!name) {
    console.error('A token needs a name so it can be identified later.');
    console.error('Usage: npm run token:create -- --name "My laptop"');
    process.exitCode = 1;
    return;
  }

  const tenantId = await ensureTenant();
  const readOnly = flag('read-only');
  const profileId = arg('profile');

  const { apiKey, plaintext } = await createApiKey({
    tenantId,
    name,
    scope: profileId ? 'profiles' : 'tenant',
    profileIds: profileId ? [profileId] : undefined,
    permission: readOnly ? 'read' : 'write',
    expiresInDays: arg('days') ? Number(arg('days')) : undefined,
  });

  console.log('');
  console.log('Token created. Copy it now — it is never shown again.');
  console.log('');
  console.log(`  name    ${apiKey.name}`);
  console.log(`  grant   ${apiKey.scope} · ${readOnly ? 'read-only' : 'write'}`);
  console.log(`  prefix  ${apiKey.keyPrefix}…`);
  console.log('');
  console.log(`  ${plaintext}`);
  console.log('');
  console.log('Sign in at http://localhost:3000/login, or send it as:');
  console.log(`  Authorization: Bearer ${apiKey.keyPrefix}…`);
  console.log('');
}

main()
  .catch((error) => {
    console.error('token command failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
